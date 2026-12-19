import { randomUUID } from "node:crypto";

import {
  CoalescingWatchQueue,
  DEFAULT_WATCH_MAX_BUFFERED_BYTES,
  DEFAULT_WATCH_MAX_BUFFERED_FRAMES,
} from "./coalescing.js";
import { AapError } from "./errors.js";
import { sortItems, sortTurns } from "./reducer.js";
import {
  cap,
  type AgentDescriptor,
  type AgentsWatchEvent,
  type ChecklistEntry,
  type Command,
  type ID,
  type Interaction,
  type LoadState,
  type QueuedMessage,
  type SendResult,
  type Session,
  type SessionsWatchEvent,
  type SlotKind,
  type SlotSnapshot,
  type SlotSummary,
  type SlotsWatchEvent,
  type SlotWatchEvent,
  type Snapshot,
  type TimelineItem,
  type TimelineSlice,
  type Turn,
  type WatchEvent,
} from "./schema.js";

const DEFAULT_SNAPSHOT_MAX_TURNS = 50;

export interface SnapshotProjectionOptions {
  /** When `false`, omits `session.commands` (deriving `compact` / `compact_instructions` capabilities). Default `true`. */
  includeCommands?: boolean;
  /** When set, includes only slots whose `kind` is in this list. Omit to include all kinds. */
  slotKinds?: readonly SlotKind[];
}

/** Slim session header projection for sidebar / index listings (strips heavy per-session catalogs). */
export function projectSessionSummary(session: Session): Session {
  const cloned = structuredClone(session);
  cloned.selections = [];
  cloned.commands = [];
  cloned.actions = [];
  return cloned;
}

/**
 * Projects a session header for snapshot / live watch streams.
 * When `includeCommands === false`, strips `session.commands` while preserving `compact` capability flags
 * on `session.capabilities` so clients can render compact actions without fetching the full command catalog.
 */
export function projectSessionForWatch(session: Session, includeCommands = true): Session {
  const cloned = structuredClone(session);
  if (includeCommands) return cloned;
  const compactCmd = cloned.commands.find((c) => c.name === "compact" || c.id === "compact");
  const capabilities = { ...cloned.capabilities };
  if (capabilities.compact === undefined) {
    capabilities.compact = compactCmd ? cap(true, !compactCmd.disabled) : cap(false, false);
  }
  if (capabilities.compact_instructions === undefined) {
    const supportsArgs = Boolean(compactCmd && compactCmd.args?.mode !== "none");
    capabilities.compact_instructions = supportsArgs ? cap(true, !compactCmd?.disabled) : cap(false, false);
  }
  cloned.capabilities = capabilities;
  cloned.commands = [];
  return cloned;
}

export interface AapSessionEngineOptions {
  /** Max distinct coalesced events buffered per slow watch subscriber before degrading to a fresh snapshot. Default `512`. */
  maxWatchBufferedFrames?: number;
  /** Max approximate buffered payload bytes per slow watch subscriber before degrading to a fresh snapshot. Default `8 MiB`. */
  maxWatchBufferedBytes?: number;
}

interface TimelineSlotRecord {
  kind: "timeline";
  summary: SlotSummary & { kind: "timeline" };
  epoch: string;
  turns: Map<ID, Turn>;
  nextTurnSeq: number;
  nextItemSeqByTurn: Map<ID, number>;
}

interface DocumentSlotRecord {
  kind: "document";
  summary: SlotSummary & { kind: "document" };
  mime_type: string;
  content: string;
}

interface ChecklistSlotRecord {
  kind: "checklist";
  summary: SlotSummary & { kind: "checklist" };
  entries: ChecklistEntry[];
}

interface LogSlotRecord {
  kind: "log";
  summary: SlotSummary & { kind: "log" };
  text: string;
  truncated?: boolean;
  exit_code?: number;
}

type SlotRecord = TimelineSlotRecord | DocumentSlotRecord | ChecklistSlotRecord | LogSlotRecord;

interface SessionRecord {
  session: Session;
  baseStatus: Session["status"];
  load: LoadState;
  epoch: string;
  turns: Map<ID, Turn>;
  nextTurnSeq: number;
  nextItemSeqByTurn: Map<ID, number>;
  queued: QueuedMessage[];
  interactions: Map<ID, Interaction>;
  closedInteractionIds: Set<ID>;
  slots: Map<ID, SlotRecord>;
  slotBaseStatus: Map<ID, SlotSummary["status"]>;
  clientMsgCache: Map<string, SendResult>;
  pendingSends: Map<string, Promise<SendResult>>;
  watchers: Set<{
    queue: CoalescingWatchQueue<WatchEvent>;
    maxTurns: number;
    includeCommands: boolean;
    slotKinds: Set<SlotKind> | null;
  }>;
  slotsWatchers: Set<{
    queue: CoalescingWatchQueue<SlotsWatchEvent>;
    kinds: Set<SlotKind> | null;
  }>;
  slotWatchers: Map<ID, Set<{ queue: CoalescingWatchQueue<SlotWatchEvent>; maxTurns: number }>>;
}

function sliceTurnsTail(turns: Map<ID, Turn>, maxTurns: number): { turns: Turn[]; has_more: boolean } {
  const sorted = sortTurns([...turns.values()]);
  if (maxTurns <= 0) {
    return { turns: [], has_more: sorted.length > 0 };
  }
  if (sorted.length <= maxTurns) {
    return { turns: sorted, has_more: false };
  }
  return {
    turns: sorted.slice(sorted.length - maxTurns),
    has_more: true,
  };
}

function sliceTimelineBefore(
  turns: Map<ID, Turn>,
  maxTurns: number,
  beforeTurnSeq?: number,
): { turns: Turn[]; has_more: boolean } {
  if (!Number.isInteger(maxTurns) || maxTurns <= 0) {
    throw new AapError("invalid_argument", `max_turns must be a positive integer, got ${maxTurns}`);
  }
  const sorted = sortTurns([...turns.values()]).filter((t) =>
    beforeTurnSeq === undefined ? true : t.seq < beforeTurnSeq,
  );
  if (sorted.length <= maxTurns) {
    return { turns: sorted, has_more: false };
  }
  return {
    turns: sorted.slice(sorted.length - maxTurns),
    has_more: true,
  };
}

/**
 * Reusable in-memory state projection & pub/sub engine for Native AAP Agents and Adapters.
 * Enforces all AAP v0.1 invariants out of the box (strictly monotonic seq, immutable IDs per epoch,
 * non-blocking send dedup, Slot interaction bubbling, first-responder interaction closure, and max_turns bounds).
 */
export class AapSessionEngine {
  private readonly maxWatchBufferedFrames: number;
  private readonly maxWatchBufferedBytes: number;
  private readonly agents = new Map<string, AgentDescriptor>();
  private readonly agentWatchers = new Set<CoalescingWatchQueue<AgentsWatchEvent>>();
  private readonly sessions = new Map<ID, SessionRecord>();
  private readonly sessionsWatchers = new Set<{
    queue: CoalescingWatchQueue<SessionsWatchEvent>;
    agent?: string;
    cwd?: string;
    summaryOnly: boolean;
  }>();

  constructor(options: AapSessionEngineOptions = {}) {
    this.maxWatchBufferedFrames = Math.max(1, options.maxWatchBufferedFrames ?? DEFAULT_WATCH_MAX_BUFFERED_FRAMES);
    this.maxWatchBufferedBytes = Math.max(1, options.maxWatchBufferedBytes ?? DEFAULT_WATCH_MAX_BUFFERED_BYTES);
  }

  // ── Agents ─────────────────────────────────────────────────────────────────────────────────────

  upsertAgent(agent: AgentDescriptor): void {
    this.agents.set(agent.id, structuredClone(agent));
    for (const watcher of this.agentWatchers) {
      if (watcher.isResyncPending) continue;
      watcher.push({ type: "agent_upsert", agent: structuredClone(agent) });
    }
  }

  removeAgent(agentId: string): void {
    if (!this.agents.delete(agentId)) return;
    for (const watcher of this.agentWatchers) {
      if (watcher.isResyncPending) continue;
      watcher.push({ type: "agent_deleted", agent_id: agentId });
    }
  }

  getAgents(): AgentDescriptor[] {
    return [...this.agents.values()].map((a) => structuredClone(a));
  }

  watchAgents(signal?: AbortSignal): AsyncIterable<AgentsWatchEvent> {
    const queue = new CoalescingWatchQueue<AgentsWatchEvent>({
      maxBufferedFrames: this.maxWatchBufferedFrames,
      maxBufferedBytes: this.maxWatchBufferedBytes,
      buildSnapshot: () => ({ type: "agents_snapshot", agents: this.getAgents() }),
      onClose: () => {
        this.agentWatchers.delete(queue);
      },
    });
    this.agentWatchers.add(queue);
    queue.observeAbort(signal);
    queue.push({ type: "agents_snapshot", agents: this.getAgents() });
    return queue;
  }

  // ── Sessions ───────────────────────────────────────────────────────────────────────────────────

  hasSession(sessionId: ID): boolean {
    return this.sessions.has(sessionId);
  }

  registerSession(session: Session, options?: { epoch?: string; load?: LoadState }): Session {
    const record: SessionRecord = {
      session: structuredClone(session),
      baseStatus: session.status,
      load: options?.load ? structuredClone(options.load) : { state: "ready" },
      epoch: options?.epoch ?? `ep_${randomUUID()}`,
      turns: new Map(),
      nextTurnSeq: 1,
      nextItemSeqByTurn: new Map(),
      queued: [],
      interactions: new Map(),
      closedInteractionIds: new Set(),
      slots: new Map(),
      slotBaseStatus: new Map(),
      clientMsgCache: new Map(),
      pendingSends: new Map(),
      watchers: new Set(),
      slotsWatchers: new Set(),
      slotWatchers: new Map(),
    };
    this.recomputeDerivedSessionFields(record);
    this.sessions.set(session.id, record);
    this.broadcastSessionHeader(record);
    return structuredClone(record.session);
  }

  private requireRecord(sessionId: ID): SessionRecord {
    const rec = this.sessions.get(sessionId);
    if (!rec) throw new AapError("not_found", `Session not found: ${sessionId}`);
    return rec;
  }

  private recomputeDerivedSessionFields(rec: SessionRecord): void {
    const blockingInteractions = [...rec.interactions.values()].filter((i) => i.blocking);
    rec.session.pending_interaction_count = blockingInteractions.length;
    rec.session.turn_count = rec.turns.size;
    if (blockingInteractions.length > 0 && rec.baseStatus !== "error") {
      rec.session.status = "waiting_interaction";
    } else {
      rec.session.status = rec.baseStatus;
    }

    // Recompute slot waiting_interaction status from bubbled interactions
    for (const [slotId, slotRec] of rec.slots.entries()) {
      const base = rec.slotBaseStatus.get(slotId) ?? slotRec.summary.status;
      const hasSlotBlocking = blockingInteractions.some((i) => i.slot_id === slotId);
      const nextStatus =
        hasSlotBlocking && base !== "failed" && base !== "cancelled" && base !== "completed"
          ? "waiting_interaction"
          : base;
      if (slotRec.summary.status !== nextStatus) {
        slotRec.summary = { ...slotRec.summary, status: nextStatus } as typeof slotRec.summary;
      }
    }
  }

  private normalizeCwdForCompare(cwd: string): string {
    let out = cwd.trim();
    if (/^\\\\\?\\[A-Za-z]:[\\/]/u.test(out)) {
      out = out.slice(4);
    }
    const isWinDrive = /^[A-Za-z]:[\\/]/u.test(out);
    if (isWinDrive || process.platform === "win32") {
      out = out.replace(/\//gu, "\\").replace(/\\+$/u, "");
      if (/^[A-Za-z]:$/u.test(out)) out += "\\";
      return out.toLowerCase();
    }
    out = out.replace(/\/+$/u, "");
    return out === "" && cwd.trim().startsWith("/") ? "/" : out;
  }

  private matchesSessionFilter(session: Session, filter: { agent?: string; cwd?: string }): boolean {
    if (filter.agent && session.agent.id !== filter.agent) return false;
    if (filter.cwd && (!session.cwd || this.normalizeCwdForCompare(session.cwd) !== this.normalizeCwdForCompare(filter.cwd))) {
      return false;
    }
    return true;
  }

  private broadcastSessionHeader(rec: SessionRecord): void {
    for (const w of rec.watchers) {
      if (w.queue.isResyncPending) continue;
      w.queue.push({
        type: "session_upsert",
        session: projectSessionForWatch(rec.session, w.includeCommands),
      });
    }
    for (const sw of this.sessionsWatchers) {
      if (sw.queue.isResyncPending) continue;
      if (this.matchesSessionFilter(rec.session, sw)) {
        sw.queue.push({
          type: "session_upsert",
          session: sw.summaryOnly ? projectSessionSummary(rec.session) : structuredClone(rec.session),
        });
      }
    }
  }

  getSession(sessionId: ID): Session {
    return structuredClone(this.requireRecord(sessionId).session);
  }

  listSessions(filter: { agent?: string; cwd?: string; limit?: number; summaryOnly?: boolean } = {}): Session[] {
    const matched = [...this.sessions.values()]
      .map((r) => (filter.summaryOnly ? projectSessionSummary(r.session) : structuredClone(r.session)))
      .filter((s) => this.matchesSessionFilter(s, filter))
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    return filter.limit !== undefined ? matched.slice(0, filter.limit) : matched;
  }

  watchSessions(
    filter: { agent?: string; cwd?: string; summaryOnly?: boolean } = {},
    signal?: AbortSignal,
  ): AsyncIterable<SessionsWatchEvent> {
    const entry = {
      queue: new CoalescingWatchQueue<SessionsWatchEvent>({
        maxBufferedFrames: this.maxWatchBufferedFrames,
        maxBufferedBytes: this.maxWatchBufferedBytes,
        buildSnapshot: () => ({ type: "sessions_snapshot", sessions: this.listSessions(filter) }),
        onClose: () => {
          this.sessionsWatchers.delete(entry);
        },
      }),
      agent: filter.agent,
      cwd: filter.cwd,
      summaryOnly: Boolean(filter.summaryOnly),
    };
    this.sessionsWatchers.add(entry);
    entry.queue.observeAbort(signal);
    entry.queue.push({ type: "sessions_snapshot", sessions: this.listSessions(filter) });
    return entry.queue;
  }

  updateSession(
    sessionId: ID,
    updater: (current: Session) => Session,
  ): Session {
    const rec = this.requireRecord(sessionId);
    const updated = updater(structuredClone(rec.session));
    rec.session = updated;
    rec.baseStatus = updated.status === "waiting_interaction" ? rec.baseStatus : updated.status;
    this.recomputeDerivedSessionFields(rec);
    this.broadcastSessionHeader(rec);
    return structuredClone(rec.session);
  }

  setSessionStatus(sessionId: ID, status: "idle" | "running" | "error", updatedAt = new Date().toISOString()): Session {
    const rec = this.requireRecord(sessionId);
    rec.baseStatus = status;
    rec.session.updated_at = updatedAt;
    this.recomputeDerivedSessionFields(rec);
    this.broadcastSessionHeader(rec);
    return structuredClone(rec.session);
  }

  setLoadState(sessionId: ID, load: LoadState): void {
    const rec = this.requireRecord(sessionId);
    rec.load = structuredClone(load);
    for (const w of rec.watchers) {
      if (w.queue.isResyncPending) continue;
      w.queue.push({ type: "load_upsert", load: structuredClone(load) });
    }
  }

  deleteSession(sessionId: ID): void {
    const rec = this.requireRecord(sessionId);
    this.sessions.delete(sessionId);
    for (const w of rec.watchers) {
      w.queue.push({ type: "session_deleted", session_id: sessionId });
      w.queue.close();
    }
    for (const sw of rec.slotsWatchers) {
      sw.queue.close();
    }
    for (const set of rec.slotWatchers.values()) {
      for (const sw of set) sw.queue.close();
    }
    for (const sw of this.sessionsWatchers) {
      if (sw.queue.isResyncPending) continue;
      sw.queue.push({ type: "session_deleted", session_id: sessionId });
    }
  }

  // ── Snapshot, Watch & Timeline Pagination ──────────────────────────────────────────────────────

  getEpoch(sessionId: ID): string {
    return this.requireRecord(sessionId).epoch;
  }

  getCommands(sessionId: ID): Command[] {
    return structuredClone(this.requireRecord(sessionId).session.commands);
  }

  getSlots(sessionId: ID, kinds?: readonly SlotKind[]): SlotSummary[] {
    const rec = this.requireRecord(sessionId);
    const kindSet = kinds ? new Set(kinds) : null;
    const out: SlotSummary[] = [];
    for (const slotRec of rec.slots.values()) {
      if (kindSet && !kindSet.has(slotRec.kind)) continue;
      out.push(structuredClone(slotRec.summary));
    }
    return out;
  }

  watchSlots(sessionId: ID, kinds?: readonly SlotKind[], signal?: AbortSignal): AsyncIterable<SlotsWatchEvent> {
    const rec = this.requireRecord(sessionId);
    const kindSet = kinds ? new Set(kinds) : null;
    const watcher = {
      kinds: kindSet,
      queue: new CoalescingWatchQueue<SlotsWatchEvent>({
        maxBufferedFrames: this.maxWatchBufferedFrames,
        maxBufferedBytes: this.maxWatchBufferedBytes,
        buildSnapshot: () =>
          this.sessions.has(sessionId) ? { type: "slots_snapshot", slots: this.getSlots(sessionId, kinds) } : null,
        onClose: () => {
          rec.slotsWatchers.delete(watcher);
        },
      }),
    };
    rec.slotsWatchers.add(watcher);
    watcher.queue.observeAbort(signal);
    watcher.queue.push({ type: "slots_snapshot", slots: this.getSlots(sessionId, kinds) });
    return watcher.queue;
  }

  getSnapshot(
    sessionId: ID,
    maxTurns = DEFAULT_SNAPSHOT_MAX_TURNS,
    options?: SnapshotProjectionOptions,
  ): Snapshot {
    const rec = this.requireRecord(sessionId);
    const { turns, has_more } = sliceTurnsTail(rec.turns, maxTurns);
    const includeCommands = options?.includeCommands !== false;
    const kindSet = options?.slotKinds ? new Set(options.slotKinds) : null;
    const slots: SlotSummary[] = [];
    for (const s of rec.slots.values()) {
      if (kindSet && !kindSet.has(s.kind)) continue;
      slots.push(structuredClone(s.summary));
    }
    return {
      session: projectSessionForWatch(rec.session, includeCommands),
      load: structuredClone(rec.load),
      epoch: rec.epoch,
      turns: structuredClone(turns),
      has_more,
      queued: structuredClone(rec.queued),
      interactions: [...rec.interactions.values()].map((i) => structuredClone(i)),
      slots,
    };
  }

  getTimeline(params: {
    session_id: ID;
    slot_id?: ID;
    epoch?: string;
    before_turn_seq?: number;
    max_turns: number;
  }): TimelineSlice {
    const rec = this.requireRecord(params.session_id);
    if (params.slot_id !== undefined) {
      const slotRec = rec.slots.get(params.slot_id);
      if (!slotRec) throw new AapError("not_found", `Slot not found: ${params.slot_id}`);
      if (slotRec.kind !== "timeline") {
        throw new AapError("invalid_argument", `Slot "${params.slot_id}" is of kind "${slotRec.kind}", not "timeline"`);
      }
      if (params.epoch !== undefined && params.epoch !== slotRec.epoch) {
        throw new AapError("epoch_mismatch", `Slot epoch mismatch: expected ${slotRec.epoch}, got ${params.epoch}`);
      }
      const { turns, has_more } = sliceTimelineBefore(slotRec.turns, params.max_turns, params.before_turn_seq);
      return {
        epoch: slotRec.epoch,
        turns: structuredClone(turns),
        has_more,
      };
    }

    if (params.epoch !== undefined && params.epoch !== rec.epoch) {
      throw new AapError("epoch_mismatch", `Session epoch mismatch: expected ${rec.epoch}, got ${params.epoch}`);
    }
    const { turns, has_more } = sliceTimelineBefore(rec.turns, params.max_turns, params.before_turn_seq);
    return {
      epoch: rec.epoch,
      turns: structuredClone(turns),
      has_more,
    };
  }

  watchSession(
    sessionId: ID,
    maxTurns = DEFAULT_SNAPSHOT_MAX_TURNS,
    signal?: AbortSignal,
    options?: SnapshotProjectionOptions,
  ): AsyncIterable<WatchEvent> {
    const rec = this.requireRecord(sessionId);
    const includeCommands = options?.includeCommands !== false;
    const slotKinds = options?.slotKinds ? new Set(options.slotKinds) : null;
    const watcher = {
      maxTurns,
      includeCommands,
      slotKinds,
      queue: new CoalescingWatchQueue<WatchEvent>({
        maxBufferedFrames: this.maxWatchBufferedFrames,
        maxBufferedBytes: this.maxWatchBufferedBytes,
        isTerminalEvent: (ev) => ev.type === "session_deleted",
        buildSnapshot: () =>
          this.sessions.has(sessionId)
            ? { type: "snapshot", snapshot: this.getSnapshot(sessionId, maxTurns, options) }
            : null,
        onClose: () => {
          rec.watchers.delete(watcher);
        },
      }),
    };
    rec.watchers.add(watcher);
    watcher.queue.observeAbort(signal);
    watcher.queue.push({
      type: "snapshot",
      snapshot: this.getSnapshot(sessionId, maxTurns, options),
    });
    return watcher.queue;
  }

  /**
   * Rotates `epoch` (for `rewind` or re-hydration of an underlying runtime without stable persistent IDs),
   * optionally replacing turns, and immediately pushes a fresh `snapshot` frame to all active watchers.
   */
  resetTimelineEpoch(sessionId: ID, newTurns: Turn[] = [], newEpoch = `ep_${randomUUID()}`): string {
    const rec = this.requireRecord(sessionId);
    rec.epoch = newEpoch;
    // Pending callbacks keep their original maps and cannot affect a later epoch.
    rec.clientMsgCache = new Map();
    rec.pendingSends = new Map();
    rec.turns.clear();
    rec.nextItemSeqByTurn.clear();
    let maxSeq = 0;
    for (const turn of sortTurns(newTurns)) {
      rec.turns.set(turn.id, structuredClone(turn));
      if (turn.seq > maxSeq) maxSeq = turn.seq;
      const maxItemSeq = turn.items.reduce((acc, it) => (it.seq > acc ? it.seq : acc), -1);
      rec.nextItemSeqByTurn.set(turn.id, maxItemSeq + 1);
    }
    rec.nextTurnSeq = maxSeq + 1;
    this.recomputeDerivedSessionFields(rec);
    this.broadcastSessionHeader(rec);
    for (const w of rec.watchers) {
      if (w.queue.isResyncPending) continue;
      w.queue.push({
        type: "snapshot",
        snapshot: this.getSnapshot(sessionId, w.maxTurns, {
          includeCommands: w.includeCommands,
          ...(w.slotKinds ? { slotKinds: [...w.slotKinds] } : {}),
        }),
      });
    }
    return rec.epoch;
  }

  /** Pushes the current snapshot to any active session watchers without rotating the epoch. */
  pushSnapshotToWatchers(sessionId: ID): void {
    const rec = this.requireRecord(sessionId);
    if (rec.watchers.size === 0) return;
    for (const w of rec.watchers) {
      if (w.queue.isResyncPending) continue;
      w.queue.push({
        type: "snapshot",
        snapshot: this.getSnapshot(sessionId, w.maxTurns, {
          includeCommands: w.includeCommands,
          ...(w.slotKinds ? { slotKinds: [...w.slotKinds] } : {}),
        }),
      });
    }
  }

  // ── Turns & Items (Monotonic Seq + Immutable IDs within Epoch) ─────────────────────────────────

  allocateTurnSeq(sessionId: ID, slotId?: ID): number {
    const rec = this.requireRecord(sessionId);
    if (slotId !== undefined) {
      const slotRec = rec.slots.get(slotId);
      if (!slotRec || slotRec.kind !== "timeline") {
        throw new AapError("not_found", `Timeline slot not found: ${slotId}`);
      }
      const seq = slotRec.nextTurnSeq;
      slotRec.nextTurnSeq += 1;
      return seq;
    }
    const seq = rec.nextTurnSeq;
    rec.nextTurnSeq += 1;
    return seq;
  }

  allocateItemSeq(sessionId: ID, turnId: ID, slotId?: ID): number {
    const rec = this.requireRecord(sessionId);
    const map =
      slotId !== undefined
        ? (() => {
            const slotRec = rec.slots.get(slotId);
            if (!slotRec || slotRec.kind !== "timeline") {
              throw new AapError("not_found", `Timeline slot not found: ${slotId}`);
            }
            return slotRec.nextItemSeqByTurn;
          })()
        : rec.nextItemSeqByTurn;
    const next = map.get(turnId) ?? 0;
    map.set(turnId, next + 1);
    return next;
  }

  getTurns(sessionId: ID, slotId?: ID): Turn[] {
    const rec = this.requireRecord(sessionId);
    if (slotId !== undefined) {
      const slotRec = rec.slots.get(slotId);
      if (!slotRec || slotRec.kind !== "timeline") {
        throw new AapError("not_found", `Timeline slot not found: ${slotId}`);
      }
      return sortTurns([...slotRec.turns.values()]).map((t) => structuredClone(t));
    }
    return sortTurns([...rec.turns.values()]).map((t) => structuredClone(t));
  }

  getTurn(sessionId: ID, turnId: ID, slotId?: ID): Turn | undefined {
    const rec = this.requireRecord(sessionId);
    const turn =
      slotId !== undefined
        ? (() => {
            const slotRec = rec.slots.get(slotId);
            return slotRec?.kind === "timeline" ? slotRec.turns.get(turnId) : undefined;
          })()
        : rec.turns.get(turnId);
    return turn ? structuredClone(turn) : undefined;
  }

  /** Looks up a single item inside a turn without cloning the entire turn. */
  getItem(sessionId: ID, turnId: ID, itemId: ID, slotId?: ID): TimelineItem | undefined {
    const rec = this.requireRecord(sessionId);
    const turn =
      slotId !== undefined
        ? (() => {
            const slotRec = rec.slots.get(slotId);
            return slotRec?.kind === "timeline" ? slotRec.turns.get(turnId) : undefined;
          })()
        : rec.turns.get(turnId);
    if (!turn) return undefined;
    const found = turn.items.find((it) => it.id === itemId);
    return found ? structuredClone(found) : undefined;
  }

  /** Checks whether an item id already exists in a turn without cloning. */
  hasItem(sessionId: ID, turnId: ID, itemId: ID, slotId?: ID): boolean {
    const rec = this.requireRecord(sessionId);
    const turn =
      slotId !== undefined
        ? (() => {
            const slotRec = rec.slots.get(slotId);
            return slotRec?.kind === "timeline" ? slotRec.turns.get(turnId) : undefined;
          })()
        : rec.turns.get(turnId);
    if (!turn) return false;
    return turn.items.some((it) => it.id === itemId);
  }

  upsertTurn(
    sessionId: ID,
    turn: Turn,
    options?: { slotId?: ID; silent?: boolean; preserveUpdatedAt?: boolean },
  ): Turn {
    const rec = this.requireRecord(sessionId);
    const slotId = options?.slotId;

    if (slotId !== undefined) {
      const slotRec = rec.slots.get(slotId);
      if (!slotRec || slotRec.kind !== "timeline") {
        throw new AapError("not_found", `Timeline slot not found: ${slotId}`);
      }
      const existing = slotRec.turns.get(turn.id);
      if (existing && existing.seq !== turn.seq) {
        throw new AapError("internal", `Immutable turn.seq violated for ${turn.id}: ${existing.seq} -> ${turn.seq}`);
      }
      if (turn.seq >= slotRec.nextTurnSeq) slotRec.nextTurnSeq = turn.seq + 1;
      const normalized: Turn = { ...structuredClone(turn), items: sortItems(turn.items) };
      const maxItemSeq = normalized.items.reduce((acc, it) => (it.seq > acc ? it.seq : acc), -1);
      const prevNext = slotRec.nextItemSeqByTurn.get(turn.id) ?? 0;
      if (maxItemSeq + 1 > prevNext) slotRec.nextItemSeqByTurn.set(turn.id, maxItemSeq + 1);
      slotRec.turns.set(turn.id, normalized);

      if (!options?.silent) {
        const watchers = rec.slotWatchers.get(slotId);
        if (watchers) {
          for (const sw of watchers) {
            if (sw.queue.isResyncPending) continue;
            sw.queue.push({ type: "turn_upsert", epoch: slotRec.epoch, turn: structuredClone(normalized) });
          }
        }
      }
      return structuredClone(normalized);
    }

    const existing = rec.turns.get(turn.id);
    if (existing && existing.seq !== turn.seq) {
      throw new AapError("internal", `Immutable turn.seq violated for ${turn.id}: ${existing.seq} -> ${turn.seq}`);
    }
    if (turn.seq >= rec.nextTurnSeq) rec.nextTurnSeq = turn.seq + 1;
    const normalized: Turn = { ...structuredClone(turn), items: sortItems(turn.items) };
    const maxItemSeq = normalized.items.reduce((acc, it) => (it.seq > acc ? it.seq : acc), -1);
    const prevNext = rec.nextItemSeqByTurn.get(turn.id) ?? 0;
    if (maxItemSeq + 1 > prevNext) rec.nextItemSeqByTurn.set(turn.id, maxItemSeq + 1);

    const isNewTurn = !existing;
    rec.turns.set(turn.id, normalized);
    if (!options?.preserveUpdatedAt) {
      rec.session.updated_at = normalized.ended_at ?? normalized.started_at;
    }
    if (isNewTurn) {
      this.recomputeDerivedSessionFields(rec);
      this.broadcastSessionHeader(rec);
    }

    if (!options?.silent) {
      for (const w of rec.watchers) {
        if (w.queue.isResyncPending) continue;
        w.queue.push({ type: "turn_upsert", epoch: rec.epoch, turn: structuredClone(normalized) });
      }
    }
    return structuredClone(normalized);
  }

  upsertItem(sessionId: ID, turnId: ID, item: TimelineItem, options?: { slotId?: ID; silent?: boolean }): TimelineItem {
    const rec = this.requireRecord(sessionId);
    const slotId = options?.slotId;

    if (slotId !== undefined) {
      const slotRec = rec.slots.get(slotId);
      if (!slotRec || slotRec.kind !== "timeline") {
        throw new AapError("not_found", `Timeline slot not found: ${slotId}`);
      }
      const turn = slotRec.turns.get(turnId);
      if (!turn) throw new AapError("not_found", `Turn ${turnId} not found in slot ${slotId}`);
      const existingIdx = turn.items.findIndex((it) => it.id === item.id);
      const existing = existingIdx >= 0 ? turn.items[existingIdx] : undefined;
      if (existing && existing.seq !== item.seq) {
        throw new AapError("internal", `Immutable item.seq violated for ${item.id}: ${existing.seq} -> ${item.seq}`);
      }
      const prevNext = slotRec.nextItemSeqByTurn.get(turnId) ?? 0;
      if (item.seq >= prevNext) slotRec.nextItemSeqByTurn.set(turnId, item.seq + 1);

      const cloned = structuredClone(item);
      if (existingIdx >= 0) {
        turn.items[existingIdx] = cloned;
      } else if (turn.items.length === 0 || cloned.seq >= turn.items[turn.items.length - 1]!.seq) {
        turn.items.push(cloned);
      } else {
        turn.items = sortItems([...turn.items, cloned]);
      }

      if (!options?.silent) {
        const watchers = rec.slotWatchers.get(slotId);
        if (watchers) {
          for (const sw of watchers) {
            if (sw.queue.isResyncPending) continue;
            sw.queue.push({
              type: "item_upsert",
              epoch: slotRec.epoch,
              turn_id: turnId,
              item: structuredClone(cloned),
            });
          }
        }
      }
      return structuredClone(cloned);
    }

    const turn = rec.turns.get(turnId);
    if (!turn) throw new AapError("not_found", `Turn ${turnId} not found in session ${sessionId}`);
    const existingIdx = turn.items.findIndex((it) => it.id === item.id);
    const existing = existingIdx >= 0 ? turn.items[existingIdx] : undefined;
    if (existing && existing.seq !== item.seq) {
      throw new AapError("internal", `Immutable item.seq violated for ${item.id}: ${existing.seq} -> ${item.seq}`);
    }
    const prevNext = rec.nextItemSeqByTurn.get(turnId) ?? 0;
    if (item.seq >= prevNext) rec.nextItemSeqByTurn.set(turnId, item.seq + 1);

    const cloned = structuredClone(item);
    if (existingIdx >= 0) {
      turn.items[existingIdx] = cloned;
    } else if (turn.items.length === 0 || cloned.seq >= turn.items[turn.items.length - 1]!.seq) {
      turn.items.push(cloned);
    } else {
      turn.items = sortItems([...turn.items, cloned]);
    }

    if (!options?.silent) {
      for (const w of rec.watchers) {
        if (w.queue.isResyncPending) continue;
        w.queue.push({
          type: "item_upsert",
          epoch: rec.epoch,
          turn_id: turnId,
          item: structuredClone(cloned),
        });
      }
    }
    return structuredClone(cloned);
  }

  // ── User Message Idempotency & Queue ───────────────────────────────────────────────────────────

  async deduplicateSend(
    sessionId: ID,
    clientMsgId: string,
    execute: () => Promise<SendResult>,
  ): Promise<SendResult> {
    const { clientMsgCache, pendingSends } = this.requireRecord(sessionId);
    const cached = clientMsgCache.get(clientMsgId);
    if (cached) return structuredClone(cached);
    const inFlight = pendingSends.get(clientMsgId);
    if (inFlight) return structuredClone(await inFlight);

    const pending = Promise.resolve().then(execute);
    pendingSends.set(clientMsgId, pending);
    try {
      const result = await pending;
      clientMsgCache.set(clientMsgId, structuredClone(result));
      if (clientMsgCache.size > 256) {
        const oldestKey = clientMsgCache.keys().next().value;
        if (oldestKey !== undefined) clientMsgCache.delete(oldestKey);
      }
      return result;
    } finally {
      pendingSends.delete(clientMsgId);
    }
  }

  getQueued(sessionId: ID): QueuedMessage[] {
    return structuredClone(this.requireRecord(sessionId).queued);
  }

  setQueued(sessionId: ID, queued: QueuedMessage[]): void {
    const rec = this.requireRecord(sessionId);
    rec.queued = structuredClone(queued);
    for (const w of rec.watchers) {
      if (w.queue.isResyncPending) continue;
      w.queue.push({ type: "queued_upsert", queued: structuredClone(rec.queued) });
    }
  }

  // ── Interactions (Zero Revisions + Automatic Slot Bubbling) ────────────────────────────────────

  getInteractions(sessionId: ID): Interaction[] {
    const rec = this.requireRecord(sessionId);
    return [...rec.interactions.values()].map((i) => structuredClone(i));
  }

  getInteraction(sessionId: ID, interactionId: ID): Interaction | undefined {
    const rec = this.requireRecord(sessionId);
    const found = rec.interactions.get(interactionId);
    return found ? structuredClone(found) : undefined;
  }

  putInteraction(sessionId: ID, interaction: Interaction): void {
    const rec = this.requireRecord(sessionId);
    if (rec.closedInteractionIds.has(interaction.id)) {
      throw new AapError("invalid_argument", `Interaction ID "${interaction.id}" was already closed; allocate a new ID`);
    }
    rec.interactions.set(interaction.id, structuredClone(interaction));
    this.recomputeDerivedSessionFields(rec);
    this.broadcastSessionHeader(rec);
    this.broadcastInteractions(rec);
    if (interaction.slot_id) {
      const slotRec = rec.slots.get(interaction.slot_id);
      if (slotRec) this.broadcastSlotSummary(rec, slotRec.summary);
    }
  }

  /**
   * Atomically closes a one-shot gate interaction. First caller wins; concurrent callers receive `interaction_closed`.
   */
  closeInteraction(sessionId: ID, interactionId: ID): Interaction {
    const rec = this.requireRecord(sessionId);
    const existing = rec.interactions.get(interactionId);
    if (!existing) {
      if (rec.closedInteractionIds.has(interactionId)) {
        throw new AapError("interaction_closed", `Interaction "${interactionId}" has already been resolved or closed`);
      }
      throw new AapError("not_found", `Interaction "${interactionId}" not found`);
    }
    rec.interactions.delete(interactionId);
    rec.closedInteractionIds.add(interactionId);
    if (rec.closedInteractionIds.size > 512) {
      const first = rec.closedInteractionIds.values().next().value;
      if (first !== undefined) rec.closedInteractionIds.delete(first);
    }
    this.recomputeDerivedSessionFields(rec);
    this.broadcastSessionHeader(rec);
    this.broadcastInteractions(rec);
    if (existing.slot_id) {
      const slotRec = rec.slots.get(existing.slot_id);
      if (slotRec) this.broadcastSlotSummary(rec, slotRec.summary);
    }
    return existing;
  }

  private broadcastInteractions(rec: SessionRecord): void {
    if (rec.watchers.size === 0) return;
    const list = [...rec.interactions.values()].map((i) => structuredClone(i));
    for (const w of rec.watchers) {
      if (w.queue.isResyncPending) continue;
      w.queue.push({ type: "interactions_upsert", interactions: structuredClone(list) });
    }
  }

  // ── Polymorphic Slots ──────────────────────────────────────────────────────────────────────────

  upsertTimelineSlot(
    sessionId: ID,
    summary: SlotSummary & { kind: "timeline" },
    options?: { epoch?: string },
  ): void {
    const rec = this.requireRecord(sessionId);
    rec.slotBaseStatus.set(summary.id, summary.status);
    const existing = rec.slots.get(summary.id);
    if (existing && existing.kind === "timeline") {
      existing.summary = structuredClone(summary);
      if (options?.epoch && options.epoch !== existing.epoch) {
        existing.epoch = options.epoch;
        existing.turns.clear();
        existing.nextItemSeqByTurn.clear();
        existing.nextTurnSeq = 1;
      }
    } else {
      rec.slots.set(summary.id, {
        kind: "timeline",
        summary: structuredClone(summary),
        epoch: options?.epoch ?? `slep_${randomUUID()}`,
        turns: new Map(),
        nextTurnSeq: 1,
        nextItemSeqByTurn: new Map(),
      });
    }
    this.recomputeDerivedSessionFields(rec);
    const current = rec.slots.get(summary.id)!;
    this.broadcastSlotSummary(rec, current.summary);
  }

  upsertDocumentSlot(
    sessionId: ID,
    summary: SlotSummary & { kind: "document" },
    mimeType: string,
    content: string,
  ): void {
    const rec = this.requireRecord(sessionId);
    rec.slotBaseStatus.set(summary.id, summary.status);
    rec.slots.set(summary.id, {
      kind: "document",
      summary: structuredClone(summary),
      mime_type: mimeType,
      content,
    });
    this.recomputeDerivedSessionFields(rec);
    const slotRec = rec.slots.get(summary.id)!;
    this.broadcastSlotSummary(rec, slotRec.summary);
    this.broadcastSlotFullSnapshot(rec, summary.id);
  }

  upsertChecklistSlot(
    sessionId: ID,
    summary: SlotSummary & { kind: "checklist" },
    entries: ChecklistEntry[],
    options?: { silent?: boolean },
  ): void {
    const rec = this.requireRecord(sessionId);
    const clonedEntries = structuredClone(entries);
    const total = clonedEntries.length;
    const done = clonedEntries.filter((e) => e.status === "completed").length;
    const active = clonedEntries.find((e) => e.status === "in_progress")?.text;
    const hasFailed = clonedEntries.some((e) => e.status === "failed");
    const clonedSummary: SlotSummary & { kind: "checklist" } = structuredClone(summary);
    if (clonedSummary.summary === undefined && total > 0) {
      clonedSummary.summary = `${done}/${total}`;
    }
    const nextExt: Record<string, unknown> = { ...(clonedSummary.ext ?? {}) };
    nextExt["aap/checklist_done"] = done;
    nextExt["aap/checklist_total"] = total;
    if (active) nextExt["aap/checklist_active"] = active;
    else delete nextExt["aap/checklist_active"];
    if (hasFailed) nextExt["aap/checklist_failed"] = true;
    else delete nextExt["aap/checklist_failed"];
    clonedSummary.ext = nextExt;

    rec.slotBaseStatus.set(clonedSummary.id, clonedSummary.status);
    rec.slots.set(clonedSummary.id, {
      kind: "checklist",
      summary: clonedSummary,
      entries: clonedEntries,
    });
    this.recomputeDerivedSessionFields(rec);
    if (!options?.silent) {
      const slotRec = rec.slots.get(clonedSummary.id)!;
      this.broadcastSlotSummary(rec, slotRec.summary);
      this.broadcastSlotFullSnapshot(rec, clonedSummary.id);
    }
  }

  upsertLogSlot(
    sessionId: ID,
    summary: SlotSummary & { kind: "log" },
    text: string,
    extra?: { truncated?: boolean; exit_code?: number },
  ): void {
    const rec = this.requireRecord(sessionId);
    rec.slotBaseStatus.set(summary.id, summary.status);
    rec.slots.set(summary.id, {
      kind: "log",
      summary: structuredClone(summary),
      text,
      truncated: extra?.truncated,
      exit_code: extra?.exit_code,
    });
    this.recomputeDerivedSessionFields(rec);
    const slotRec = rec.slots.get(summary.id)!;
    this.broadcastSlotSummary(rec, slotRec.summary);
    this.broadcastSlotFullSnapshot(rec, summary.id);
  }

  deleteSlot(sessionId: ID, slotId: ID): void {
    const rec = this.requireRecord(sessionId);
    const existing = rec.slots.get(slotId);
    if (!existing) return;
    rec.slots.delete(slotId);
    rec.slotBaseStatus.delete(slotId);
    // Cancel any open interactions tied to this slot
    let removedInteractions = false;
    for (const [intId, interaction] of rec.interactions.entries()) {
      if (interaction.slot_id === slotId) {
        rec.interactions.delete(intId);
        rec.closedInteractionIds.add(intId);
        removedInteractions = true;
      }
    }
    if (removedInteractions) {
      this.recomputeDerivedSessionFields(rec);
      this.broadcastSessionHeader(rec);
      this.broadcastInteractions(rec);
    }
    for (const w of rec.watchers) {
      if (w.slotKinds && !w.slotKinds.has(existing.kind)) continue;
      if (w.queue.isResyncPending) continue;
      w.queue.push({ type: "slot_deleted", slot_id: slotId });
    }
    for (const sw of rec.slotsWatchers) {
      if (sw.kinds && !sw.kinds.has(existing.kind)) continue;
      if (sw.queue.isResyncPending) continue;
      sw.queue.push({ type: "slot_deleted", slot_id: slotId });
    }
    const swSet = rec.slotWatchers.get(slotId);
    if (swSet) {
      for (const sw of swSet) {
        sw.queue.push({ type: "slot_deleted", slot_id: slotId });
        sw.queue.close();
      }
      rec.slotWatchers.delete(slotId);
    }
  }

  getSlotSnapshot(sessionId: ID, slotId: ID, maxTurns = DEFAULT_SNAPSHOT_MAX_TURNS): SlotSnapshot {
    const rec = this.requireRecord(sessionId);
    const slotRec = rec.slots.get(slotId);
    if (!slotRec) throw new AapError("not_found", `Slot not found: ${slotId}`);
    return this.buildSlotSnapshot(slotRec, maxTurns);
  }

  watchSlot(sessionId: ID, slotId: ID, maxTurns = DEFAULT_SNAPSHOT_MAX_TURNS, signal?: AbortSignal): AsyncIterable<SlotWatchEvent> {
    const rec = this.requireRecord(sessionId);
    const slotRec = rec.slots.get(slotId);
    if (!slotRec) throw new AapError("not_found", `Slot not found: ${slotId}`);

    let set = rec.slotWatchers.get(slotId);
    if (!set) {
      set = new Set();
      rec.slotWatchers.set(slotId, set);
    }
    const watcher = {
      maxTurns,
      queue: new CoalescingWatchQueue<SlotWatchEvent>({
        maxBufferedFrames: this.maxWatchBufferedFrames,
        maxBufferedBytes: this.maxWatchBufferedBytes,
        isTerminalEvent: (ev) => ev.type === "slot_deleted",
        buildSnapshot: () => {
          const curSlot = this.sessions.get(sessionId)?.slots.get(slotId);
          return curSlot ? { type: "slot_snapshot", snapshot: this.buildSlotSnapshot(curSlot, maxTurns) } : null;
        },
        onClose: () => {
          set?.delete(watcher);
        },
      }),
    };
    set.add(watcher);
    watcher.queue.observeAbort(signal);
    watcher.queue.push({ type: "slot_snapshot", snapshot: this.buildSlotSnapshot(slotRec, maxTurns) });
    return watcher.queue;
  }

  private buildSlotSnapshot(slotRec: SlotRecord, maxTurns: number): SlotSnapshot {
    switch (slotRec.kind) {
      case "timeline": {
        const { turns, has_more } = sliceTurnsTail(slotRec.turns, maxTurns);
        return {
          kind: "timeline",
          slot: structuredClone(slotRec.summary),
          epoch: slotRec.epoch,
          turns: structuredClone(turns),
          has_more,
        };
      }
      case "document":
        return {
          kind: "document",
          slot: structuredClone(slotRec.summary),
          mime_type: slotRec.mime_type,
          content: slotRec.content,
        };
      case "checklist":
        return {
          kind: "checklist",
          slot: structuredClone(slotRec.summary),
          entries: structuredClone(slotRec.entries),
        };
      case "log":
        return {
          kind: "log",
          slot: structuredClone(slotRec.summary),
          text: slotRec.text,
          ...(slotRec.truncated !== undefined ? { truncated: slotRec.truncated } : {}),
          ...(slotRec.exit_code !== undefined ? { exit_code: slotRec.exit_code } : {}),
        };
    }
  }

  private broadcastSlotSummary(rec: SessionRecord, summary: SlotSummary): void {
    for (const w of rec.watchers) {
      if (w.slotKinds && !w.slotKinds.has(summary.kind)) continue;
      if (w.queue.isResyncPending) continue;
      w.queue.push({ type: "slot_summary_upsert", slot: structuredClone(summary) });
    }
    for (const sw of rec.slotsWatchers) {
      if (sw.kinds && !sw.kinds.has(summary.kind)) continue;
      if (sw.queue.isResyncPending) continue;
      sw.queue.push({ type: "slot_summary_upsert", slot: structuredClone(summary) });
    }
    const swSet = rec.slotWatchers.get(summary.id);
    if (swSet) {
      for (const sw of swSet) {
        if (sw.queue.isResyncPending) continue;
        sw.queue.push({ type: "slot_summary_upsert", slot: structuredClone(summary) });
      }
    }
  }

  private broadcastSlotFullSnapshot(rec: SessionRecord, slotId: ID): void {
    const slotRec = rec.slots.get(slotId);
    const swSet = rec.slotWatchers.get(slotId);
    if (!slotRec || !swSet) return;
    for (const sw of swSet) {
      if (sw.queue.isResyncPending) continue;
      sw.queue.push({ type: "slot_snapshot", snapshot: this.buildSlotSnapshot(slotRec, sw.maxTurns) });
    }
  }
}
