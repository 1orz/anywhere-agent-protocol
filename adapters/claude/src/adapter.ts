import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { open, readFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  AAP_PROTOCOL_VERSION,
  AapError,
  AapSessionEngine,
  cap,
  type AapHandler,
  type AgentDescriptor,
  type AgentsWatchEvent,
  type AuthenticateResult,
  type CallOptions,
  type Command,
  type CommandInvocation,
  type ContentPart,
  type CreateSessionRequest,
  type CreateSessionResponse,
  type FormField,
  type ID,
  type InspectContextRequest,
  type InspectContextResponse,
  type Interaction,
  type InteractionAction,
  type RunSessionActionResponse,
  type Selection,
  type SelectionValue,
  type SendResult,
  type Session,
  type SessionAction,
  type SessionsWatchEvent,
  type SlotKind,
  type SlotSnapshot,
  type SlotSummary,
  type SlotsWatchEvent,
  type SlotWatchEvent,
  type Snapshot,
  type TimelineItem,
  type TimelineSlice,
  type ToolItem,
  type Turn,
  type WatchEvent,
} from "@anywhere-labs/aap";
import {
  isWindowsPosixShim,
  mapElicitationFields,
  clipSessionTitle,
  mapElicitationInputToContent,
  normalizeCommandName,
  resolveSessionTitle,
  resolveWindowsCmdShimToExe,
  resolveWindowsCmdShimToJs,
  sanitizeChildEnv,
  type ElicitationRequestedSchema,
} from "@anywhere-labs/aap/adapters";
import * as sdk from "@anthropic-ai/claude-agent-sdk";
import type {
  ElicitationRequest,
  ElicitationResult,
  ModelInfo,
  PermissionMode,
  PermissionResult,
  PermissionUpdate,
  Query,
  SDKControlInitializeResponse,
  SDKMessage,
  SDKSessionInfo,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";

import {
  AGENT_TOOL_NAMES,
  CLAUDE_MODES,
  COMPACTION_MARKER,
  buildClaudeCapabilities,
  buildHistory,
  buildPreSessionSelections,
  buildToolItem,
  compactSummaryText,
  isRec,
  partsToClaudeContent,
  todosToEntries,
  toolResultText,
  userTextToParts,
  type HistoryMessage,
} from "./mapper.js";

/** The slice of the Claude Agent SDK the adapter uses; tests replace it with a fake. */
export interface ClaudeSdk {
  query: typeof sdk.query;
  listSessions: typeof sdk.listSessions;
  getSessionMessages: typeof sdk.getSessionMessages;
  getSessionInfo: typeof sdk.getSessionInfo;
  renameSession: typeof sdk.renameSession;
  tagSession: typeof sdk.tagSession;
  deleteSession: typeof sdk.deleteSession;
  archiveSession: typeof sdk.archiveSession;
  unarchiveSession: typeof sdk.unarchiveSession;
  forkSession: typeof sdk.forkSession;
  listSubagents: typeof sdk.listSubagents;
  getSubagentMessages: typeof sdk.getSubagentMessages;
}

export interface ClaudeAdapterOptions {
  agentId?: string;
  agentTitle?: string;
  defaultCwd?: string;
  /** Path to the `claude` executable; the SDK's bundled one when omitted. */
  claudeExecutable?: string;
  env?: NodeJS.ProcessEnv;
  onStderr?: (line: string) => void;
  /** Close an idle Claude process after this long (default 10 minutes). */
  idleCloseMs?: number;
  /** Grace delay after top-level `message_stop` (`stop_reason === "end_turn"`) before marking the turn idle if `result` is delayed (default 150ms). */
  earlyIdleDelayMs?: number;
  /** How many stored sessions to list (default 300). */
  sessionListLimit?: number;
  /** Claude's config root (where `projects/` holds transcripts); defaults to `$CLAUDE_CONFIG_DIR` or `~/.claude`. */
  claudeConfigDir?: string;
  sdk?: ClaudeSdk;
}

/** Extensions that `@anthropic-ai/claude-agent-sdk` launches via Node instead of as a native binary. */
const CLAUDE_SDK_SCRIPT_EXTS = [".js", ".mjs", ".tsx", ".ts", ".jsx"] as const;

function isClaudeSdkScriptPath(filePath: string): boolean {
  return CLAUDE_SDK_SCRIPT_EXTS.some((ext) => filePath.endsWith(ext));
}

function isRegularFileSync(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Normalizes `claudeExecutable` for `@anthropic-ai/claude-agent-sdk`'s `pathToClaudeCodeExecutable`:
 * On Windows, the SDK spawns any path not ending in `.js`/`.mjs`/`.ts`/`.tsx`/`.jsx` directly as a
 * native binary without a shell, which fails on npm `.cmd`/`.bat` shims, `.ps1` scripts, and
 * extensionless `#!/bin/sh` shims (e.g. `C:\nvm4w\nodejs\claude`).
 * - Resolves `.cmd`/`.bat` npm shims to their underlying `cli.js` or native `.exe` when present;
 * - Resolves extensionless `#!/bin/sh` shims via sibling `.exe` or `.cmd` -> `cli.js`/`.exe`;
 * - Returns `undefined` when unlaunchable so the SDK falls back cleanly to its bundled `claude.exe`.
 */
export function resolveClaudeCodeExecutable(
  executable: string | undefined,
  options?: { platform?: NodeJS.Platform },
): string | undefined {
  if (!executable) return undefined;
  const platform = options?.platform ?? process.platform;
  if (platform !== "win32") return executable;

  if (isClaudeSdkScriptPath(executable)) return executable;
  const lower = executable.toLowerCase();
  if (lower.endsWith(".exe") || lower.endsWith(".com")) return executable;
  if (lower.endsWith(".ps1")) return undefined;

  if (lower.endsWith(".cmd") || lower.endsWith(".bat")) {
    const jsEntry = resolveWindowsCmdShimToJs(executable);
    if (jsEntry && isClaudeSdkScriptPath(jsEntry)) return jsEntry;
    const exeEntry = resolveWindowsCmdShimToExe(executable);
    return exeEntry ?? undefined;
  }

  // Extensionless path (e.g. `C:\nvm4w\nodejs\claude` from npm/nvm4w): check sibling `.exe`, then `.cmd`/`.bat` -> `cli.js` or `.exe`.
  for (const exeExt of [".exe", ".com"]) {
    const siblingExe = `${executable}${exeExt}`;
    if (isRegularFileSync(siblingExe)) return siblingExe;
  }
  for (const cmdExt of [".cmd", ".bat"]) {
    const siblingCmd = `${executable}${cmdExt}`;
    if (isRegularFileSync(siblingCmd)) {
      const jsEntry = resolveWindowsCmdShimToJs(siblingCmd);
      if (jsEntry && isClaudeSdkScriptPath(jsEntry)) return jsEntry;
      const exeEntry = resolveWindowsCmdShimToExe(siblingCmd);
      if (exeEntry) return exeEntry;
    }
  }
  if (isRegularFileSync(executable) && isWindowsPosixShim(executable)) {
    return undefined;
  }
  return executable;
}

interface ClaudeCatalog {
  at: number;
  models: ModelInfo[];
  commands: Command[];
  version?: string;
  account?: string;
  authenticated: boolean;
  /** Context window of the default model, read once from the catalog query (`getContextUsage`). */
  contextLimit?: number;
}

class InputQueue<T> implements AsyncIterable<T> {
  private readonly items: T[] = [];
  private readonly waiters: Array<(r: IteratorResult<T>) => void> = [];
  private closed = false;

  push(value: T): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value, done: false });
    else this.items.push(value);
  }

  close(): void {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.items.length > 0) return Promise.resolve({ value: this.items.shift()!, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

interface LiveQuery {
  q: Query;
  input: InputQueue<SDKUserMessage>;
  abort: AbortController;
}

interface Target {
  key: string;
  turnId: ID;
  slotId?: ID;
}

interface BlockAcc {
  target: Target;
  itemId: ID;
  seq: number;
  type: "text" | "thinking" | "tool";
  text: string;
  json: string;
  name?: string;
  dirty: boolean;
}

interface ToolRef {
  target: Target;
  name: string;
  item: ToolItem;
}

type TimelineSlot = SlotSummary & { kind: "timeline" };

type PendingInteraction =
  | {
      sessionId: ID;
      kind: "permission" | "question" | "plan";
      input: Record<string, unknown>;
      suggestions: PermissionUpdate[];
      resolve: (result: PermissionResult) => void;
    }
  | {
      sessionId: ID;
      kind: "elicitation";
      elicitationId?: string;
      requestedSchema?: ElicitationRequestedSchema;
      resolve: (result: ElicitationResult) => void;
    };

interface SessionState {
  id: ID;
  cwd: string;
  /**
   * Claude's own id of the transcript the next turn resumes. It differs from `id` after a compaction: Claude writes
   * the continuation to a new session file, which this adapter keeps folded under the conversation's original id.
   */
  nativeId?: string;
  /** Native ids of the folded compaction chain, oldest first (`id` is the first one). */
  chain: string[];
  model?: string;
  extraModel?: ModelInfo;
  effort?: string;
  mode: PermissionMode;
  /** The session has a transcript on disk, so the next process resumes it instead of creating it. */
  exists: boolean;
  /**
   * The SDK's own display title (`customTitle || summary`) when the session was last listed. `summary` falls back to
   * the latest prompt, so it is not shown; a compaction continuation may still carry it, so the fold matches on it.
   */
  listedTitle?: string;
  hydration: Promise<void> | null;
  seenModified: number;
  live: LiveQuery | null;
  starting: Promise<LiveQuery> | null;
  turn: { id: ID; interrupted: boolean } | null;
  /** The active or boundary-opened compaction notice, so running -> boundary -> summary update one timeline card. */
  compactionNotice?: {
    id: string;
    seq: number;
    target: Target;
    status: "running" | "completed";
    statusCleared?: boolean;
    ext: Record<string, unknown>;
  };
  /** User messages handed to Claude that no `result` has answered yet. */
  outstanding: Set<string>;
  /** Early-finished turns (closed after `message_stop` with `stop_reason === "end_turn"`) whose delayed `result` has not arrived yet. */
  earlyFinishedTurns: Set<ID>;
  /** User message UUIDs belonging to early-finished turns still awaiting their delayed `result`. */
  earlyFinishedUuids: Set<string>;
  sent: Set<string>;
  lastUuid: Map<ID, string>;
  resumeAt?: string;
  blocks: Map<string, BlockAcc>;
  currentMessage: Map<string, string>;
  messageStopReason: Map<string, string>;
  messageUserUuids: Map<string, string[]>;
  streamed: Set<string>;
  tools: Map<string, ToolRef>;
  agentCalls: Map<string, { description: string; subagentType?: string }>;
  slots: Map<ID, TimelineSlot>;
  toolSlots: Map<string, ID>;
  taskSlots: Map<string, ID>;
  logSlots: Map<string, SlotSummary & { kind: "log" }>;
  background: Set<ID>;
  subPrompted: Set<ID>;
  flushTimer: NodeJS.Timeout | null;
  idleTimer: NodeJS.Timeout | null;
  interruptTimer: NodeJS.Timeout | null;
  endTurnTimer: NodeJS.Timeout | null;
}

const DEFAULT_TITLE = "New conversation";
/** How the first user message of the session file Claude Code writes after a compaction begins. */
const CONTINUATION_MARKER = COMPACTION_MARKER;
/** Tag this adapter puts on a session it forked, so the fork stays its own conversation instead of folding back. */
const AA_FORK_TAG = "aa-fork";

/** One line of a Claude transcript, as far as hydration and compaction folding read it. */
interface TranscriptRecord {
  type?: string;
  subtype?: string;
  uuid?: string;
  parentUuid?: string | null;
  logicalParentUuid?: string | null;
  isSidechain?: boolean;
  isCompactSummary?: boolean;
  parent_tool_use_id?: string | null;
  message?: unknown;
  content?: unknown;
}

function isTimelineRecord(rec: TranscriptRecord): boolean {
  if (rec.isSidechain === true || typeof rec.uuid !== "string") return false;
  return rec.type === "user" || rec.type === "assistant" || (rec.type === "system" && rec.subtype === "local_command");
}

/**
 * The conversation a transcript holds, oldest first. A compaction leaves a boundary whose `parentUuid` is empty and
 * whose `logicalParentUuid` leads back into the compacted part; following both crosses compactions that
 * `getSessionMessages` stops at, so the earlier part stays visible.
 */
function transcriptMessages(records: TranscriptRecord[]): TranscriptRecord[] {
  const byUuid = new Map<string, TranscriptRecord>();
  for (const rec of records) if (typeof rec.uuid === "string") byUuid.set(rec.uuid, rec);
  let cur: TranscriptRecord | undefined;
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const rec = records[i]!;
    if (isTimelineRecord(rec)) {
      cur = rec;
      break;
    }
  }
  const out: TranscriptRecord[] = [];
  const seen = new Set<string>();
  while (cur && typeof cur.uuid === "string" && !seen.has(cur.uuid)) {
    seen.add(cur.uuid);
    if (isTimelineRecord(cur)) out.push(cur);
    const next = cur.parentUuid ?? cur.logicalParentUuid;
    cur = typeof next === "string" ? byUuid.get(next) : undefined;
  }
  return out.reverse();
}
const TODO_SLOT = "todos";
const PLAN_SLOT = "plan";

/** Symlink-free form of a directory, so `/tmp/x` and the `/private/tmp/x` Claude stores name the same place. */
function canonicalCwd(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return dir;
  }
}

function iso(ms: number | undefined): string {
  return new Date(ms && Number.isFinite(ms) ? ms : Date.now()).toISOString();
}

function clip(text: string, max: number): string {
  const one = text.replace(/\s+/gu, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/**
 * A listed session's title. `customTitle` is the `/rename` or AI title. The SDK's `summary` falls back to the latest
 * prompt ahead of the first one, which would rename the conversation after every turn, so it only stands in for a
 * missing first prompt (a compaction continuation has none).
 */
function sessionTitle(info: SDKSessionInfo, current?: string): string {
  return resolveSessionTitle({
    explicit: info.customTitle,
    current,
    derived: [info.firstPrompt, info.summary],
    placeholders: [DEFAULT_TITLE],
    fallback: "Untitled",
  }).title;
}

/** The title the SDK itself shows for a listed session (`summary` already prefers the custom title). */
function sdkListedTitle(info: SDKSessionInfo): string {
  return resolveSessionTitle({ explicit: info.customTitle, derived: [info.summary, info.firstPrompt], fallback: "Untitled" }).title;
}

function isMode(value: unknown): value is PermissionMode {
  return typeof value === "string" && CLAUDE_MODES.some((m) => m.value === value);
}

/** First-party AAP adapter for Claude Code, driven through the Claude Agent SDK (no ACP in between). */
export class ClaudeAgentAdapter implements AapHandler {
  readonly engine = new AapSessionEngine();
  protected readonly agentId: string;
  protected readonly agentTitle: string;
  protected readonly defaultCwd: string;
  protected readonly sdk: ClaudeSdk;
  protected catalog: ClaudeCatalog | null = null;
  protected catalogInflight: Promise<ClaudeCatalog> | null = null;
  /** Project folders under Claude's config root, scanned for compaction continuations; short-lived cache. */
  private projectsCache: { at: number; dirs: string[] } | null = null;
  /** Whether a stored session is a compaction continuation; a transcript's opening never changes, so this is kept. */
  private readonly continuationCache = new Map<ID, boolean>();
  /** Native ids folded into a conversation, so a client still holding the pre-compaction id lands on it. */
  private readonly chainIds = new Map<ID, ID>();
  /** The conversation a transcript's first user message belongs to, so copied session files fold instead of listing again. */
  private readonly familyRoot = new Map<string, ID>();
  /** A transcript's first user message uuid (its identity across copies); a transcript's opening never changes. */
  private readonly identityCache = new Map<ID, string | null>();
  protected readonly states = new Map<ID, SessionState>();
  protected readonly pending = new Map<ID, PendingInteraction>();
  protected listedAt = 0;
  protected listInflight: Promise<void> | null = null;
  /** Context window per model value, as the live CLI last reported it. */
  protected readonly contextLimits = new Map<string, number>();
  protected closed = false;

  protected constructor(protected readonly options: ClaudeAdapterOptions) {
    this.agentId = options.agentId ?? "claude";
    this.agentTitle = options.agentTitle ?? "Claude Code";
    this.defaultCwd = canonicalCwd(options.defaultCwd ?? process.cwd());
    this.sdk = options.sdk ?? sdk;
    this.syncAgentDescriptor();
  }

  static async connect(options: ClaudeAdapterOptions = {}): Promise<ClaudeAgentAdapter> {
    const adapter = new ClaudeAgentAdapter(options);
    // Warm the catalog and the session list; a failure is reported by the descriptor, not thrown.
    await Promise.all([
      adapter.loadCatalog().catch((err: unknown) => adapter.syncAgentDescriptor(String(err instanceof Error ? err.message : err))),
      adapter.refreshSessions(true).catch(() => undefined),
    ]);
    return adapter;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const st of this.states.values()) this.closeLive(st);
  }

  // ── Agent descriptor & catalog ────────────────────────────────────────────────────────────────

  protected agentRef() {
    return {
      id: this.agentId,
      title: this.agentTitle,
      ...(this.catalog?.version ? { version: this.catalog.version } : {}),
    };
  }

  protected hasEnvCredentials(): boolean {
    const merged = { ...process.env, ...(this.options.env ?? {}) };
    return Boolean(
      merged.ANTHROPIC_API_KEY?.trim() ||
        merged.ANTHROPIC_AUTH_TOKEN?.trim() ||
        merged.CLAUDE_CODE_OAUTH_TOKEN?.trim(),
    );
  }

  protected syncAgentDescriptor(error?: string): void {
    const authenticated = this.catalog ? this.catalog.authenticated : this.hasEnvCredentials();
    const desc: AgentDescriptor = {
      id: this.agentId,
      title: this.agentTitle,
      ...(this.catalog?.version ? { version: this.catalog.version } : {}),
      protocol_version: AAP_PROTOCOL_VERSION,
      status: error ? "error" : "ready",
      ...(error ? { error_message: error } : {}),
      auth: {
        status: authenticated ? "authenticated" : "unauthenticated",
        ...(authenticated && this.catalog?.account ? { account_label: this.catalog.account } : {}),
        methods: [],
      },
      capabilities: {
        create_session: cap(true, !error, error ? "agent_error" : undefined),
        get_sessions: cap(true, true),
        watch_sessions: cap(true, true),
        inspect_context: cap(true, true),
      },
    };
    this.engine.upsertAgent(desc);
  }

  protected baseQueryOptions(cwd: string): Record<string, unknown> {
    const needsCleanEnv = Boolean(this.options.env) || process.env.ELECTRON_RUN_AS_NODE !== undefined;
    const claudeExecutable = resolveClaudeCodeExecutable(this.options.claudeExecutable);
    return {
      cwd,
      ...(claudeExecutable ? { pathToClaudeCodeExecutable: claudeExecutable } : {}),
      ...(needsCleanEnv ? { env: sanitizeChildEnv(process.env, this.options.env) } : {}),
      ...(this.options.onStderr ? { stderr: (data: string) => this.options.onStderr?.(data.trimEnd()) } : {}),
    };
  }

  /** One throwaway `query()` that is only initialized, never prompted: models, effort levels and commands. */
  protected async loadCatalog(): Promise<ClaudeCatalog> {
    if (this.catalog && Date.now() - this.catalog.at < 10 * 60_000) return this.catalog;
    if (this.catalogInflight) return this.catalogInflight;
    this.catalogInflight = (async () => {
      const abort = new AbortController();
      const q = this.sdk.query({
        prompt: (async function* () {})(),
        options: { ...this.baseQueryOptions(this.defaultCwd), abortController: abort, persistSession: false },
      });
      try {
        const init: SDKControlInitializeResponse = await q.initializationResult();
        const commands: Command[] = init.commands.map((c) => {
          const clean = normalizeCommandName(c.name);
          return {
            id: clean,
            name: clean,
            description: c.description,
            source: "skill",
            execution: "turn",
            args: { mode: "optional", ...(c.argumentHint ? { placeholder: c.argumentHint } : {}) },
          };
        });
        const version = (init as { claude_code_version?: string }).claude_code_version;
        const accountInfo = init.account;
        const hasAccount = Boolean(
          accountInfo?.email?.trim() ||
            accountInfo?.organization?.trim() ||
            accountInfo?.subscriptionType?.trim() ||
            accountInfo?.tokenSource?.trim() ||
            accountInfo?.apiKeySource?.trim() ||
            (accountInfo?.apiProvider && accountInfo.apiProvider !== "firstParty"),
        );
        const authenticated = hasAccount || this.hasEnvCredentials();
        const account =
          accountInfo?.email?.trim() ||
          accountInfo?.organization?.trim() ||
          (accountInfo?.apiKeySource?.trim() ? "API Key" : undefined);
        const contextLimit = await this.readContextLimit(q);
        const next: ClaudeCatalog = {
          at: Date.now(),
          models: init.models,
          commands,
          authenticated,
          ...(version ? { version } : {}),
          ...(account ? { account } : {}),
          ...(contextLimit ? { contextLimit } : {}),
        };
        this.catalog = next;
        this.syncAgentDescriptor();
        // Sessions listed while the catalog was still loading were published without the model and effort pickers.
        for (const st of this.states.values()) if (this.engine.hasSession(st.id)) this.syncHeader(st);
        return next;
      } finally {
        abort.abort();
        this.catalogInflight = null;
      }
    })();
    return this.catalogInflight;
  }

  // ── Session registry ──────────────────────────────────────────────────────────────────────────

  protected newState(id: ID, cwd: string, exists: boolean): SessionState {
    const st: SessionState = {
      id,
      nativeId: id,
      chain: [id],
      cwd,
      mode: "default",
      exists,
      hydration: null,
      seenModified: 0,
      live: null,
      starting: null,
      turn: null,
      outstanding: new Set(),
      earlyFinishedTurns: new Set(),
      earlyFinishedUuids: new Set(),
      sent: new Set(),
      lastUuid: new Map(),
      blocks: new Map(),
      currentMessage: new Map(),
      messageStopReason: new Map(),
      messageUserUuids: new Map(),
      streamed: new Set(),
      tools: new Map(),
      agentCalls: new Map(),
      slots: new Map(),
      toolSlots: new Map(),
      taskSlots: new Map(),
      logSlots: new Map(),
      background: new Set(),
      subPrompted: new Set(),
      flushTimer: null,
      idleTimer: null,
      interruptTimer: null,
      endTurnTimer: null,
    };
    this.states.set(id, st);
    return st;
  }

  protected state(sessionId: ID): SessionState {
    const st = this.states.get(this.chainIds.get(sessionId) ?? sessionId);
    if (!st) throw new AapError("not_found", `Session not found: ${sessionId}`);
    return st;
  }

  protected selectionsFor(st: SessionState): Selection[] {
    const models = this.catalog?.models ?? [];
    return buildPreSessionSelections(st.extraModel ? [...models, st.extraModel] : models, {
      ...(st.model ? { model: st.model } : {}),
      ...(st.effort ? { effort: st.effort } : {}),
      mode: st.mode,
    });
  }

  /** Re-derives capabilities, selections and commands from the adapter's state and publishes the header. */
  protected syncHeader(st: SessionState, patch: Partial<Session> = {}): Session {
    return this.engine.updateSession(st.id, (cur) => ({
      ...cur,
      ...patch,
      status: st.turn ? "running" : cur.status === "error" ? "error" : "idle",
      capabilities: buildClaudeCapabilities({ running: Boolean(st.turn), checkpointing: true }),
      selections: this.selectionsFor(st),
      commands: this.catalog?.commands ?? cur.commands,
      actions: this.sessionActions(st),
    }));
  }

  /**
   * What the session offers beyond messaging. Claude Code has no archive command, but the Agent SDK archives a stored
   * session with `archiveSession()`, and an archived session answers a later prompt by unarchiving itself.
   */
  protected sessionActions(st: SessionState): SessionAction[] {
    return [
      {
        id: "archive",
        label: "Archive conversation",
        description: "Archive this conversation in Claude Code",
        kind: "button",
        ...(st.turn ? { disabled: true, disabled_reason: "turn_running" } : {}),
      },
    ];
  }

  protected sessionFromInfo(info: SDKSessionInfo, st: SessionState): Session {
    const title = sessionTitle(info);
    st.listedTitle = sdkListedTitle(info);
    return {
      id: info.sessionId,
      agent: this.agentRef(),
      native_session_id: info.sessionId,
      title,
      ...(info.cwd ? { cwd: canonicalCwd(info.cwd) } : {}),
      ...(info.gitBranch ? { branch: info.gitBranch } : {}),
      status: "idle",
      created_at: iso(info.createdAt ?? info.lastModified),
      updated_at: iso(info.lastModified),
      capabilities: buildClaudeCapabilities({ running: false, checkpointing: true }),
      selections: this.selectionsFor(st),
      commands: this.catalog?.commands ?? [],
      actions: this.sessionActions(st),
    };
  }

  /** Picks up sessions from disk, including ones the `claude` CLI created or changed outside the adapter. */
  protected async refreshSessions(force = false): Promise<void> {
    if (!force && Date.now() - this.listedAt < 3000) return;
    if (this.listInflight) return this.listInflight;
    this.listInflight = (async () => {
      try {
        const infos = await this.sdk.listSessions({ limit: this.options.sessionListLimit ?? 300 });
        this.listedAt = Date.now();
        // Oldest first, so a compaction continuation can fold into the conversation it continues in the same pass.
        const ordered = [...infos]
          .filter((info) => !info.archived)
          .sort((a, b) => (a.createdAt ?? a.lastModified) - (b.createdAt ?? b.lastModified));
        const defaultModeByCwd = new Map<string, PermissionMode>();
        const defaultModeFor = async (dir: string): Promise<PermissionMode> => {
          const cached = defaultModeByCwd.get(dir);
          if (cached) return cached;
          const resolved = (await this.readDefaults(dir)).mode;
          defaultModeByCwd.set(dir, resolved);
          return resolved;
        };
        for (const info of ordered) {
          const cwd = info.cwd ? canonicalCwd(info.cwd) : this.defaultCwd;
          const title = sessionTitle(info);
          // Claude writes a compacted conversation to a new session file; keep it under the original conversation
          // instead of listing it again.
          if (await this.isCompactionContinuation(info)) {
            const host = this.chainHost(info, title, cwd);
            if (host) {
              this.foldContinuation(host, info, title);
              continue;
            }
          }
          // A resume copies the conversation into another session file, which keeps every message uuid — including
          // the first one. Two transcripts that open with the same user message are one conversation.
          const identity = await this.transcriptIdentity(info.sessionId);
          const forked = info.tag === AA_FORK_TAG;
          if (identity && !forked) {
            const root = this.familyRoot.get(identity);
            const host = root && root !== info.sessionId ? this.states.get(root) : undefined;
            if (host) {
              this.foldContinuation(host, info, title);
              continue;
            }
          }
          const known = this.states.get(info.sessionId);
          if (!known) {
            const st = this.newState(info.sessionId, cwd, true);
            st.mode = await defaultModeFor(cwd);
            st.seenModified = info.lastModified;
            this.engine.registerSession(this.sessionFromInfo(info, st));
            // A fork is a conversation of its own; copies of it fold into the fork from here on.
            if (identity && (forked || !this.familyRoot.has(identity))) this.familyRoot.set(identity, info.sessionId);
            continue;
          }
          known.exists = true;
          if (known.live || known.turn || info.lastModified <= known.seenModified + 2000) continue;
          // Changed on disk while the adapter was not driving it: reload the transcript on next open.
          known.seenModified = info.lastModified;
          known.hydration = null;
          known.listedTitle = sdkListedTitle(info);
          this.engine.updateSession(known.id, (cur) => ({
            ...cur,
            title: sessionTitle(info, cur.title),
            updated_at: iso(info.lastModified),
          }));
        }
      } finally {
        this.listInflight = null;
      }
    })();
    return this.listInflight;
  }

  /** Whether `info` is the continuation Claude Code writes after compacting a conversation. */
  private async isCompactionContinuation(info: SDKSessionInfo): Promise<boolean> {
    if (typeof info.firstPrompt === "string" && info.firstPrompt.length > 0) return false;
    const cached = this.continuationCache.get(info.sessionId);
    if (cached !== undefined) return cached;
    const head = await this.readTranscriptHead(info.sessionId);
    if (head === null) return false; // not readable yet: ask again on the next refresh
    const result = head.includes(CONTINUATION_MARKER);
    this.continuationCache.set(info.sessionId, result);
    return result;
  }

  /**
   * The visible conversation a continuation belongs to: the one already holding it, else the earliest conversation
   * in the same directory with the same title (Claude copies the title to the continuation) that began before it.
   * The title is matched against both the shown title and the one the SDK listed, which may be the latest prompt.
   */
  private chainHost(info: SDKSessionInfo, title: string, cwd: string): SessionState | null {
    const sessionId = info.sessionId;
    for (const st of this.states.values()) {
      if (st.id !== sessionId && st.chain.includes(sessionId)) return st;
    }
    const born = iso(info.createdAt ?? info.lastModified);
    let host: SessionState | null = null;
    let hostCreated = "";
    for (const st of this.states.values()) {
      if (st.id === sessionId || st.cwd !== cwd) continue;
      let current: Session;
      try {
        current = this.engine.getSession(st.id);
      } catch {
        continue;
      }
      if ((current.title !== title && st.listedTitle !== title) || current.created_at >= born) continue;
      if (!host || current.created_at < hostCreated) {
        host = st;
        hostCreated = current.created_at;
      }
    }
    return host;
  }

  /**
   * Point `host` at the continuation's transcript and retire it as a separate conversation. The host keeps its title
   * unless the continuation carries a custom or AI title: without one, the continuation is titled by its latest prompt.
   */
  private foldContinuation(host: SessionState, info: SDKSessionInfo, title: string): void {
    const hidden = this.states.get(info.sessionId);
    if (hidden && hidden.id !== host.id) {
      // An earlier adapter run listed this continuation on its own; take it out of the list.
      this.closeLive(hidden);
      this.states.delete(hidden.id);
      this.engine.deleteSession(hidden.id);
    }
    host.exists = true;
    const added = !host.chain.includes(info.sessionId);
    if (added) host.chain.push(info.sessionId);
    this.chainIds.set(info.sessionId, host.id);
    const latest = host.chain[host.chain.length - 1]!;
    if (!added && info.sessionId !== latest) return;
    if (host.live || host.turn) return; // being driven right now: pick the new transcript up on a later refresh
    host.nativeId = latest;
    host.seenModified = Math.max(host.seenModified, info.lastModified);
    host.hydration = null;
    host.listedTitle = sdkListedTitle(info);
    this.engine.updateSession(host.id, (cur) => ({
      ...cur,
      ...(info.customTitle ? { title } : {}),
      updated_at: iso(info.lastModified),
      native_session_id: info.sessionId,
    }));
  }

  /** Project folders under Claude's config root, where each session's transcript lives; scanned rarely. */
  private async claudeProjects(): Promise<string[]> {
    const now = Date.now();
    if (this.projectsCache && now - this.projectsCache.at < 30_000) return this.projectsCache.dirs;
    const root = this.options.claudeConfigDir ?? this.options.env?.CLAUDE_CONFIG_DIR ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
    let dirs: string[] = [];
    try {
      const entries = await readdir(join(root, "projects"), { withFileTypes: true });
      dirs = entries.filter((e) => e.isDirectory()).map((e) => join(root, "projects", e.name));
    } catch {
      dirs = [];
    }
    this.projectsCache = { at: now, dirs };
    return dirs;
  }

  /** The start of a stored transcript, enough to see its first user message (compaction summaries are long). */
  private async readTranscriptHead(sessionId: ID): Promise<string | null> {
    for (const dir of await this.claudeProjects()) {
      let handle;
      try {
        handle = await open(join(dir, `${sessionId}.jsonl`), "r");
      } catch {
        continue;
      }
      try {
        const buf = Buffer.alloc(256 * 1024);
        const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
        return buf.subarray(0, bytesRead).toString("utf8");
      } finally {
        await handle.close().catch(() => undefined);
      }
    }
    return null;
  }

  /** The whole of a stored transcript; `null` when its file is not here (another host's, or a fake SDK's). */
  private async readTranscript(sessionId: ID): Promise<TranscriptRecord[] | null> {
    for (const dir of await this.claudeProjects()) {
      let text: string;
      try {
        text = await readFile(join(dir, `${sessionId}.jsonl`), "utf8");
      } catch {
        continue;
      }
      const records: TranscriptRecord[] = [];
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line) as unknown;
          if (isRec(rec)) records.push(rec as TranscriptRecord);
        } catch {
          // a torn last line while Claude is still writing; the next read gets it
        }
      }
      return records;
    }
    return null;
  }

  /**
   * The uuid of a transcript's first real user message. Copies of a conversation (a resume writes the whole history to
   * a new session file) keep it, so it tells which transcript is the same conversation.
   */
  private async transcriptIdentity(sessionId: ID): Promise<string | null> {
    const cached = this.identityCache.get(sessionId);
    if (cached !== undefined) return cached;
    const head = await this.readTranscriptHead(sessionId);
    if (head === null) return null; // not readable yet: ask again on the next refresh
    let identity: string | null = null;
    for (const line of head.split("\n")) {
      if (!line.trim()) continue;
      let rec: TranscriptRecord;
      try {
        rec = JSON.parse(line) as TranscriptRecord;
      } catch {
        continue;
      }
      if (rec.type !== "user" || typeof rec.uuid !== "string" || rec.isSidechain === true) continue;
      const content = isRec(rec.message) ? rec.message.content : undefined;
      if (Array.isArray(content) && content.length > 0 && content.every((b) => isRec(b) && b.type === "tool_result")) continue;
      identity = rec.uuid;
      break;
    }
    this.identityCache.set(sessionId, identity);
    return identity;
  }

  /**
   * Everything the conversation said, oldest transcript first and deduplicated by message uuid: a copied transcript
   * holds the whole history, and a compaction that started a new session file leaves the earlier part in the earlier
   * transcript.
   */
  private async historyMessages(st: SessionState): Promise<HistoryMessage[]> {
    const ids = st.chain.length > 0 ? st.chain : [st.nativeId ?? st.id];
    const out: HistoryMessage[] = [];
    const seen = new Set<string>();
    for (const id of ids) {
      const records = await this.readTranscript(id);
      if (records === null) continue;
      for (const rec of transcriptMessages(records)) {
        if (typeof rec.uuid !== "string" || seen.has(rec.uuid)) continue;
        seen.add(rec.uuid);
        if (rec.type === "system" && rec.subtype === "local_command") {
          out.push({
            type: "system",
            subtype: "local_command",
            uuid: rec.uuid,
            message: { content: rec.content },
            parent_tool_use_id: typeof rec.parent_tool_use_id === "string" ? rec.parent_tool_use_id : null,
          });
          continue;
        }
        const content = isRec(rec.message) ? rec.message.content : undefined;
        const compact = rec.isCompactSummary === true || compactSummaryText(content) !== null;
        out.push({
          type: rec.type === "assistant" ? "assistant" : "user",
          uuid: rec.uuid,
          message: rec.message,
          parent_tool_use_id: typeof rec.parent_tool_use_id === "string" ? rec.parent_tool_use_id : null,
          ...(compact ? { compact: true } : {}),
        });
      }
    }
    if (out.length > 0) return out;
    return (await this.sdk.getSessionMessages(st.nativeId ?? st.id, { dir: st.cwd })) as HistoryMessage[];
  }

  protected ensureHydrated(st: SessionState): Promise<void> {
    if (!st.hydration) {
      st.hydration = this.hydrate(st).catch((err: unknown) => {
        st.hydration = null;
        throw AapError.fromUnknown(err);
      });
    }
    return st.hydration;
  }

  protected async hydrate(st: SessionState): Promise<void> {
    if (!st.exists || st.live || st.turn) return;
    const session = this.engine.getSession(st.id);
    const messages = await this.historyMessages(st);
    if (st.live || st.turn) return;
    const built = buildHistory(messages, session.updated_at);
    this.estimateContext(st, messages);
    this.syncHeader(st);
    for (const slot of this.engine.getSnapshot(st.id, 0).slots) this.engine.deleteSlot(st.id, slot.id);
    st.slots.clear();
    st.toolSlots.clear();
    st.lastUuid.clear();
    st.compactionNotice = undefined;
    for (const turn of built.turns) {
      const last = isRec(turn.ext) && typeof turn.ext["claude/last_uuid"] === "string" ? turn.ext["claude/last_uuid"] : undefined;
      if (last) st.lastUuid.set(turn.id, last);
    }
    this.engine.resetTimelineEpoch(st.id, built.turns);
    const now = session.updated_at;
    if (built.todos && built.todos.length > 0) {
      this.engine.upsertChecklistSlot(
        st.id,
        { id: TODO_SLOT, kind: "checklist", role: "plan", title: "Todos", status: "ready", updated_at: now },
        built.todos,
      );
    }
    if (built.plan) {
      this.engine.upsertDocumentSlot(
        st.id,
        { id: PLAN_SLOT, kind: "document", role: "plan", title: "Plan", status: "ready", updated_at: now },
        "text/markdown",
        built.plan,
      );
    }
    await this.hydrateSubagents(st, built.agentCalls, now).catch(() => undefined);
  }

  protected async hydrateSubagents(
    st: SessionState,
    calls: ReturnType<typeof buildHistory>["agentCalls"],
    at: string,
  ): Promise<void> {
    if (calls.size === 0) return;
    const agentIds = (await this.sdk.listSubagents(st.id, { dir: st.cwd })).slice(0, 40);
    const unmatched = new Map(calls);
    for (const agentId of agentIds) {
      const raw = (await this.sdk.getSubagentMessages(st.id, agentId, { dir: st.cwd })) as HistoryMessage[];
      const built = buildHistory(
        raw.map((m) => ({ ...m, parent_tool_use_id: null })),
        at,
      );
      if (built.turns.length === 0) continue;
      const first = built.turns[0]!.items.find((it) => it.type === "user");
      const prompt = first && first.type === "user" ? first.parts.map((p) => (p.type === "text" ? p.text : "")).join("\n") : "";
      const match = [...unmatched.entries()].find(([, c]) => c.prompt && prompt.trim() === c.prompt.trim());
      if (match) unmatched.delete(match[0]);
      const slotId = `sub_${match?.[0] ?? agentId}`;
      const summary: TimelineSlot = {
        id: slotId,
        kind: "timeline",
        role: "subagent",
        title: match?.[1].description ?? "Subagent",
        status: "completed",
        ...(match ? { parent_turn_id: match[1].turnId, parent_item_id: match[0] } : {}),
        updated_at: at,
        ext: { "claude/agent_id": agentId, ...(match?.[1].subagentType ? { "claude/subagent_type": match[1].subagentType } : {}) },
      };
      this.engine.upsertTimelineSlot(st.id, summary);
      st.slots.set(slotId, summary);
      // A subagent is one continuous run: fold whatever turns the transcript split into, into one.
      const items = built.turns.flatMap((t) => t.items).map((it, seq) => ({ ...it, seq }));
      this.engine.upsertTurn(
        st.id,
        { id: "main", seq: 1, status: "completed", started_at: at, ended_at: at, items },
        { slotId, silent: true },
      );
    }
  }

  // ── AapHandler: agents ────────────────────────────────────────────────────────────────────────

  async getAgents(_p: Record<string, never>, _c: CallOptions): Promise<{ agents: AgentDescriptor[] }> {
    return { agents: this.engine.getAgents() };
  }

  watchAgents(_p: Record<string, never>, ctx: CallOptions): AsyncIterable<AgentsWatchEvent> {
    return this.engine.watchAgents(ctx.signal);
  }

  async authenticate(): Promise<AuthenticateResult> {
    this.catalog = null;
    const cat = await this.loadCatalog().catch(() => null);
    if (cat?.authenticated || this.hasEnvCredentials()) {
      return {
        status: "authenticated",
        ...(cat?.account ? { account_label: cat.account } : {}),
      };
    }
    throw new AapError(
      "unauthenticated",
      "Claude Code is not signed in. Run `claude auth login` or configure a model credential.",
    );
  }

  /** Resolve settings per cwd, without leaking project overrides into the shared SDK catalog. */
  protected async readDefaults(cwd: string): Promise<{ mode: PermissionMode; model?: string; effort?: string }> {
    const configRoot = this.options.claudeConfigDir ?? this.options.env?.CLAUDE_CONFIG_DIR ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
    const candidates = [
      join(configRoot, "settings.json"),
      join(cwd, ".claude", "settings.json"),
      join(cwd, ".claude", "settings.local.json"),
    ];
    let mode: PermissionMode = "default";
    let model: string | undefined;
    let envModel: string | undefined;
    let effort: string | undefined;
    const string = (v: unknown) => typeof v === "string" ? v.trim() || undefined : undefined;
    for (const file of candidates) {
      try {
        const raw = JSON.parse(await readFile(file, "utf8")) as unknown;
        if (!isRec(raw)) continue;
        const env = isRec(raw.env) ? raw.env : {};
        envModel = string(env.ANTHROPIC_MODEL) ?? string(raw.ANTHROPIC_MODEL) ?? envModel;
        model = string(raw.model) ?? model;
        effort = string(raw.effortLevel) ?? effort;
        const perms = isRec(raw.permissions) ? raw.permissions : null;
        if (perms && isMode(perms.defaultMode)) {
          mode = perms.defaultMode;
        }
      } catch {
        // Missing or unreadable settings file; keep current default.
      }
    }
    const env = { ...process.env, ...this.options.env };
    return {
      mode,
      model: string(env.ANTHROPIC_MODEL) ?? envModel ?? model,
      effort: string(env.CLAUDE_CODE_EFFORT_LEVEL) ?? effort,
    };
  }

  protected async initialSelections(models: ModelInfo[], cwd: string, draft: Record<string, SelectionValue> = {}) {
    const defaults = await this.readDefaults(cwd);
    const configured = defaults.model;
    const match = configured && (models.find(m => m.value === configured) ??
      models.find(m => m.value !== "default" && m.resolvedModel === configured));
    // A custom provider's explicit model may not be advertised by the SDK.
    const extra = configured && !match ? { value: configured, displayName: configured, description: "" } : undefined;
    const pool = extra ? [...models, extra] : models;
    const model = pool.find(m => m.value === draft.model)?.value ?? (match ? match.value : configured);
    const effort = draft.effort ?? draft.thought_level ?? defaults.effort;
    const selections = buildPreSessionSelections(pool, {
      ...draft, ...(model ? { model } : {}), ...(effort ? { effort } : {}),
    }, defaults.mode);
    return { selections, extra };
  }

  async inspectContext(params: InspectContextRequest, _ctx: CallOptions): Promise<InspectContextResponse> {
    const catalog = await this.loadCatalog();
    const cwd = params.cwd ? canonicalCwd(params.cwd) : this.defaultCwd;
    const { selections } = await this.initialSelections(catalog.models, cwd, params.draft_selections);
    return {
      agent: this.agentRef(),
      cwd,
      capabilities: buildClaudeCapabilities({ running: false, checkpointing: true }),
      selections,
      commands: catalog.commands,
    };
  }

  // ── AapHandler: sessions ──────────────────────────────────────────────────────────────────────

  async getSessions(
    params: { agent?: string; cwd?: string; cursor?: string; limit?: number; summary_only?: boolean },
    _ctx: CallOptions,
  ): Promise<{ sessions: Session[]; next_cursor?: string }> {
    await this.refreshSessions().catch(() => undefined);
    return {
      sessions: this.engine.listSessions({
        ...(params.agent ? { agent: params.agent } : {}),
        ...(params.cwd ? { cwd: canonicalCwd(params.cwd) } : {}),
        ...(params.limit !== undefined ? { limit: params.limit } : {}),
        ...(params.summary_only !== undefined ? { summaryOnly: params.summary_only } : {}),
      }),
    };
  }

  async *watchSessions(
    params: { agent?: string; cwd?: string; summary_only?: boolean },
    ctx: CallOptions,
  ): AsyncIterable<SessionsWatchEvent> {
    await this.refreshSessions().catch(() => undefined);
    yield* this.engine.watchSessions(
      {
        ...(params.agent ? { agent: params.agent } : {}),
        ...(params.cwd ? { cwd: canonicalCwd(params.cwd) } : {}),
        ...(params.summary_only !== undefined ? { summaryOnly: params.summary_only } : {}),
      },
      ctx.signal,
    );
  }

  async getSession(params: { session_id: ID }, _ctx: CallOptions): Promise<{ session: Session }> {
    let id = this.chainIds.get(params.session_id) ?? params.session_id;
    if (!this.engine.hasSession(id)) {
      await this.refreshSessions(true).catch(() => undefined);
      id = this.chainIds.get(params.session_id) ?? params.session_id;
    }
    return { session: this.engine.getSession(id) };
  }

  async createSession(params: CreateSessionRequest, ctx: CallOptions): Promise<CreateSessionResponse> {
    const catalog = await this.loadCatalog();
    const id = randomUUID();
    const cwd = params.cwd ? canonicalCwd(params.cwd) : this.defaultCwd;
    const st = this.newState(id, cwd, false);
    const { selections, extra } = await this.initialSelections(catalog.models, cwd, params.selections);
    st.extraModel = extra;
    const pick = (sid: string): string | undefined => {
      const value = selections.find((s) => s.id === sid)?.value;
      return typeof value === "string" ? value : undefined;
    };
    st.model = pick("model");
    st.effort = pick("effort");
    const mode = pick("mode");
    if (isMode(mode)) st.mode = mode;
    st.hydration = Promise.resolve();
    const now = new Date().toISOString();
    this.engine.registerSession({
      id,
      agent: this.agentRef(),
      native_session_id: id,
      title: params.title ?? DEFAULT_TITLE,
      cwd: st.cwd,
      status: "idle",
      created_at: now,
      updated_at: now,
      capabilities: buildClaudeCapabilities({ running: false, checkpointing: true }),
      selections: this.selectionsFor(st),
      commands: catalog.commands,
      actions: this.sessionActions(st),
    });
    if (!params.initial_send) return { session: this.engine.getSession(id) };
    const send_result = await this.send({ session_id: id, ...params.initial_send }, ctx);
    return { session: this.engine.getSession(id), send_result };
  }

  async renameSession(params: { session_id: ID; title: string }, _ctx: CallOptions): Promise<{ session: Session }> {
    const st = this.state(params.session_id);
    const title = params.title.trim();
    if (!title) throw new AapError("invalid_argument", "Title must not be empty");
    if (st.exists) {
      // Every transcript of a folded compaction chain carries the title, and the fold matches on it.
      for (const nativeId of st.chain) await this.sdk.renameSession(nativeId, title, { dir: st.cwd }).catch(() => undefined);
    }
    return { session: this.engine.updateSession(st.id, (cur) => ({ ...cur, title })) };
  }

  async deleteSession(params: { session_id: ID }, _ctx: CallOptions): Promise<{ ok: true }> {
    const st = this.state(params.session_id);
    if (st.turn) throw new AapError("busy", "A turn is running; interrupt it before deleting the conversation");
    this.closeLive(st);
    if (st.exists) {
      for (const nativeId of st.chain) {
        await this.sdk.deleteSession(nativeId, { dir: st.cwd }).catch((err: unknown) => {
          if (nativeId === (st.nativeId ?? st.id)) throw err;
        });
        this.continuationCache.delete(nativeId);
        this.identityCache.delete(nativeId);
      }
    }
    for (const [identity, root] of this.familyRoot) if (root === st.id) this.familyRoot.delete(identity);
    this.states.delete(st.id);
    this.engine.deleteSession(st.id);
    return { ok: true };
  }

  async forkSession(
    params: { session_id: ID; upto_turn_id?: ID; title?: string },
    _ctx: CallOptions,
  ): Promise<{ session: Session }> {
    const st = this.state(params.session_id);
    if (st.turn) throw new AapError("busy", "A turn is running; wait for it to finish before forking");
    if (!st.exists) throw new AapError("invalid_argument", "Nothing to fork: the conversation has no messages yet");
    await this.ensureHydrated(st);
    let upTo: string | undefined;
    if (params.upto_turn_id) {
      if (!this.engine.getTurn(st.id, params.upto_turn_id)) {
        throw new AapError("not_found", `Turn not found: ${params.upto_turn_id}`);
      }
      upTo = st.lastUuid.get(params.upto_turn_id);
      if (!upTo) throw new AapError("invalid_argument", "This turn cannot be used as a fork point");
    }
    const source = this.engine.getSession(st.id);
    const title = params.title ?? `${source.title} (fork)`;
    const forked = await this.sdk.forkSession(st.nativeId ?? st.id, {
      dir: st.cwd,
      title,
      ...(upTo ? { upToMessageId: upTo } : {}),
    });
    // A fork is a conversation the user asked for: tag it so refreshSessions keeps it apart from its source.
    await this.sdk.tagSession(forked.sessionId, AA_FORK_TAG, { dir: st.cwd }).catch(() => undefined);
    const next = this.newState(forked.sessionId, st.cwd, true);
    next.model = st.model;
    next.extraModel = st.extraModel;
    next.effort = st.effort;
    next.mode = st.mode;
    const now = new Date().toISOString();
    next.seenModified = Date.now();
    this.engine.registerSession({
      ...source,
      id: forked.sessionId,
      native_session_id: forked.sessionId,
      title,
      status: "idle",
      created_at: now,
      updated_at: now,
      capabilities: buildClaudeCapabilities({ running: false, checkpointing: true }),
      selections: this.selectionsFor(next),
      usage: undefined,
      forked_from: { session_id: st.id, ...(params.upto_turn_id ? { turn_id: params.upto_turn_id } : {}) },
    });
    return { session: this.engine.getSession(forked.sessionId) };
  }

  async rewindSession(
    params: { session_id: ID; after_turn_id: ID | null; mode?: "conversation" | "files" | "both" },
    _ctx: CallOptions,
  ): Promise<{ epoch: string }> {
    const st = this.state(params.session_id);
    if (st.turn) throw new AapError("busy", "A turn is running; interrupt it before rewinding");
    await this.ensureHydrated(st);
    const mode = params.mode ?? "both";
    const turns = this.engine.getTurns(st.id);
    const keepIdx = params.after_turn_id === null ? -1 : turns.findIndex((t) => t.id === params.after_turn_id);
    if (params.after_turn_id !== null && keepIdx === -1) {
      throw new AapError("not_found", `Turn not found: ${params.after_turn_id}`);
    }
    const dropped = turns.slice(keepIdx + 1);
    if (dropped.length === 0) return { epoch: this.engine.getEpoch(st.id) };

    if (mode !== "files" && keepIdx === -1) {
      throw new AapError(
        "unsupported_capability",
        "Claude cannot rewind to before the first message; start a new conversation instead",
      );
    }
    const resumeAt = keepIdx >= 0 ? st.lastUuid.get(turns[keepIdx]!.id) : undefined;
    if (mode !== "files" && !resumeAt) throw new AapError("invalid_argument", "This turn cannot be used as a rewind point");

    if (mode !== "conversation") {
      // Files go back to how they were when the first dropped turn's prompt arrived.
      const anchor = dropped.map((t) => (isRec(t.ext) ? t.ext["claude/user_uuid"] : undefined)).find((u) => typeof u === "string");
      let failure: string | undefined;
      if (typeof anchor !== "string") failure = "No file checkpoint exists for this point";
      else {
        const live = await this.ensureLive(st);
        const res = await live.q.rewindFiles(anchor);
        if (!res.canRewind) failure = res.error ?? "Files cannot be restored to this point";
      }
      if (failure && mode === "files") throw new AapError("invalid_argument", failure);
    }
    if (mode === "files") return { epoch: this.engine.getEpoch(st.id) };

    // The truncation takes effect when the next process resumes at that message, so drop the running one.
    this.closeLive(st);
    st.resumeAt = resumeAt;
    for (const slot of this.engine.getSnapshot(st.id, 0).slots) {
      if (slot.parent_turn_id && dropped.some((t) => t.id === slot.parent_turn_id)) this.engine.deleteSlot(st.id, slot.id);
    }
    const epoch = this.engine.resetTimelineEpoch(st.id, turns.slice(0, keepIdx + 1));
    return { epoch };
  }

  async runSessionAction(
    params: { session_id: ID; action_id: string; input?: string },
    _ctx: CallOptions,
  ): Promise<RunSessionActionResponse> {
    const st = this.state(params.session_id);
    if (params.action_id === "unarchive") {
      await this.sdk.unarchiveSession(st.id, { dir: st.cwd });
      await this.refreshSessions(true).catch(() => undefined);
      const restored = this.states.get(st.id);
      if (!restored) throw new AapError("not_found", `Session not found: ${st.id}`);
      return { session: this.engine.getSession(st.id) };
    }
    if (params.action_id === "archive") {
      const cur = this.engine.getSession(st.id);
      if (st.turn || cur.status === "running" || cur.status === "waiting_interaction") {
        throw new AapError("busy", "Wait for the running turn to finish before archiving");
      }
      await this.sdk.archiveSession(st.id, { dir: st.cwd });
      this.closeLive(st);
      st.exists = false;
      this.engine.deleteSession(st.id);
      return { deleted: true, notice: "Conversation archived" };
    }
    if (params.action_id !== "reload") {
      throw new AapError("unsupported_capability", `Unknown session action: ${params.action_id}`);
    }
    const assertIdle = (target: SessionState) => {
      const cur = this.engine.getSession(target.id);
      if (target.turn || cur.status === "running" || cur.status === "waiting_interaction") {
        throw new AapError("busy", "Wait for the running turn to finish before reloading");
      }
    };
    assertIdle(st);
    // Drop only this session's live Claude process (if any) and cached hydration, leaving sibling sessions untouched.
    this.closeLive(st);
    st.hydration = null;
    await this.refreshSessions(true).catch(() => undefined);
    const refreshed = this.states.get(st.id) ?? st;
    assertIdle(refreshed);
    refreshed.hydration = null;
    if (refreshed.exists) {
      await this.ensureHydrated(refreshed);
    } else {
      for (const slot of this.engine.getSnapshot(refreshed.id, 0).slots) {
        this.engine.deleteSlot(refreshed.id, slot.id);
      }
      this.engine.resetTimelineEpoch(refreshed.id, []);
    }
    return { session: this.engine.getSession(refreshed.id) };
  }

  // ── AapHandler: snapshot & watch ──────────────────────────────────────────────────────────────

  async getSnapshot(
    params: { session_id: ID; max_turns?: number; include_commands?: boolean; slot_kinds?: SlotKind[] },
    _ctx: CallOptions,
  ): Promise<Snapshot> {
    const st = this.state(params.session_id);
    await this.ensureHydrated(st);
    return this.engine.getSnapshot(st.id, params.max_turns ?? 50, {
      ...(params.include_commands !== undefined ? { includeCommands: params.include_commands } : {}),
      ...(params.slot_kinds !== undefined ? { slotKinds: params.slot_kinds } : {}),
    });
  }

  async getTimeline(
    params: { session_id: ID; slot_id?: ID; epoch?: string; before_turn_seq?: number; max_turns: number },
    _ctx: CallOptions,
  ): Promise<TimelineSlice> {
    const st = this.state(params.session_id);
    await this.ensureHydrated(st);
    return this.engine.getTimeline({
      session_id: st.id,
      ...(params.slot_id !== undefined ? { slot_id: params.slot_id } : {}),
      ...(params.epoch !== undefined ? { epoch: params.epoch } : {}),
      ...(params.before_turn_seq !== undefined ? { before_turn_seq: params.before_turn_seq } : {}),
      max_turns: params.max_turns,
    });
  }

  async *watchSession(
    params: { session_id: ID; max_turns?: number; include_commands?: boolean; slot_kinds?: SlotKind[] },
    ctx: CallOptions,
  ): AsyncIterable<WatchEvent> {
    const st = this.state(params.session_id);
    await this.ensureHydrated(st);
    yield* this.engine.watchSession(st.id, params.max_turns ?? 50, ctx.signal, {
      ...(params.include_commands !== undefined ? { includeCommands: params.include_commands } : {}),
      ...(params.slot_kinds !== undefined ? { slotKinds: params.slot_kinds } : {}),
    });
  }

  async getCommands(params: { session_id: ID }, _ctx: CallOptions): Promise<{ commands: Command[] }> {
    const st = this.state(params.session_id);
    await this.ensureHydrated(st);
    return { commands: this.engine.getCommands(st.id) };
  }

  async getSlots(params: { session_id: ID; kinds?: SlotKind[] }, _ctx: CallOptions): Promise<{ slots: SlotSummary[] }> {
    const st = this.state(params.session_id);
    await this.ensureHydrated(st);
    return { slots: this.engine.getSlots(st.id, params.kinds) };
  }

  async *watchSlots(
    params: { session_id: ID; kinds?: SlotKind[] },
    ctx: CallOptions,
  ): AsyncIterable<SlotsWatchEvent> {
    const st = this.state(params.session_id);
    await this.ensureHydrated(st);
    yield* this.engine.watchSlots(st.id, params.kinds, ctx.signal);
  }

  async getSlot(params: { session_id: ID; slot_id: ID; max_turns?: number }, _ctx: CallOptions): Promise<SlotSnapshot> {
    const st = this.state(params.session_id);
    await this.ensureHydrated(st);
    return this.engine.getSlotSnapshot(st.id, params.slot_id, params.max_turns ?? 50);
  }

  async *watchSlot(
    params: { session_id: ID; slot_id: ID; max_turns?: number },
    ctx: CallOptions,
  ): AsyncIterable<SlotWatchEvent> {
    const st = this.state(params.session_id);
    await this.ensureHydrated(st);
    yield* this.engine.watchSlot(st.id, params.slot_id, params.max_turns ?? 50, ctx.signal);
  }

  // ── Live process ──────────────────────────────────────────────────────────────────────────────

  protected async assertWorkingDirectory(cwd: string): Promise<void> {
    let info;
    try {
      info = await stat(cwd);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        throw new AapError("invalid_argument", `Working directory does not exist: ${cwd}`, {
          retryable: false,
          details: { reason: "cwd_not_found", cwd },
        });
      }
      throw AapError.fromUnknown(err);
    }
    if (!info.isDirectory()) {
      throw new AapError("invalid_argument", `Working directory is not a directory: ${cwd}`, {
        retryable: false,
        details: { reason: "cwd_not_found", cwd },
      });
    }
  }

  protected ensureLive(st: SessionState): Promise<LiveQuery> {
    if (st.live) return Promise.resolve(st.live);
    if (st.starting) return st.starting;
    st.starting = (async () => {
      await this.assertWorkingDirectory(st.cwd);
      const input = new InputQueue<SDKUserMessage>();
      const abort = new AbortController();
      const q = this.sdk.query({
        prompt: input,
        options: {
          ...this.baseQueryOptions(st.cwd),
          abortController: abort,
          ...(st.exists ? { resume: st.nativeId ?? st.id } : { sessionId: st.id }),
          ...(st.exists && st.resumeAt ? { resumeSessionAt: st.resumeAt } : {}),
          ...(st.model && st.model !== "default" ? { model: st.model } : {}),
          ...(st.effort ? { effort: st.effort } : {}),
          permissionMode: st.mode,
          allowDangerouslySkipPermissions: true,
          enableFileCheckpointing: true,
          includePartialMessages: true,
          forwardSubagentText: true,
          agentProgressSummaries: true,
          canUseTool: (toolName: string, toolInput: Record<string, unknown>, opts: Parameters<sdk.CanUseTool>[2]) =>
            this.onCanUseTool(st, toolName, toolInput, opts),
          onElicitation: (request: ElicitationRequest, opts: Parameters<sdk.OnElicitation>[1]) =>
            this.onElicitation(st, request, opts),
        } as sdk.Options,
      });
      const live: LiveQuery = { q, input, abort };
      st.live = live;
      st.resumeAt = undefined;
      void this.pump(st, live);
      return live;
    })().finally(() => {
      st.starting = null;
    });
    return st.starting;
  }

  protected async pump(st: SessionState, live: LiveQuery): Promise<void> {
    let failure: unknown;
    try {
      for await (const message of live.q) {
        try {
          this.onMessage(st, message);
        } catch (err) {
          this.options.onStderr?.(`claude adapter: failed to map ${message.type} message: ${String(err)}`);
        }
      }
    } catch (err) {
      failure = err;
      this.options.onStderr?.(`claude adapter: query failed for ${st.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
    // A process that was closed on purpose (rewind, delete, idle) must not fail a turn that a newer process now owns.
    const current = st.live === live;
    if (current) st.live = null;
    if (st.turn && (current || this.closed)) {
      const message = failure instanceof Error ? failure.message : failure ? String(failure) : "Claude exited before the turn finished";
      this.finishTurn(st, st.turn.interrupted || this.closed ? "interrupted" : "error", {
        code: "process_exited",
        message,
        retryable: true,
      });
    }
  }

  protected closeLive(st: SessionState): void {
    this.flush(st);
    this.cancelEndTurnTimer(st);
    st.earlyFinishedTurns.clear();
    st.earlyFinishedUuids.clear();
    st.messageStopReason.clear();
    st.messageUserUuids.clear();
    if (st.idleTimer) clearTimeout(st.idleTimer);
    st.idleTimer = null;
    const live = st.live;
    if (!live) return;
    st.live = null;
    live.input.close();
    try {
      live.q.close();
    } catch {
      live.abort.abort();
    }
  }

  protected armIdleClose(st: SessionState): void {
    if (st.idleTimer) clearTimeout(st.idleTimer);
    st.idleTimer = setTimeout(() => {
      if (!st.turn && this.engine.getQueued(st.id).length === 0) this.closeLive(st);
    }, this.options.idleCloseMs ?? 10 * 60_000);
    st.idleTimer.unref?.();
  }

  // ── AapHandler: send, queue, interrupt ────────────────────────────────────────────────────────

  async send(
    params: {
      session_id: ID;
      slot_id?: ID;
      client_msg_id: string;
      parts: ContentPart[];
      command?: CommandInvocation;
      delivery?: "auto" | "steer" | "queue";
    },
    _ctx: CallOptions,
  ): Promise<SendResult> {
    const st = this.state(params.session_id);
    if (params.slot_id) throw new AapError("unsupported_capability", "Claude subagents do not accept input");
    await this.ensureHydrated(st);
    return this.engine.deduplicateSend(st.id, params.client_msg_id, async () => {
      const delivery = params.delivery ?? "auto";
      if (delivery === "queue") return this.enqueue(st, params);
      if (st.turn) return this.steer(st, params);
      if (delivery === "steer") throw new AapError("invalid_argument", "Cannot steer: no active turn");
      return this.startTurn(st, params);
    });
  }

  protected enqueue(
    st: SessionState,
    input: { client_msg_id: string; parts: ContentPart[]; command?: CommandInvocation },
  ): SendResult {
    const id = `q_${randomUUID()}`;
    this.engine.setQueued(st.id, [
      ...this.engine.getQueued(st.id),
      {
        id,
        client_msg_id: input.client_msg_id,
        parts: input.parts,
        ...(input.command ? { command: input.command } : {}),
        created_at: new Date().toISOString(),
      },
    ]);
    if (!st.turn) void this.drainQueue(st);
    return { outcome: "queued", queue_id: id };
  }

  protected async userMessage(
    st: SessionState,
    uuid: string,
    input: { parts: ContentPart[]; command?: CommandInvocation },
    priority?: "now",
  ): Promise<SDKUserMessage> {
    const content = await partsToClaudeContent(input.parts, input.command);
    return {
      type: "user",
      uuid,
      session_id: st.id,
      parent_tool_use_id: null,
      message: { role: "user", content },
      ...(priority ? { priority } : {}),
    } as SDKUserMessage;
  }

  protected async startTurn(
    st: SessionState,
    input: { client_msg_id: string; parts: ContentPart[]; command?: CommandInvocation },
  ): Promise<SendResult> {
    const uuid = randomUUID();
    const message = await this.userMessage(st, uuid, input);
    const live = await this.ensureLive(st);
    const seq = this.engine.allocateTurnSeq(st.id);
    const now = new Date().toISOString();
    this.cancelEndTurnTimer(st);
    st.turn = { id: uuid, interrupted: false };
    st.outstanding.add(uuid);
    st.sent.add(uuid);
    st.lastUuid.set(uuid, uuid);
    if (st.idleTimer) clearTimeout(st.idleTimer);
    this.engine.upsertTurn(st.id, {
      id: uuid,
      seq,
      status: "running",
      started_at: now,
      checkpoint: { files_restorable: true },
      items: [],
      ext: { "claude/user_uuid": uuid },
    });
    const itemId = `u_${uuid}`;
    this.engine.upsertItem(st.id, uuid, {
      id: itemId,
      seq: this.engine.allocateItemSeq(st.id, uuid),
      type: "user",
      client_msg_id: input.client_msg_id,
      ...(input.command ? { command: input.command } : {}),
      parts: input.parts,
    });
    const session = this.engine.getSession(st.id);
    const text = input.parts.map((p) => (p.type === "text" ? p.text : "")).join(" ");
    const title = session.title === DEFAULT_TITLE && (text.trim() || input.command) ? clipSessionTitle(text.trim() || `/${input.command!.name}`) : undefined;
    this.syncHeader(st, title ? { title } : {});
    live.input.push(message);
    return { outcome: "started", turn_id: uuid, item_id: itemId };
  }

  /** A message sent while Claude works: delivered at once with `priority: "now"`, shown inside the running turn. */
  protected async steer(
    st: SessionState,
    input: { client_msg_id: string; parts: ContentPart[]; command?: CommandInvocation },
  ): Promise<SendResult> {
    const turn = st.turn;
    const live = st.live;
    if (!turn || !live) throw new AapError("invalid_argument", "Cannot steer: no active turn");
    const uuid = randomUUID();
    const message = await this.userMessage(st, uuid, input, "now");
    if (st.turn !== turn) throw new AapError("invalid_argument", "Cannot steer: the turn has just finished");
    this.cancelEndTurnTimer(st);
    this.flush(st);
    const itemId = `u_${uuid}`;
    this.engine.upsertItem(st.id, turn.id, {
      id: itemId,
      seq: this.engine.allocateItemSeq(st.id, turn.id),
      type: "user",
      client_msg_id: input.client_msg_id,
      ...(input.command ? { command: input.command } : {}),
      parts: input.parts,
    });
    st.outstanding.add(uuid);
    st.sent.add(uuid);
    live.input.push(message);
    return { outcome: "steered", turn_id: turn.id, item_id: itemId };
  }

  protected async drainQueue(st: SessionState): Promise<void> {
    if (st.turn) return;
    const queued = this.engine.getQueued(st.id);
    const next = queued[0];
    if (!next) return;
    this.engine.setQueued(st.id, queued.slice(1));
    try {
      await this.startTurn(st, {
        client_msg_id: next.client_msg_id ?? next.id,
        parts: next.parts,
        ...(next.command ? { command: next.command } : {}),
      });
    } catch (err) {
      // Put the message back and say so, instead of dropping it silently.
      this.engine.setQueued(st.id, [next, ...this.engine.getQueued(st.id)]);
      this.notice(st, "queue_error", "Queued message not delivered", AapError.fromUnknown(err).message);
    }
  }

  async cancelQueued(params: { session_id: ID; queue_id: ID }, _ctx: CallOptions): Promise<{ ok: true }> {
    const st = this.state(params.session_id);
    const queued = this.engine.getQueued(st.id);
    const next = queued.filter((q) => q.id !== params.queue_id);
    if (next.length === queued.length) throw new AapError("not_found", `Queued message not found: ${params.queue_id}`);
    this.engine.setQueued(st.id, next);
    return { ok: true };
  }

  async promoteQueued(
    params: { session_id: ID; queue_id: ID; mode: "steer" | "interrupt_and_send" },
    _ctx: CallOptions,
  ): Promise<SendResult> {
    const st = this.state(params.session_id);
    const queued = this.engine.getQueued(st.id);
    const message = queued.find((q) => q.id === params.queue_id);
    if (!message) throw new AapError("not_found", `Queued message not found: ${params.queue_id}`);
    this.engine.setQueued(
      st.id,
      queued.filter((q) => q.id !== params.queue_id),
    );
    const input = {
      client_msg_id: message.client_msg_id ?? message.id,
      parts: message.parts,
      ...(message.command ? { command: message.command } : {}),
    };
    if (st.turn && params.mode === "steer") return this.steer(st, input);
    if (st.turn) await this.interruptAndWait(st);
    return this.startTurn(st, input);
  }

  async interrupt(params: { session_id: ID; slot_id?: ID }, _ctx: CallOptions): Promise<{ ok: true }> {
    const st = this.state(params.session_id);
    if (params.slot_id) {
      const taskId = [...st.taskSlots.entries()].find(([, slot]) => slot === params.slot_id)?.[0];
      if (!taskId || !st.live) throw new AapError("not_found", `No running task for slot ${params.slot_id}`);
      await st.live.q.stopTask(taskId);
      return { ok: true };
    }
    await this.interruptAndWait(st);
    return { ok: true };
  }

  protected async interruptAndWait(st: SessionState): Promise<void> {
    const turn = st.turn;
    if (!turn) return;
    turn.interrupted = true;
    st.outstanding.clear();
    this.denyPending(st, "Interrupted by the user");
    try {
      await st.live?.q.interrupt();
    } catch {
      // The process is already gone; the pump finishes the turn.
    }
    if (st.turn !== turn) return;
    // Claude confirms with a `result`; do not leave the turn running if that never comes.
    await new Promise<void>((resolve) => {
      const started = Date.now();
      const tick = (): void => {
        if (st.turn !== turn) return resolve();
        if (Date.now() - started > 5000) {
          this.finishTurn(st, "interrupted");
          return resolve();
        }
        // A local timer: finishTurn clears st.interruptTimer, which would strand this promise.
        setTimeout(tick, 50);
      };
      tick();
    });
  }

  // ── AapHandler: selections, commands ──────────────────────────────────────────────────────────

  async setSelections(
    params: { session_id: ID; values: Record<string, SelectionValue> },
    _ctx: CallOptions,
  ): Promise<{ selections: Selection[] }> {
    const st = this.state(params.session_id);
    await this.loadCatalog();
    const { values } = params;
    for (const [id, value] of Object.entries(values)) {
      if (!["model", "mode", "effort", "thought_level"].includes(id) || typeof value !== "string") {
        throw new AapError("invalid_argument", `Invalid selection: ${id}`);
      }
    }
    if (values.effort !== undefined && values.thought_level !== undefined && values.effort !== values.thought_level) {
      throw new AapError("invalid_argument", "Conflicting effort levels");
    }
    const model = typeof values.model === "string" ? values.model : st.model;
    const mode = values.mode ?? st.mode;
    if (!isMode(mode)) throw new AapError("invalid_argument", `Unknown permission mode: ${mode}`);
    const next = this.selectionsFor({ ...st, model });
    if (values.model !== undefined && next.find(s => s.id === "model")?.value !== model) {
      throw new AapError("invalid_argument", `Unknown model: ${model}`);
    }
    const levels = next.find(s => s.id === "effort")?.options ?? [];
    const requested = values.effort ?? values.thought_level;
    const effort = levels.find(o => o.value === (requested ?? st.effort))?.value;
    if (requested !== undefined && !effort) throw new AapError("invalid_argument", `Unknown effort level: ${requested}`);

    const q = st.live?.q;
    if (q) {
      const undo: Array<() => Promise<void>> = [];
      const setModel = (value?: string) => q.setModel(value === "default" ? undefined : value);
      const setEffort = (value?: string) => q.applyFlagSettings({ effortLevel: (value ?? null) as sdk.EffortLevel | null });
      try {
        if (model !== st.model) {
          await setModel(model);
          undo.push(() => setModel(st.model));
        }
        if (effort !== st.effort) {
          await setEffort(effort);
          undo.push(() => setEffort(st.effort));
        }
        if (mode !== st.mode) await q.setPermissionMode(mode);
      } catch (error) {
        for (const rollback of undo.reverse()) await rollback().catch(() => undefined);
        throw error;
      }
    }
    Object.assign(st, { model, effort, mode });
    return { selections: this.syncHeader(st).selections };
  }

  async runCommand(
    params: { session_id: ID; command_id: string; args?: string },
    _ctx: CallOptions,
  ): Promise<{ notice?: string }> {
    const st = this.state(params.session_id);
    if (st.turn) throw new AapError("busy", "A turn is running; wait for it to finish before running a command");
    const commands = this.engine.getSession(st.id).commands;
    const command = commands.find((c) => c.id === params.command_id || c.name === params.command_id);
    if (!command) throw new AapError("invalid_argument", `Unknown command: ${params.command_id}`);
    await this.ensureHydrated(st);
    await this.startTurn(st, {
      client_msg_id: `cmd_${randomUUID()}`,
      parts: [],
      command: { id: command.id, name: command.name, ...(params.args?.trim() ? { args: params.args.trim() } : {}) },
    });
    return {};
  }

  // ── Permissions, questions, plan approval ─────────────────────────────────────────────────────

  protected onCanUseTool(
    st: SessionState,
    toolName: string,
    input: Record<string, unknown>,
    opts: Parameters<sdk.CanUseTool>[2],
  ): Promise<PermissionResult> {
    return new Promise<PermissionResult>((resolve) => {
      const id = `int_${randomUUID()}`;
      const slotId = st.toolSlots.get(opts.toolUseID) ?? this.slotOfTool(st, opts.toolUseID);
      const base = {
        id,
        blocking: true,
        ...(slotId ? { slot_id: slotId } : {}),
        ...(st.turn && !slotId ? { turn_id: st.turn.id } : {}),
        item_id: opts.toolUseID,
        created_at: new Date().toISOString(),
        ext: { "claude/tool": toolName, "claude/input": input },
      };
      let interaction: Interaction;
      let kind: PendingInteraction["kind"] = "permission";
      const suggestions = opts.suppressAlwaysAllowRule ? [] : (opts.suggestions ?? []);

      if (toolName === "AskUserQuestion" && Array.isArray(input.questions)) {
        kind = "question";
        const fields: FormField[] = input.questions.flatMap((q, idx) => {
          if (!isRec(q) || typeof q.question !== "string") return [];
          const options = (Array.isArray(q.options) ? q.options : []).flatMap((o) =>
            isRec(o) && typeof o.label === "string"
              ? [{ value: o.label, label: o.label, ...(typeof o.description === "string" ? { description: o.description } : {}) }]
              : [],
          );
          return [
            {
              id: `q${idx}`,
              label: q.question,
              ...(typeof q.header === "string" ? { description: q.header } : {}),
              required: true,
              input: { type: q.multiSelect === true ? "multi_select" : "single_select", options, allow_custom: true },
            } as FormField,
          ];
        });
        interaction = {
          ...base,
          role: "question",
          title: fields.length === 1 ? fields[0]!.label : "Claude has questions",
          actions: [
            { id: "submit", kind: "form", label: "Answer", fields, submit_label: "Submit" },
            { id: "decline", kind: "button", label: "Skip" },
          ],
        };
      } else if (toolName === "ExitPlanMode") {
        kind = "plan";
        const plan = typeof input.plan === "string" ? input.plan : "";
        if (plan) {
          this.engine.upsertDocumentSlot(
            st.id,
            {
              id: PLAN_SLOT,
              kind: "document",
              role: "plan",
              title: "Plan",
              status: "waiting_interaction",
              ...(st.turn ? { parent_turn_id: st.turn.id } : {}),
              parent_item_id: opts.toolUseID,
              updated_at: new Date().toISOString(),
            },
            "text/markdown",
            plan,
          );
        }
        interaction = {
          ...base,
          role: "plan_approval",
          title: "Claude's plan is ready",
          ...(plan ? { summary: plan, slot_id: PLAN_SLOT } : {}),
          actions: [
            { id: "approve_accept_edits", kind: "button", label: "Approve, auto-accept edits", tone: "accent" },
            { id: "approve", kind: "button", label: "Approve, ask before edits" },
            { id: "revise", kind: "text_input", label: "Keep planning", placeholder: "What should change?", submit_label: "Send" },
          ],
        };
      } else {
        const actions: InteractionAction[] = [{ id: "allow", kind: "button", label: "Allow", tone: "accent" }];
        if (suggestions.length > 0) actions.push({ id: "allow_always", kind: "button", label: this.alwaysLabel(suggestions) });
        actions.push({ id: "deny", kind: "button", label: "Deny", tone: "danger" });
        actions.push({
          id: "deny_feedback",
          kind: "text_input",
          label: "Deny with feedback",
          placeholder: "Tell Claude what to do instead",
          submit_label: "Send",
        });
        const detail = [opts.description, opts.decisionReason, opts.blockedPath ? `Path: ${opts.blockedPath}` : undefined]
          .filter((s): s is string => Boolean(s))
          .join("\n");
        interaction = {
          ...base,
          role: "permission",
          title: opts.title ?? `Claude wants to use ${opts.displayName ?? toolName}`,
          ...(detail ? { summary: detail } : {}),
          actions,
        };
      }

      const settle = (result: PermissionResult): void => {
        if (!this.pending.delete(id)) return;
        opts.signal.removeEventListener("abort", onAbort);
        resolve(result);
      };
      const onAbort = (): void => {
        if (!this.pending.has(id)) return;
        try {
          this.engine.closeInteraction(st.id, id);
        } catch {
          // Already closed.
        }
        if (kind === "plan") this.setPlanStatus(st, "ready");
        settle({ behavior: "deny", message: "Request cancelled", toolUseID: opts.toolUseID });
      };
      this.flush(st);
      this.cancelEndTurnTimer(st);
      this.pending.set(id, { sessionId: st.id, kind, input, suggestions, resolve: settle });
      if (opts.signal.aborted) return onAbort();
      opts.signal.addEventListener("abort", onAbort, { once: true });
      this.engine.putInteraction(st.id, interaction);
    });
  }

  protected alwaysLabel(suggestions: PermissionUpdate[]): string {
    const first = suggestions[0];
    if (first?.type === "addRules" && first.rules[0]) {
      const rule = first.rules[0];
      return clip(`Always allow ${rule.toolName}${rule.ruleContent ? `(${rule.ruleContent})` : ""}`, 60);
    }
    if (first?.type === "setMode") return `Allow and switch to ${CLAUDE_MODES.find((m) => m.value === first.mode)?.label ?? first.mode}`;
    if (first?.type === "addDirectories") return clip(`Always allow in ${first.directories.join(", ")}`, 60);
    return "Always allow";
  }

  protected setPlanStatus(st: SessionState, status: SlotSummary["status"]): void {
    try {
      const snap = this.engine.getSlotSnapshot(st.id, PLAN_SLOT);
      if (snap.kind !== "document") return;
      this.engine.upsertDocumentSlot(
        st.id,
        { ...snap.slot, status, updated_at: new Date().toISOString() },
        snap.mime_type,
        snap.content,
      );
    } catch {
      // No plan slot.
    }
  }

  protected onElicitation(
    st: SessionState,
    request: ElicitationRequest,
    opts: Parameters<sdk.OnElicitation>[1],
  ): Promise<ElicitationResult> {
    if (opts.signal.aborted) return Promise.resolve({ action: "cancel" });
    return new Promise<ElicitationResult>((resolve) => {
      const id = request.elicitationId ?? `elic_${randomUUID()}`;
      const base = {
        id,
        blocking: true,
        ...(st.turn ? { turn_id: st.turn.id } : {}),
        created_at: new Date().toISOString(),
        ext: {
          "claude/elicitation": true,
          "claude/mcp_server": request.serverName,
          ...(request.elicitationId ? { "claude/elicitation_id": request.elicitationId } : {}),
        },
      };
      const title = request.title ?? (request.message || `${request.serverName} asks for input`);
      const requestedSchema = isRec(request.requestedSchema)
        ? (request.requestedSchema as ElicitationRequestedSchema)
        : undefined;
      let interaction: Interaction;

      if (request.mode === "url" && typeof request.url === "string" && request.url.length > 0) {
        const detail = [
          request.description,
          request.title && request.message && request.message !== request.title ? request.message : undefined,
          `MCP server: ${request.serverName}`,
        ]
          .filter((s): s is string => Boolean(s))
          .join("\n");
        interaction = {
          ...base,
          role: "external_action",
          title,
          ...(detail ? { summary: detail } : {}),
          actions: [
            { id: "accept", kind: "open_url", label: "Open & Authorize", url: request.url, confirm_label: "Done" },
            { id: "decline", kind: "button", label: "Cancel", tone: "danger" },
          ],
        };
      } else {
        const fields = mapElicitationFields(requestedSchema);
        const detail = [
          request.description,
          request.title && request.message && request.message !== request.title ? request.message : undefined,
          request.serverName ? `MCP server: ${request.serverName}` : undefined,
        ]
          .filter((s): s is string => Boolean(s))
          .join("\n");
        if (fields.length > 0) {
          interaction = {
            ...base,
            role: "question",
            title,
            ...(detail ? { summary: detail } : {}),
            actions: [
              { id: "accept", kind: "form", label: "Submit", fields, submit_label: "Submit" },
              { id: "decline", kind: "button", label: "Decline" },
            ],
          };
        } else {
          interaction = {
            ...base,
            role: "permission",
            title,
            ...(detail ? { summary: detail } : {}),
            actions: [
              { id: "accept", kind: "button", label: "Continue", tone: "accent" },
              { id: "decline", kind: "button", label: "Decline", tone: "danger" },
            ],
          };
        }
      }

      const settle = (result: ElicitationResult): void => {
        if (!this.pending.delete(id)) return;
        opts.signal.removeEventListener("abort", onAbort);
        resolve(result);
      };
      const onAbort = (): void => {
        try {
          this.engine.closeInteraction(st.id, id);
        } catch {
          // Already answered.
        }
        settle({ action: "cancel" });
      };
      this.flush(st);
      opts.signal.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        sessionId: st.id,
        kind: "elicitation",
        ...(request.elicitationId ? { elicitationId: request.elicitationId } : {}),
        ...(requestedSchema ? { requestedSchema } : {}),
        resolve: settle,
      });
      this.engine.putInteraction(st.id, interaction);
    });
  }

  protected denyPending(st: SessionState, message: string): void {
    for (const [id, pending] of [...this.pending.entries()]) {
      if (pending.sessionId !== st.id) continue;
      try {
        this.engine.closeInteraction(st.id, id);
      } catch {
        // Already closed.
      }
      if (pending.kind === "elicitation") {
        pending.resolve({ action: "cancel" });
        continue;
      }
      if (pending.kind === "plan") this.setPlanStatus(st, "ready");
      pending.resolve({ behavior: "deny", message });
    }
  }

  async interact(
    params: { session_id: ID; interaction_id: ID; action_id: string; input?: unknown },
    _ctx: CallOptions,
  ): Promise<{ resolved: boolean }> {
    const st = this.state(params.session_id);
    const pending = this.pending.get(params.interaction_id);
    if (!pending) {
      // Throws `interaction_closed` when it was answered already, `not_found` when it never existed.
      this.engine.closeInteraction(st.id, params.interaction_id);
      throw new AapError("internal", `Interaction ${params.interaction_id} has no pending request`);
    }
    if (pending.sessionId !== st.id) {
      throw new AapError("invalid_argument", `Interaction ${params.interaction_id} belongs to another session`);
    }
    const interaction = this.engine.getInteraction(st.id, params.interaction_id);
    if (interaction && !interaction.actions.some((a) => a.id === params.action_id)) {
      throw new AapError("invalid_argument", `Unknown action: ${params.action_id}`);
    }
    if (pending.kind === "elicitation") {
      let elicResult: ElicitationResult;
      if (params.action_id === "accept") {
        const content = pending.requestedSchema
          ? mapElicitationInputToContent(pending.requestedSchema, params.input)
          : undefined;
        elicResult = content ? { action: "accept", content: content as ElicitationResult["content"] } : { action: "accept" };
      } else {
        elicResult = { action: "decline" };
      }
      // First responder wins: throws `interaction_closed` if someone else answered meanwhile.
      this.engine.closeInteraction(st.id, params.interaction_id);
      pending.resolve(elicResult);
      return { resolved: true };
    }

    const text = typeof params.input === "string" ? params.input.trim() : "";
    let result: PermissionResult;
    let nextMode: PermissionMode | undefined;

    if (pending.kind === "question") {
      if (params.action_id === "decline") {
        result = { behavior: "deny", message: "The user chose not to answer these questions." };
      } else {
        const values = isRec(params.input) ? params.input : {};
        const questions = Array.isArray(pending.input.questions) ? pending.input.questions : [];
        const answers: Record<string, string> = {};
        questions.forEach((q, idx) => {
          if (!isRec(q) || typeof q.question !== "string") return;
          const value = values[`q${idx}`];
          answers[q.question] = Array.isArray(value) ? value.join(", ") : typeof value === "string" ? value : "";
        });
        result = { behavior: "allow", updatedInput: { ...pending.input, answers } };
      }
    } else if (pending.kind === "plan") {
      if (params.action_id === "revise") {
        result = { behavior: "deny", message: text || "The user wants to keep planning. Ask what to change." };
      } else {
        nextMode = params.action_id === "approve_accept_edits" ? "acceptEdits" : "default";
        result = {
          behavior: "allow",
          updatedInput: pending.input,
          updatedPermissions: [{ type: "setMode", mode: nextMode, destination: "session" }],
        };
      }
    } else if (params.action_id === "allow") {
      result = { behavior: "allow", updatedInput: pending.input };
    } else if (params.action_id === "allow_always") {
      result = { behavior: "allow", updatedInput: pending.input, updatedPermissions: pending.suggestions };
      const mode = pending.suggestions.find((s) => s.type === "setMode");
      if (mode?.type === "setMode") nextMode = mode.mode;
    } else if (params.action_id === "deny_feedback" && text) {
      result = { behavior: "deny", message: text };
    } else {
      result = { behavior: "deny", message: "The user denied this request.", interrupt: true };
    }

    // First responder wins: throws `interaction_closed` if someone else answered meanwhile.
    this.engine.closeInteraction(st.id, params.interaction_id);
    if (pending.kind === "plan") this.setPlanStatus(st, result.behavior === "allow" ? "completed" : "ready");
    if (nextMode) {
      st.mode = nextMode;
      this.syncHeader(st);
    }
    pending.resolve(result);
    return { resolved: true };
  }

  // ── Message mapping ───────────────────────────────────────────────────────────────────────────

  protected onMessage(st: SessionState, message: SDKMessage): void {
    const m = message as SDKMessage & Record<string, unknown>;
    switch (m.type) {
      case "system":
        this.onSystem(st, m);
        return;
      case "stream_event":
        this.onStreamEvent(st, m.parent_tool_use_id as string | null, m.event, m);
        return;
      case "assistant":
        this.onAssistant(st, m);
        return;
      case "user":
        this.onUser(st, m);
        return;
      case "result":
        this.onResult(st, m);
        return;
      default:
        return;
    }
  }

  protected ensureTurn(st: SessionState): ID {
    if (st.turn) return st.turn.id;
    // Claude started working on its own (a background task finished, a Stop hook continued, a queued prompt ran):
    // open a turn for it and let the next `result` close this continuation turn rather than being swallowed as stale.
    this.cancelEndTurnTimer(st);
    st.earlyFinishedTurns.clear();
    st.earlyFinishedUuids.clear();
    const id = `c_${randomUUID()}`;
    st.turn = { id, interrupted: false };
    if (st.idleTimer) clearTimeout(st.idleTimer);
    this.engine.upsertTurn(st.id, {
      id,
      seq: this.engine.allocateTurnSeq(st.id),
      status: "running",
      started_at: new Date().toISOString(),
      checkpoint: { files_restorable: false },
      items: [],
    });
    this.syncHeader(st);
    return id;
  }

  protected target(st: SessionState, parent: string | null): Target {
    if (!parent) return { key: "", turnId: this.ensureTurn(st) };
    const slotId = this.ensureSubagentSlot(st, parent);
    return { key: parent, turnId: "main", slotId };
  }

  protected slotOfTool(st: SessionState, toolUseId: string): ID | undefined {
    return st.tools.get(toolUseId)?.target.slotId;
  }

  protected upsert(st: SessionState, target: Target, item: TimelineItem): void {
    this.engine.upsertItem(st.id, target.turnId, item, target.slotId ? { slotId: target.slotId } : undefined);
  }

  protected nextSeq(st: SessionState, target: Target): number {
    return this.engine.allocateItemSeq(st.id, target.turnId, target.slotId);
  }

  protected notice(
    st: SessionState,
    kind: string,
    title: string,
    detail?: string,
    ext?: Record<string, unknown>,
  ): { id: string; seq: number; target: Target } {
    const wasIdle = !st.turn;
    const target = this.target(st, null);
    const item: TimelineItem = {
      id: `n_${randomUUID()}`,
      seq: this.nextSeq(st, target),
      type: "notice",
      kind,
      title,
      ...(detail ? { detail } : {}),
      ...(ext ? { ext } : {}),
    };
    this.upsert(st, target, item);
    if (wasIdle) this.finishTurn(st, "completed");
    return { id: item.id, seq: item.seq, target };
  }

  /**
   * Opens an in-progress compaction indicator when Claude emits `system/status` (`status: "compacting"`),
   * keeping the same notice id so `compact_boundary` and the summary update it cleanly in place.
   */
  protected openRunningCompaction(st: SessionState): void {
    this.flush(st);
    if (st.compactionNotice?.status === "running") {
      st.compactionNotice.statusCleared = false;
      return;
    }
    const target = this.target(st, null);
    const id = `cmp_${randomUUID()}`;
    const seq = this.nextSeq(st, target);
    const ext: Record<string, unknown> = { "aap/status": "running" };
    this.upsert(st, target, {
      id,
      seq,
      type: "notice",
      kind: "compaction",
      title: "Compacting context",
      ext,
    });
    st.compactionNotice = { id, seq, target, status: "running", statusCleared: false, ext };
  }

  /**
   * Transitions an open running compaction notice (or opens one if the SDK skipped `status: "compacting"`)
   * when `system/compact_boundary` arrives, capturing trigger and pre/post token counts.
   */
  protected completeCompactionBoundary(st: SessionState, m: Record<string, unknown>): void {
    this.flush(st);
    const meta = isRec(m.compact_metadata) ? m.compact_metadata : undefined;
    const trigger = meta?.trigger === "manual" || meta?.trigger === "auto" ? meta.trigger : undefined;
    const preTokens =
      typeof meta?.pre_tokens === "number" && Number.isFinite(meta.pre_tokens) && meta.pre_tokens >= 0
        ? Math.trunc(meta.pre_tokens)
        : undefined;
    const postTokens =
      typeof meta?.post_tokens === "number" && Number.isFinite(meta.post_tokens) && meta.post_tokens >= 0
        ? Math.trunc(meta.post_tokens)
        : undefined;

    const existing = st.compactionNotice?.status === "running" ? st.compactionNotice : undefined;
    const ext: Record<string, unknown> = {
      ...(existing?.ext ?? {}),
      "aap/status": "completed",
      ...(trigger ? { "aap/compaction_trigger": trigger } : {}),
      ...(preTokens !== undefined ? { "aap/tokens_before": preTokens } : {}),
      ...(postTokens !== undefined ? { "aap/tokens_after": postTokens } : {}),
      ...(preTokens !== undefined && postTokens !== undefined
        ? { "aa/compaction": { tokens_before: preTokens, tokens_after: postTokens } }
        : {}),
    };

    if (existing) {
      this.upsert(st, existing.target, {
        id: existing.id,
        seq: existing.seq,
        type: "notice",
        kind: "compaction",
        title: "Context compacted",
        ext,
      });
      st.compactionNotice = { ...existing, status: "completed", statusCleared: false, ext };
      return;
    }

    const created = this.notice(st, "compaction", "Context compacted", undefined, ext);
    st.compactionNotice = { ...created, status: "completed", ext };
  }

  protected settleRunningCompaction(
    st: SessionState,
    outcome: "completed" | "failed" | "cancelled",
  ): void {
    const opened = st.compactionNotice;
    if (!opened || opened.status !== "running") return;
    const title =
      outcome === "failed"
        ? "Context compaction failed"
        : outcome === "cancelled"
          ? "Context compaction stopped"
          : "Context compacted";
    const ext: Record<string, unknown> = { ...opened.ext, "aap/status": outcome };
    this.upsert(st, opened.target, {
      id: opened.id,
      seq: opened.seq,
      type: "notice",
      kind: "compaction",
      title,
      ext,
    });
    st.compactionNotice = undefined;
  }

  /**
   * The summary of a compaction fills the notice its boundary opened, so the timeline shows one compaction with its
   * summary rather than a giant user message. Claude writes it as a prompt on the user's behalf.
   */
  protected fillCompaction(st: SessionState, summary: string): void {
    const opened = st.compactionNotice;
    st.compactionNotice = undefined;
    if (!opened) {
      this.notice(st, "compaction", "Context compacted", summary || undefined, { "aap/status": "completed" });
      return;
    }
    const ext: Record<string, unknown> = { ...opened.ext, "aap/status": "completed" };
    this.upsert(
      st,
      opened.target,
      {
        id: opened.id,
        seq: opened.seq,
        type: "notice",
        kind: "compaction",
        title: "Context compacted",
        ...(summary ? { detail: summary } : {}),
        ext,
      },
    );
  }

  // Streaming: text and thinking grow by deltas; upserts are coalesced so a long answer is not re-sent per token.

  protected scheduleFlush(st: SessionState): void {
    if (st.flushTimer) return;
    st.flushTimer = setTimeout(() => this.flush(st), 40);
    st.flushTimer.unref?.();
  }

  protected flush(st: SessionState): void {
    if (st.flushTimer) clearTimeout(st.flushTimer);
    st.flushTimer = null;
    for (const acc of st.blocks.values()) {
      if (!acc.dirty) continue;
      acc.dirty = false;
      if (acc.type === "text") {
        this.upsert(st, acc.target, { id: acc.itemId, seq: acc.seq, type: "message", parts: [{ type: "text", text: acc.text }] });
      } else if (acc.type === "thinking") {
        this.upsert(st, acc.target, { id: acc.itemId, seq: acc.seq, type: "thinking", text: acc.text });
      }
    }
  }

  protected extractMessageUuids(m: Record<string, unknown>): string[] {
    if (Array.isArray(m.user_message_uuids)) {
      return (m.user_message_uuids as unknown[]).filter((u): u is string => typeof u === "string" && u.length > 0);
    }
    if (typeof m.user_message_uuid === "string" && m.user_message_uuid.length > 0) {
      return [m.user_message_uuid];
    }
    return [];
  }

  protected cancelEndTurnTimer(st: SessionState): void {
    if (st.endTurnTimer) clearTimeout(st.endTurnTimer);
    st.endTurnTimer = null;
  }

  protected canFinishTurnEarly(st: SessionState, messageId: string): boolean {
    if (!st.turn || st.turn.interrupted) return false;
    if (st.messageStopReason.get(messageId) !== "end_turn") return false;
    for (const ref of st.tools.values()) {
      if (!ref.target.slotId && ref.target.turnId === st.turn.id && (ref.item.status === "pending" || ref.item.status === "in_progress")) {
        return false;
      }
    }
    for (const p of this.pending.values()) {
      if (p.sessionId === st.id) return false;
    }
    for (const [slotId, slot] of st.slots) {
      if (slot.status === "running" && !st.background.has(slotId)) return false;
    }
    const msgUuids = st.messageUserUuids.get(messageId);
    if (msgUuids && msgUuids.length > 0) {
      for (const u of st.outstanding) {
        if (!msgUuids.includes(u)) return false;
      }
    } else if (st.outstanding.size > 1) {
      return false;
    }
    return true;
  }

  protected scheduleEarlyEndTurn(st: SessionState, messageId: string): void {
    this.cancelEndTurnTimer(st);
    if (!this.canFinishTurnEarly(st, messageId)) return;
    const turn = st.turn;
    if (!turn) return;
    const delay = Math.max(0, this.options.earlyIdleDelayMs ?? 150);
    st.endTurnTimer = setTimeout(() => {
      st.endTurnTimer = null;
      if (this.closed || st.turn !== turn) return;
      if (!this.canFinishTurnEarly(st, messageId)) return;
      st.earlyFinishedTurns.add(turn.id);
      for (const u of st.outstanding) st.earlyFinishedUuids.add(u);
      this.finishTurn(st, "completed");
    }, delay);
    st.endTurnTimer.unref?.();
  }

  protected onStreamEvent(
    st: SessionState,
    parent: string | null,
    event: unknown,
    envelope?: Record<string, unknown>,
  ): void {
    if (!isRec(event)) return;
    const key = parent ?? "";
    if (event.type === "message_start") {
      if (!parent) this.cancelEndTurnTimer(st);
      const id = isRec(event.message) && typeof event.message.id === "string" ? event.message.id : randomUUID();
      st.currentMessage.set(key, id);
      st.streamed.add(id);
      if (!parent) {
        st.messageStopReason.delete(id);
        const uuids = envelope ? this.extractMessageUuids(envelope) : [];
        if (uuids.length > 0) st.messageUserUuids.set(id, uuids);
      }
      return;
    }
    const messageId = st.currentMessage.get(key);
    if (!messageId) return;
    if (!parent && event.type === "message_delta") {
      if (isRec(event.delta) && typeof event.delta.stop_reason === "string") {
        st.messageStopReason.set(messageId, event.delta.stop_reason);
      }
      return;
    }
    if (!parent && event.type === "message_stop") {
      this.flush(st);
      this.scheduleEarlyEndTurn(st, messageId);
      return;
    }
    if (typeof event.index !== "number") return;
    const blockKey = `${key}|${messageId}:${event.index}`;

    if (event.type === "content_block_start" && isRec(event.content_block)) {
      const block = event.content_block;
      if (block.type !== "text" && block.type !== "thinking" && block.type !== "tool_use") return;
      const target = this.target(st, parent);
      if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
        if (!parent) this.cancelEndTurnTimer(st);
        const ref = this.upsertTool(st, target, block.id, block.name, undefined, "pending");
        st.blocks.set(blockKey, { target, itemId: block.id, seq: ref.item.seq, type: "tool", text: "", json: "", name: block.name, dirty: false });
        return;
      }
      if (block.type === "tool_use") return;
      st.blocks.set(blockKey, {
        target,
        itemId: `${block.type === "text" ? "m" : "th"}_${messageId}_${event.index}`,
        seq: -1,
        type: block.type,
        text: "",
        json: "",
        dirty: false,
      });
      return;
    }

    const acc = st.blocks.get(blockKey);
    if (!acc) return;
    if (event.type === "content_block_delta" && isRec(event.delta)) {
      const delta = event.delta;
      const piece =
        delta.type === "text_delta" && typeof delta.text === "string"
          ? delta.text
          : delta.type === "thinking_delta" && typeof delta.thinking === "string"
            ? delta.thinking
            : "";
      if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") acc.json += delta.partial_json;
      if (!piece) return;
      // The item takes its place in the turn when its first text arrives, so empty blocks leave no trace.
      if (acc.seq < 0) acc.seq = this.nextSeq(st, acc.target);
      acc.text += piece;
      acc.dirty = true;
      this.scheduleFlush(st);
      return;
    }
    if (event.type === "content_block_stop") {
      if (acc.type === "tool" && acc.name) {
        let input: unknown;
        try {
          input = acc.json ? JSON.parse(acc.json) : {};
        } catch {
          input = undefined;
        }
        if (input !== undefined) this.upsertTool(st, acc.target, acc.itemId, acc.name, input, "in_progress");
      } else this.flush(st);
      st.blocks.delete(blockKey);
    }
  }

  protected upsertTool(
    st: SessionState,
    target: Target,
    id: string,
    name: string,
    input: unknown,
    status: ToolItem["status"],
  ): ToolRef {
    const existing = st.tools.get(id);
    const done = existing && (existing.item.status === "completed" || existing.item.status === "failed");
    const seq = existing?.item.seq ?? this.nextSeq(st, target);
    const effectiveInput = input ?? existing?.item.input;
    const item: ToolItem = {
      ...buildToolItem(id, seq, name, effectiveInput, done ? existing.item.status : status),
      ...(existing?.item.output !== undefined ? { output: existing.item.output } : {}),
    };
    const ref: ToolRef = { target: existing?.target ?? target, name, item };
    st.tools.set(id, ref);
    this.upsert(st, ref.target, item);
    if (input !== undefined) this.onToolInput(st, ref, input);
    return ref;
  }

  /** Tools whose input is state the side panel shows: the todo list, and the brief of a subagent about to start. */
  protected onToolInput(st: SessionState, ref: ToolRef, input: unknown): void {
    const now = new Date().toISOString();
    if (ref.name === "TodoWrite" && !ref.target.slotId) {
      const entries = todosToEntries(input);
      const open = entries.some((e) => e.status !== "completed");
      this.engine.upsertChecklistSlot(
        st.id,
        { id: TODO_SLOT, kind: "checklist", role: "plan", title: "Todos", status: open ? "running" : "completed", updated_at: now },
        entries,
      );
    }
    if (AGENT_TOOL_NAMES.has(ref.name) && isRec(input)) {
      const description = typeof input.description === "string" && input.description ? input.description : "Subagent";
      const subagentType = typeof input.subagent_type === "string" ? input.subagent_type : undefined;
      st.agentCalls.set(ref.item.id, { description, ...(subagentType ? { subagentType } : {}) });
      const slotId = st.toolSlots.get(ref.item.id);
      if (slotId) this.patchSlot(st, slotId, { title: description });
    }
  }

  protected onAssistant(st: SessionState, m: Record<string, unknown>): void {
    const parent = (m.parent_tool_use_id as string | null) ?? null;
    const body = isRec(m.message) ? m.message : {};
    const content = Array.isArray(body.content) ? body.content : [];
    const messageId = typeof body.id === "string" ? body.id : undefined;
    const uuid = typeof m.uuid === "string" ? m.uuid : randomUUID();
    const streamed = messageId ? st.streamed.has(messageId) : false;
    if (!parent && messageId) {
      const uuids = this.extractMessageUuids(m);
      if (uuids.length > 0) st.messageUserUuids.set(messageId, uuids);
      if (typeof body.stop_reason === "string") st.messageStopReason.set(messageId, body.stop_reason);
    }
    const target = this.target(st, parent);
    if (!parent && st.compactionNotice?.status === "running" && st.compactionNotice.statusCleared) {
      this.settleRunningCompaction(st, "completed");
    }
    this.flush(st);
    content.forEach((block, idx) => {
      if (!isRec(block)) return;
      if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
        if (!parent) this.cancelEndTurnTimer(st);
        this.upsertTool(st, target, block.id, block.name, block.input ?? {}, "in_progress");
      } else if (streamed) {
        return;
      } else if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
        this.upsert(st, target, {
          id: `m_${uuid}_${idx}`,
          seq: this.nextSeq(st, target),
          type: "message",
          parts: [{ type: "text", text: block.text }],
        });
      } else if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
        this.upsert(st, target, { id: `th_${uuid}_${idx}`, seq: this.nextSeq(st, target), type: "thinking", text: block.thinking });
      }
    });
    if (!parent && st.turn) st.lastUuid.set(st.turn.id, uuid);
    const localCmd = isRec(m.local_command_run) ? m.local_command_run : null;
    if (!parent && localCmd?.command === "effort" && typeof localCmd.args === "string") {
      const reply = content
        .flatMap((b) => (isRec(b) && b.type === "text" && typeof b.text === "string" ? [b.text] : []))
        .join("\n")
        .trim();
      if (!/^invalid argument\b/iu.test(reply)) {
        const wanted = localCmd.args.trim().toLowerCase();
        const allowed = this.selectionsFor(st).find((s) => s.id === "effort")?.options ?? [];
        const matched = allowed.find((o) => o.value.toLowerCase() === wanted);
        if (matched && matched.value !== st.effort) {
          st.effort = matched.value;
          this.syncHeader(st);
        }
      }
    }
  }

  protected onUser(st: SessionState, m: Record<string, unknown>): void {
    const parent = (m.parent_tool_use_id as string | null) ?? null;
    const uuid = typeof m.uuid === "string" ? m.uuid : undefined;
    const body = isRec(m.message) ? m.message : {};
    const content = body.content;
    if (!parent) {
      // A compaction summary arrives as a user message; it belongs in the compaction notice, not on the timeline.
      const summary = m.isCompactSummary === true ? (compactSummaryText(content) ?? "") : compactSummaryText(content);
      if (summary !== null) {
        this.fillCompaction(st, summary);
        return;
      }
    }
    let sawToolResult = false;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (!isRec(block) || block.type !== "tool_result" || typeof block.tool_use_id !== "string") continue;
        sawToolResult = true;
        const ref = st.tools.get(block.tool_use_id);
        if (!ref) continue;
        const output = toolResultText(block.content);
        ref.item = { ...ref.item, status: block.is_error === true ? "failed" : "completed", ...(output ? { output } : {}) };
        this.upsert(st, ref.target, ref.item);
        const slotId = st.toolSlots.get(block.tool_use_id);
        if (slotId && !st.background.has(slotId)) this.finishSlot(st, slotId, block.is_error === true ? "failed" : "completed");
      }
    }
    if (sawToolResult && !parent) this.cancelEndTurnTimer(st);
    if (parent && !sawToolResult) {
      // The brief a subagent was started with opens its transcript.
      const slotId = this.ensureSubagentSlot(st, parent);
      if (st.subPrompted.has(slotId)) return;
      const parts = userTextToParts(content);
      if (!parts) return;
      st.subPrompted.add(slotId);
      const target: Target = { key: parent, turnId: "main", slotId };
      this.upsert(st, target, { id: `u_${slotId}`, seq: this.nextSeq(st, target), type: "user", parts });
      return;
    }
    if (!parent && uuid && st.turn && (sawToolResult || st.sent.has(uuid))) st.lastUuid.set(st.turn.id, uuid);
  }

  protected onSystem(st: SessionState, m: Record<string, unknown>): void {
    const now = new Date().toISOString();
    switch (m.subtype) {
      case "init": {
        st.exists = true;
        if (isMode(m.permissionMode) && m.permissionMode !== st.mode) {
          st.mode = m.permissionMode;
          this.syncHeader(st);
        }
        return;
      }
      case "status": {
        if (isMode(m.permissionMode) && m.permissionMode !== st.mode) {
          st.mode = m.permissionMode;
          this.syncHeader(st);
        }
        if (m.status === "compacting") {
          this.openRunningCompaction(st);
        } else if (m.status === null && st.compactionNotice?.status === "running") {
          st.compactionNotice.statusCleared = true;
        }
        return;
      }
      case "elicitation_complete": {
        const elicId = typeof m.elicitation_id === "string" ? m.elicitation_id : undefined;
        if (!elicId) return;
        for (const [id, pending] of [...this.pending.entries()]) {
          if (pending.sessionId !== st.id || pending.kind !== "elicitation") continue;
          if (id !== elicId && pending.elicitationId !== elicId) continue;
          try {
            this.engine.closeInteraction(st.id, id);
          } catch {
            // Already closed.
          }
          pending.resolve({ action: "accept" });
        }
        return;
      }
      case "compact_boundary":
        this.completeCompactionBoundary(st, m);
        return;
      case "local_command_output": {
        const text = typeof m.content === "string" ? m.content : "";
        if (!text.trim()) return;
        const target = this.target(st, null);
        this.upsert(st, target, {
          id: `m_${typeof m.uuid === "string" ? m.uuid : randomUUID()}`,
          seq: this.nextSeq(st, target),
          type: "message",
          parts: [{ type: "text", text }],
        });
        return;
      }
      case "session_state_changed": {
        // Safety net: Claude says it is idle, so nothing can still be owed to the open turn.
        if (m.state === "idle" && st.turn) {
          this.cancelEndTurnTimer(st);
          st.outstanding.clear();
          this.finishTurn(st, st.turn.interrupted ? "interrupted" : "completed");
        }
        return;
      }
      case "task_started": {
        if (m.ambient === true || m.skip_transcript === true || typeof m.task_id !== "string") return;
        const toolUseId = typeof m.tool_use_id === "string" ? m.tool_use_id : undefined;
        const description = typeof m.description === "string" && m.description ? m.description : "Task";
        const isAgent =
          typeof m.subagent_type === "string" ||
          (typeof m.task_type === "string" && m.task_type.includes("agent")) ||
          (toolUseId !== undefined && st.agentCalls.has(toolUseId));
        if (isAgent) {
          const slotId = this.ensureSubagentSlot(st, toolUseId ?? `task_${m.task_id}`, description);
          st.taskSlots.set(m.task_id, slotId);
          if (m.is_backgrounded === true) st.background.add(slotId);
          const parentSlot = typeof m.parent_task_id === "string" ? st.taskSlots.get(m.parent_task_id) : undefined;
          this.patchSlot(st, slotId, {
            title: description,
            capabilities: { interrupt: cap(true, true) },
            ext: {
              "claude/task_id": m.task_id,
              ...(typeof m.subagent_type === "string" ? { "claude/subagent_type": m.subagent_type } : {}),
              ...(parentSlot ? { "claude/parent_slot_id": parentSlot } : {}),
              ...(typeof m.spawn_depth === "number" ? { "claude/spawn_depth": m.spawn_depth } : {}),
            },
          });
          return;
        }
        const slotId = `task_${m.task_id}`;
        const summary: SlotSummary & { kind: "log" } = {
          id: slotId,
          kind: "log",
          role: "terminal",
          title: description,
          status: "running",
          ...(st.turn ? { parent_turn_id: st.turn.id } : {}),
          ...(toolUseId ? { parent_item_id: toolUseId } : {}),
          capabilities: { interrupt: cap(true, true) },
          updated_at: now,
          ext: { "claude/task_id": m.task_id },
        };
        st.logSlots.set(slotId, summary);
        st.taskSlots.set(m.task_id, slotId);
        this.engine.upsertLogSlot(st.id, summary, "");
        return;
      }
      case "task_progress": {
        const slotId = typeof m.task_id === "string" ? st.taskSlots.get(m.task_id) : undefined;
        if (!slotId) return;
        const text =
          (typeof m.summary === "string" && m.summary) ||
          (typeof m.last_tool_name === "string" && m.last_tool_name ? `Using ${m.last_tool_name}` : "") ||
          (typeof m.description === "string" ? m.description : "");
        if (st.slots.has(slotId)) this.patchSlot(st, slotId, text ? { summary: clip(text, 200) } : {});
        else this.patchLog(st, slotId, text ? { summary: clip(text, 200) } : {});
        return;
      }
      case "task_updated": {
        const slotId = typeof m.task_id === "string" ? st.taskSlots.get(m.task_id) : undefined;
        const patch = isRec(m.patch) ? m.patch : {};
        if (!slotId) return;
        if (patch.is_backgrounded === true) st.background.add(slotId);
        const status =
          patch.status === "completed" ? "completed" : patch.status === "failed" ? "failed" : patch.status === "killed" ? "cancelled" : undefined;
        const title = typeof patch.description === "string" && patch.description ? { title: patch.description } : {};
        if (st.slots.has(slotId)) {
          if (status) this.finishSlot(st, slotId, status, typeof patch.error === "string" ? patch.error : undefined);
          else this.patchSlot(st, slotId, title);
        } else this.patchLog(st, slotId, { ...title, ...(status ? { status } : {}) }, typeof patch.error === "string" ? patch.error : undefined);
        return;
      }
      case "task_notification": {
        const slotId = typeof m.task_id === "string" ? st.taskSlots.get(m.task_id) : undefined;
        if (!slotId) return;
        const status = m.status === "completed" ? "completed" : m.status === "failed" ? "failed" : "cancelled";
        const summary = typeof m.summary === "string" ? m.summary : undefined;
        if (st.slots.has(slotId)) this.finishSlot(st, slotId, status, summary);
        else this.patchLog(st, slotId, { status, ...(summary ? { summary: clip(summary, 200) } : {}) }, summary);
        return;
      }
      default:
        return;
    }
  }

  // ── Subagent & task slots ─────────────────────────────────────────────────────────────────────

  protected ensureSubagentSlot(st: SessionState, toolUseId: string, title?: string): ID {
    const known = st.toolSlots.get(toolUseId);
    if (known) return known;
    const slotId = `sub_${toolUseId}`;
    const call = st.agentCalls.get(toolUseId);
    const now = new Date().toISOString();
    const parentTool = st.tools.get(toolUseId);
    const summary: TimelineSlot = {
      id: slotId,
      kind: "timeline",
      role: "subagent",
      title: title ?? call?.description ?? "Subagent",
      status: "running",
      ...(st.turn && !parentTool?.target.slotId ? { parent_turn_id: st.turn.id } : {}),
      ...(parentTool ? { parent_item_id: toolUseId } : {}),
      updated_at: now,
      ext: {
        ...(call?.subagentType ? { "claude/subagent_type": call.subagentType } : {}),
        ...(parentTool?.target.slotId ? { "claude/parent_slot_id": parentTool.target.slotId } : {}),
      },
    };
    st.slots.set(slotId, summary);
    st.toolSlots.set(toolUseId, slotId);
    this.engine.upsertTimelineSlot(st.id, summary);
    this.engine.upsertTurn(
      st.id,
      { id: "main", seq: this.engine.allocateTurnSeq(st.id, slotId), status: "running", started_at: now, items: [] },
      { slotId },
    );
    return slotId;
  }

  protected patchSlot(st: SessionState, slotId: ID, patch: Partial<TimelineSlot>): void {
    const cur = st.slots.get(slotId);
    if (!cur) return;
    const next: TimelineSlot = {
      ...cur,
      ...patch,
      ext: { ...(cur.ext ?? {}), ...(patch.ext ?? {}) },
      updated_at: new Date().toISOString(),
    };
    st.slots.set(slotId, next);
    this.engine.upsertTimelineSlot(st.id, next);
  }

  protected finishSlot(st: SessionState, slotId: ID, status: "completed" | "failed" | "cancelled", summary?: string): void {
    const cur = st.slots.get(slotId);
    if (!cur || cur.status === "completed" || cur.status === "failed" || cur.status === "cancelled") return;
    this.flush(st);
    const { capabilities: _drop, ...rest } = cur;
    st.slots.set(slotId, rest);
    this.patchSlot(st, slotId, { status, ...(summary ? { summary: clip(summary, 200) } : {}) });
    const turn = this.engine.getTurn(st.id, "main", slotId);
    if (turn && turn.status === "running") {
      const items = turn.items.map((it) =>
        it.type === "tool" && (it.status === "pending" || it.status === "in_progress")
          ? { ...it, status: status === "completed" ? ("completed" as const) : ("failed" as const) }
          : it,
      );
      this.engine.upsertTurn(
        st.id,
        { ...turn, items, status: status === "completed" ? "completed" : status === "failed" ? "error" : "interrupted", ended_at: new Date().toISOString() },
        { slotId },
      );
    }
  }

  protected patchLog(st: SessionState, slotId: ID, patch: Partial<SlotSummary>, text?: string): void {
    const cur = st.logSlots.get(slotId);
    if (!cur) return;
    const done = patch.status === "completed" || patch.status === "failed" || patch.status === "cancelled";
    const { capabilities, ...rest } = cur;
    const next = {
      ...(done ? rest : { ...rest, ...(capabilities ? { capabilities } : {}) }),
      ...patch,
      kind: "log" as const,
      updated_at: new Date().toISOString(),
    };
    st.logSlots.set(slotId, next);
    let previous = "";
    try {
      const snap = this.engine.getSlotSnapshot(st.id, slotId);
      if (snap.kind === "log") previous = snap.text;
    } catch {
      // First write.
    }
    this.engine.upsertLogSlot(st.id, next, text ?? previous);
  }

  // ── Turn end ──────────────────────────────────────────────────────────────────────────────────

  protected applyLateResultError(st: SessionState, turnId: ID | undefined, m: Record<string, unknown>): void {
    const failed = m.subtype !== "success" || m.is_error === true;
    if (!failed || !turnId) return;
    const turn = this.engine.getTurn(st.id, turnId);
    if (!turn || turn.status === "error") return;
    const errors = Array.isArray(m.errors) ? m.errors.filter((e): e is string => typeof e === "string") : [];
    const text = errors.join("\n") || (typeof m.result === "string" ? m.result : "") || "Claude stopped with an error";
    this.engine.upsertTurn(st.id, {
      ...turn,
      status: "error",
      error: {
        code: typeof m.subtype === "string" && m.subtype !== "success" ? m.subtype : "claude_error",
        message: text,
        retryable: false,
      },
    });
  }

  protected onResult(st: SessionState, m: Record<string, unknown>): void {
    this.cancelEndTurnTimer(st);
    this.flush(st);
    st.seenModified = Date.now();
    const usage = isRec(m.usage) ? m.usage : {};
    const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined);
    const input = num(usage.input_tokens);
    const cacheRead = num(usage.cache_read_input_tokens) ?? 0;
    const cacheWrite = num(usage.cache_creation_input_tokens) ?? 0;
    const output = num(usage.output_tokens);
    this.engine.updateSession(st.id, (cur) => ({
      ...cur,
      usage: {
        ...(cur.usage ?? {}),
        ...(input !== undefined ? { input_tokens: input + cacheRead + cacheWrite } : {}),
        ...(output !== undefined ? { output_tokens: output } : {}),
        ...(typeof m.total_cost_usd === "number" && m.total_cost_usd >= 0 ? { cost_usd: m.total_cost_usd } : {}),
      },
    }));
    void this.refreshContextUsage(st);

    const answered = this.extractMessageUuids(m);
    let matchedEarly = false;
    let matchedActive = false;
    if (answered.length > 0) {
      for (const uuid of answered) {
        if (st.earlyFinishedUuids.delete(uuid)) matchedEarly = true;
        if (st.outstanding.delete(uuid)) matchedActive = true;
      }
      if (matchedEarly) {
        const first = st.earlyFinishedTurns.values().next().value;
        if (first !== undefined) st.earlyFinishedTurns.delete(first);
        if (!matchedActive) {
          this.applyLateResultError(st, first, m);
          return;
        }
      }
    } else if (st.earlyFinishedTurns.size > 0) {
      // A delayed result without UUIDs belongs to the earliest early-finished turn, never a newer active turn.
      const first = st.earlyFinishedTurns.values().next().value;
      if (first !== undefined) st.earlyFinishedTurns.delete(first);
      if (st.earlyFinishedTurns.size === 0) st.earlyFinishedUuids.clear();
      this.applyLateResultError(st, first, m);
      return;
    } else {
      st.outstanding.clear();
    }

    if (!st.turn) return;
    // A message steered in after this result was produced still has a run coming.
    if (st.outstanding.size > 0 && !st.turn.interrupted) return;

    const failed = m.subtype !== "success" || m.is_error === true;
    if (st.turn.interrupted) return this.finishTurn(st, "interrupted");
    if (!failed) return this.finishTurn(st, "completed");
    const errors = Array.isArray(m.errors) ? m.errors.filter((e): e is string => typeof e === "string") : [];
    const text = errors.join("\n") || (typeof m.result === "string" ? m.result : "") || "Claude stopped with an error";
    this.finishTurn(st, "error", {
      code: typeof m.subtype === "string" && m.subtype !== "success" ? m.subtype : "claude_error",
      message: text,
      retryable: false,
    });
  }

  /** The context window an unprompted query reports; undefined when the CLI cannot say within a few seconds. */
  protected async readContextLimit(q: { getContextUsage?: (o: { detail: "summary" }) => Promise<{ maxTokens: number }> }): Promise<number | undefined> {
    if (typeof q.getContextUsage !== "function") return undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      const ctx = await Promise.race([
        q.getContextUsage({ detail: "summary" }),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), 3000);
        }),
      ]);
      return ctx && ctx.maxTokens > 0 ? Math.round(ctx.maxTokens) : undefined;
    } catch {
      return undefined;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * A stored conversation has no live process to ask, so its context use is read from the transcript: the prompt
   * tokens of the last real reply (input + cache) plus what it wrote, against the window last seen for its model.
   */
  protected estimateContext(st: SessionState, messages: readonly HistoryMessage[]): void {
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i]!;
      if (msg.type !== "assistant" || msg.parent_tool_use_id || !isRec(msg.message)) continue;
      const model = typeof msg.message.model === "string" ? msg.message.model : undefined;
      const usage = isRec(msg.message.usage) ? msg.message.usage : undefined;
      if (!usage || !model || model.startsWith("<")) continue;
      const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
      const used = n(usage.input_tokens) + n(usage.cache_read_input_tokens) + n(usage.cache_creation_input_tokens) + n(usage.output_tokens);
      if (used <= 0) continue;
      if (!st.model) {
        const match = this.catalog?.models.find((m) => m.resolvedModel === model || m.value === model);
        if (match) st.model = match.value;
      }
      const limit = this.contextLimits.get(st.model ?? "") ?? this.catalog?.contextLimit;
      this.engine.updateSession(st.id, (cur) => ({
        ...cur,
        usage: {
          ...(cur.usage ?? {}),
          context_used_tokens: Math.round(used),
          ...(limit ? { context_limit_tokens: limit } : {}),
        },
      }));
      return;
    }
  }

  protected async refreshContextUsage(st: SessionState): Promise<void> {
    const live = st.live;
    if (!live) return;
    try {
      const ctx = await live.q.getContextUsage({ detail: "summary" });
      if (!this.engine.hasSession(st.id)) return;
      if (ctx.maxTokens > 0 && st.model) this.contextLimits.set(st.model, Math.round(ctx.maxTokens));
      this.engine.updateSession(st.id, (cur) => ({
        ...cur,
        usage: {
          ...(cur.usage ?? {}),
          context_used_tokens: Math.max(0, Math.round(ctx.totalTokens)),
          ...(ctx.maxTokens > 0 ? { context_limit_tokens: Math.round(ctx.maxTokens) } : {}),
        },
      }));
    } catch {
      // Context usage is a nicety; the turn result stands without it.
    }
  }

  protected finishTurn(
    st: SessionState,
    status: "completed" | "interrupted" | "error",
    error?: { code: string; message: string; retryable: boolean },
  ): void {
    const active = st.turn;
    if (!active) return;
    this.cancelEndTurnTimer(st);
    this.flush(st);
    if (st.compactionNotice?.status === "running") {
      this.settleRunningCompaction(
        st,
        status === "error" ? "failed" : status === "interrupted" ? "cancelled" : "completed",
      );
    } else if (st.compactionNotice?.target.turnId === active.id) {
      st.compactionNotice = undefined;
    }
    st.turn = null;
    st.outstanding.clear();
    st.blocks.clear();
    st.currentMessage.clear();
    st.messageStopReason.clear();
    st.messageUserUuids.clear();
    if (st.interruptTimer) clearTimeout(st.interruptTimer);
    st.interruptTimer = null;
    this.denyPending(st, "The turn ended");
    for (const [slotId, slot] of st.slots) {
      if (slot.status === "running" && !st.background.has(slotId)) {
        this.finishSlot(st, slotId, status === "completed" ? "completed" : "cancelled");
      }
    }
    const turn = this.engine.getTurn(st.id, active.id);
    if (turn) {
      const items = turn.items.map((it) =>
        it.type === "tool" && (it.status === "pending" || it.status === "in_progress")
          ? { ...it, status: status === "completed" ? ("completed" as const) : ("failed" as const) }
          : it,
      );
      const last = st.lastUuid.get(active.id);
      const next: Turn = {
        ...turn,
        items,
        status,
        ended_at: new Date().toISOString(),
        ...(status === "error" && error ? { error } : {}),
        ext: { ...(turn.ext ?? {}), ...(last ? { "claude/last_uuid": last } : {}) },
      };
      this.engine.upsertTurn(st.id, next);
    }
    for (const [id, ref] of st.tools) if (!ref.target.slotId && ref.target.turnId === active.id) st.tools.delete(id);
    this.syncHeader(st, { status: "idle" });
    this.armIdleClose(st);
    void this.drainQueue(st);
  }
}
