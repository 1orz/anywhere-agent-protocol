import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";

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
  type ID,
  type InspectContextRequest,
  type InspectContextResponse,
  type QueuedMessage,
  type RunSessionActionResponse,
  type Selection,
  type SelectionValue,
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
} from "@anywhere-labs/aap";
import {
  mapElicitationInputToContent,
  type ElicitationRequestedSchema,
} from "@anywhere-labs/aap/adapters";

import type {
  AcpElicitationParams,
  AcpFsReadTextFileParams,
  AcpImplementationInfo,
  AcpRequestPermissionParams,
  AcpSessionConfigOption,
  AcpSessionModeState,
  AcpSessionModelState,
  AcpSessionSetupResult,
  AcpSessionUpdate,
  AcpSessionUpdateNotificationParams,
  AcpV1InitializeResult,
  AcpV2InitializeResult,
} from "./acp-types.js";
import type { AcpVersionDriver } from "./driver.js";
import { AcpJsonRpcConnection, JsonRpcRemoteError, type AcpReverseRequestContext } from "./jsonrpc.js";
import {
  aapPartsToAcpPrompt,
  acpBlockToAapPart,
  acpErrorToAapError,
  buildDynamicSessionCapabilities,
  classifyAcpDomainError,
  inferSelectionRole,
  mapAcpCommands,
  mapAcpPlanEntries,
  mapAcpSelections,
  mapElicitationToInteraction,
  mapPermissionRequestToInteraction,
  mergeToolCallIntoItem,
} from "./mapper.js";
import { AcpV1Driver } from "./v1-driver.js";
import { AcpV2Driver } from "./v2-driver.js";

interface ManagedTurnAccumulator {
  turnId: ID;
  slotId?: ID;
  activeUserItemId?: ID;
  pendingLiveUserEchoItemIds: ID[];
  echoedUserAcpIds: Set<string>;
  activeMessageItemId?: ID;
  activeMessageByAcpId: Map<string, ID>;
  activeThoughtItemId?: ID;
  activeThoughtByAcpId: Map<string, ID>;
  activeToolByAcpId: Map<string, ID>;
  sawUnstableIds: boolean;
}

const STREAM_FLUSH_INTERVAL_MS = 40;
const MAX_FS_READ_TEXT_FILE_BYTES = 10 * 1024 * 1024;

interface PendingDeltaItem {
  sessionId: ID;
  turnId: ID;
  slotId?: ID;
  item: TimelineItem;
}

function pickUniqueTurnItemId(
  hasId: (id: string) => boolean,
  preferredId: string | undefined,
  fallbackPrefix: string,
  seq: number,
): string {
  if (preferredId && !hasId(preferredId)) {
    return preferredId;
  }
  const base = preferredId ? `${fallbackPrefix}_${preferredId}` : `${fallbackPrefix}_${seq}`;
  if (!hasId(base)) {
    return base;
  }
  return `${base}_${seq}`;
}

interface ManagedTerminalState {
  chunks: string[];
  exitCode?: number | null;
  signal?: string | null;
  toolCallId?: string;
  turnId?: ID;
  slotId?: ID;
}

interface HydrationTask {
  promise: Promise<void>;
  waiters: number;
  abort: AbortController;
}

interface ManagedSessionState {
  sessionId: ID;
  cwd: string;
  /** Verbatim `cwd` last returned by the ACP agent (preserved for strict bucket-keyed agents like Qoder on Windows). */
  nativeCwd?: string;
  /** True once `cwd` came from `createSession`, `forkSession`, or `session/list` rather than falling back to `defaultCwd`. */
  cwdKnown: boolean;
  hydrated: boolean;
  resumed: boolean;
  hydrating: HydrationTask | null;
  hydratingUpdatedAt: string | null;
  resumingPromise: Promise<void> | null;
  everHydratedOnce: boolean;
  sawUnstableReplayIds: boolean;
  running: boolean;
  configOptions: AcpSessionConfigOption[];
  legacyModes: AcpSessionModeState | null;
  legacyModels: AcpSessionModelState | null;
  onConfigUpdate?: () => void;
  configRevision?: number;
  awaitingDefaults?: boolean;
  activeTurn: ManagedTurnAccumulator | null;
  subagentTurns: Map<ID, ManagedTurnAccumulator>;
  terminals: Map<string, ManagedTerminalState>;
}

interface PendingReverseInteraction {
  sessionId: ID;
  kind: "permission" | "elicitation";
  requestedSchema?: ElicitationRequestedSchema;
  resolveRpc: (result: unknown) => void;
}

interface DraftSessionState {
  sessionId: ID;
  cwd: string;
  setup: AcpSessionSetupResult;
  configOptions: AcpSessionConfigOption[];
  legacyModes: AcpSessionModeState | null;
  legacyModels: AcpSessionModelState | null;
  commands: Command[];
}

/** Legacy notifications can arrive even when configOptions are the only advertised controls. */
function applyCurrentUpdate(
  state: ManagedSessionState | DraftSessionState,
  update: Extract<AcpSessionUpdate, { sessionUpdate: "current_mode_update" | "current_model_update" }>,
): void {
  const mode = update.sessionUpdate === "current_mode_update";
  const currentValue = mode ? update.currentModeId : update.currentModelId;
  if (mode && state.legacyModes) state.legacyModes = { ...state.legacyModes, currentModeId: currentValue };
  if (!mode && state.legacyModels) state.legacyModels = { ...state.legacyModels, currentModelId: currentValue };
  const role = mode ? "mode" : "model";
  const target = state.configOptions.find(o => (o.configId ?? o.id) === role) ??
    state.configOptions.find(o => inferSelectionRole(o) === role);
  if (target) state.configOptions = state.configOptions.map(o => o === target ? { ...o, currentValue } : o);
}

function sameSelectionValue(sel: Selection, value: SelectionValue): boolean {
  if (sel.kind !== "multi") return sel.value === value;
  return Array.isArray(value) && sel.values?.length === value.length && value.every(v => sel.values?.includes(v));
}

function cloneSelection(sel: Selection): Selection {
  return {
    ...sel,
    ...(sel.options ? { options: sel.options.map((o) => ({ ...o })) } : {}),
    ...(sel.values ? { values: [...sel.values] } : {}),
    ...(sel.ext ? { ext: { ...sel.ext } } : {}),
  };
}

function cloneSelections(list: readonly Selection[]): Selection[] {
  return list.map(cloneSelection);
}

function cloneCommands(list: readonly Command[]): Command[] {
  return list.map((c) => ({ ...c, ...(c.args ? { args: { ...c.args } } : {}) }));
}

function valueFitsSelection(sel: Selection, value: SelectionValue): boolean {
  if (sel.kind === "toggle") return typeof value === "boolean";
  if (sel.kind === "multi") {
    return (
      Array.isArray(value) &&
      (sel.options === undefined || value.every((v) => sel.options!.some((o) => o.value === v)))
    );
  }
  return typeof value === "string" && (sel.options === undefined || sel.options.some((o) => o.value === value));
}

function withSelectionValue(sel: Selection, value: SelectionValue): Selection {
  if (sel.kind === "multi") return { ...cloneSelection(sel), values: [...(value as string[])] };
  return { ...cloneSelection(sel), value: value as string | boolean };
}

function applyDraftSelections(
  selections: readonly Selection[],
  draft?: Record<string, SelectionValue>,
): Selection[] {
  if (!draft || Object.keys(draft).length === 0) return cloneSelections(selections);
  const modelChanged = selections.some(sel => {
    const value = draft[sel.id];
    return sel.role === "model" && !sel.disabled && value !== undefined &&
      value !== sel.value && valueFitsSelection(sel, value);
  });
  return selections.map((sel) => {
    const wanted = draft[sel.id];
    if (!sel.disabled && wanted !== undefined && valueFitsSelection(sel, wanted)) {
      return withSelectionValue(sel, wanted);
    }
    const next = cloneSelection(sel);
    if (modelChanged && sel.role === "effort") {
      delete next.value;
      delete next.values;
    }
    return next;
  });
}

function isSetupRelevantUpdate(update: AcpSessionUpdate): boolean {
  return (
    update.sessionUpdate === "config_option_update" ||
    update.sessionUpdate === "current_mode_update" ||
    update.sessionUpdate === "current_model_update" ||
    update.sessionUpdate === "available_commands_update"
  );
}

function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(new AapError("cancelled", "Operation cancelled"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new AapError("cancelled", "Operation cancelled"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function isWindowsStylePath(p: string): boolean {
  return process.platform === "win32" || /^(?:\\\\\?\\)?[A-Za-z]:[\\/]/u.test(p) || /^\\\\[^\\]/u.test(p);
}

function normalizeCwdString(cwd: string): string {
  let out = cwd.trim();
  if (!out) return out;
  if (/^\\\\\?\\[A-Za-z]:[\\/]/u.test(out)) {
    out = out.slice(4);
  }
  if (isWindowsStylePath(out)) {
    out = out.replace(/\//gu, "\\");
    if (/^[a-z]:/u.test(out)) {
      out = out[0]!.toUpperCase() + out.slice(1);
    }
    if (!/^[A-Za-z]:\\$/u.test(out)) {
      out = out.replace(/\\+$/u, "");
      if (/^[A-Za-z]:$/u.test(out)) out += "\\";
    }
    return out;
  }
  if (out !== "/") {
    out = out.replace(/\/+$/u, "");
    if (!out && cwd.trim().startsWith("/")) return "/";
  }
  return out;
}

function tryCanonicalizeCwd(cwd: string): string {
  const trimmed = cwd.trim();
  if (!trimmed) return cwd;
  // Avoid mangling synthetic Windows drive paths (e.g. `D:\repo`) via POSIX `path.resolve` during cross-platform tests.
  if (process.platform !== "win32" && /^(?:\\\\\?\\)?[A-Za-z]:[\\/]/u.test(trimmed)) {
    return normalizeCwdString(trimmed);
  }
  try {
    const resolved = typeof realpathSync.native === "function" ? realpathSync.native(trimmed) : realpathSync(trimmed);
    return normalizeCwdString(resolved);
  } catch {
    try {
      return normalizeCwdString(realpathSync(trimmed));
    } catch {
      return normalizeCwdString(path.resolve(trimmed));
    }
  }
}

function sameCwd(a: string, b: string): boolean {
  const na = normalizeCwdString(a);
  const nb = normalizeCwdString(b);
  if (isWindowsStylePath(na) || isWindowsStylePath(nb)) {
    return na.toLowerCase() === nb.toLowerCase();
  }
  return na === nb;
}

function decodeTerminalOutput(output: { data?: string; text?: string } | string | undefined): string | undefined {
  if (typeof output === "string") return output;
  if (!output || typeof output !== "object") return undefined;
  if (typeof output.text === "string") return output.text;
  if (typeof output.data === "string") {
    return Buffer.from(output.data, "base64").toString("utf8");
  }
  return undefined;
}

function formatTerminalOutput(term: ManagedTerminalState): unknown {
  const text = term.chunks.join("");
  if (typeof term.exitCode === "number") {
    return {
      output: text,
      exit_code: term.exitCode,
      ...(term.signal ? { signal: term.signal } : {}),
    };
  }
  return text.length > 0 ? text : undefined;
}

function normalizeStateUpdateError(
  raw: unknown,
): { code: string; message: string; retryable: boolean } | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return {
      code: "provider_error",
      message: trimmed.length > 0 ? trimmed : "Turn failed",
      retryable: true,
    };
  }
  if (typeof raw === "object") {
    const rec = raw as Record<string, unknown>;
    const rawCode = rec.code;
    const rawMsg = rec.message;
    const code =
      typeof rawCode === "string" && rawCode.trim().length > 0
        ? rawCode.trim()
        : typeof rawCode === "number" && Number.isFinite(rawCode)
          ? String(rawCode)
          : "provider_error";
    const message =
      typeof rawMsg === "string" && rawMsg.length > 0 ? rawMsg : "Turn failed";
    const retryable = rawCode !== -32000 && code !== "auth_required";
    return { code, message, retryable };
  }
  return undefined;
}

export interface AcpAdapterOptions {
  agentId?: string;
  agentTitle?: string;
  defaultCwd?: string;
  preferredVersion?: "auto" | 1 | 2;
  strictHardGate?: boolean;
  clientInfo?: AcpImplementationInfo;
  /**
   * Optional baseline captured from a fresh session. Never seed with a user's per-session overrides.
   * When seeded with non-empty selections, `inspectContext()` returns them immediately without
   * issuing a `session/new` probe.
   */
  initialCatalog?: {
    selections?: readonly Selection[];
    commands?: readonly Command[];
  };
  /**
   * Brief window (ms) after a cold `session/new` probe to collect asynchronous trailing
   * `available_commands_update` / `config_option_update` notifications. Default: 60ms.
   */
  probeSettleMs?: number;
}

/**
 * Full AAP v0.1 Adapter for ACP v2 and ACP v1 agents.
 * - Negotiates ACP v2 first and falls back cleanly to ACP v1 (`preferredVersion: "auto"`).
 * - Converts ACP reverse RPCs (`session/request_permission`, `elicitation/create`) into pure AAP `Interactions`
 *   with automatic Subagent `Slot` bubbling and multi-client first-responder arbitration.
 * - Coalesces ACP incremental chunks into AAP whole-item replacements (`item_upsert`) with late-bound `stable_id`.
 */
export class AcpAgentAdapter implements AapHandler {
  readonly engine = new AapSessionEngine();
  private driver!: AcpVersionDriver;
  private agentId: string;
  private agentTitle?: string;
  private readonly defaultCwd: string;
  private authenticated = true;
  private accountLabel?: string;
  private readonly managedSessions = new Map<ID, ManagedSessionState>();
  private readonly subagentParentMap = new Map<ID, ID>(); // subagentSessionId -> parentSessionId
  private readonly pendingInteractions = new Map<ID, PendingReverseInteraction>();
  private catalogObserved = false;
  private observedSelections: Selection[] = [];
  private observedCommands: Command[] = [];
  private draftSession: DraftSessionState | null = null;
  private activeProbeSession: DraftSessionState | null = null;
  private activeProbeNotify: (() => void) | null = null;
  private openingCount = 0;
  private readonly preSetupUpdates = new Map<ID, AcpSessionUpdate[]>();
  private readonly hiddenProbeSessionIds = new Set<ID>();
  private catalogProbeInflight: Promise<void> | null = null;
  private readonly probeSettleMs: number;
  private readonly pendingDeltas = new Map<string, PendingDeltaItem>();
  private readonly dirtyTerminals = new Map<
    string,
    { sessionId: ID; terminalId: string; st: ManagedSessionState; term: ManagedTerminalState; fallbackSlotId?: ID }
  >();
  private flushTimer: NodeJS.Timeout | null = null;

  private constructor(
    private readonly rpc: AcpJsonRpcConnection,
    options: AcpAdapterOptions = {},
  ) {
    this.agentId = options.agentId ?? "acp";
    this.agentTitle = options.agentTitle;
    this.defaultCwd = tryCanonicalizeCwd(options.defaultCwd ?? process.cwd());
    this.probeSettleMs = Math.max(0, options.probeSettleMs ?? 60);
    if (options.initialCatalog) {
      this.recordObservedCatalog(
        options.initialCatalog.selections ?? [],
        options.initialCatalog.commands,
        "initial",
      );
    }

    this.rpc.onNotification((method, params) => {
      if (method === "session/update") {
        this.handleSessionUpdateNotification(params as AcpSessionUpdateNotificationParams);
      } else if (method === "auth/status_update" || method === "_auth/status_update") {
        this.handleAuthStatusNotification(params as Record<string, unknown>);
      } else if (method === "elicitation/complete") {
        this.handleElicitationCompleteNotification(params as Record<string, unknown>);
      }
    });

    this.rpc.onRequest((method, params, ctx) => this.handleReverseRequest(method, params, ctx));
  }

  private handleElicitationCompleteNotification(params: Record<string, unknown> | undefined): void {
    const elicitationId = params && typeof params.elicitationId === "string" ? params.elicitationId : undefined;
    if (!elicitationId) return;
    const pending = this.pendingInteractions.get(elicitationId);
    if (!pending || pending.kind !== "elicitation") return;
    this.pendingInteractions.delete(elicitationId);
    try {
      this.engine.closeInteraction(pending.sessionId, elicitationId);
    } catch {
      // Already closed.
    }
    pending.resolveRpc({ action: "accept" });
  }

  private handleAuthStatusNotification(params: Record<string, unknown> | undefined): void {
    if (!params || typeof params !== "object") return;
    if (typeof params.state === "string") {
      this.authenticated = params.state === "authenticated";
    }
    if (Array.isArray(params.accounts)) {
      const active =
        params.accounts.find((a) => a && typeof a === "object" && (a as Record<string, unknown>).active === true) ??
        params.accounts[0];
      if (active && typeof active === "object") {
        const rec = active as Record<string, unknown>;
        const label = typeof rec.label === "string" ? rec.label : typeof rec.email === "string" ? rec.email : undefined;
        if (label) this.accountLabel = label;
      }
    } else if (params.authStatus && typeof params.authStatus === "object") {
      const st = params.authStatus as Record<string, unknown>;
      if (typeof st.label === "string") this.accountLabel = st.label;
    }
    if (this.driver) {
      this.syncAgentDescriptor();
    }
  }

  static async connect(rpc: AcpJsonRpcConnection, options: AcpAdapterOptions = {}): Promise<AcpAgentAdapter> {
    const adapter = new AcpAgentAdapter(rpc, options);
    await adapter.negotiateDriver(options);
    return adapter;
  }

  get negotiatedProtocolVersion(): 1 | 2 {
    return this.driver.protocolVersion;
  }

  private async negotiateDriver(options: AcpAdapterOptions): Promise<void> {
    const clientInfo = options.clientInfo ?? {
      name: "anywhere-agent-protocol",
      title: "Anywhere Agent Protocol ACP Adapter",
      version: "0.1.0",
    };
    const pref = options.preferredVersion ?? "auto";

    if (pref === 2) {
      this.driver = await AcpV2Driver.initialize(this.rpc, clientInfo, {
        strictHardGate: options.strictHardGate,
      });
    } else if (pref === 1) {
      this.driver = await AcpV1Driver.initialize(this.rpc, clientInfo, {
        strictHardGate: options.strictHardGate,
      });
    } else {
      // Auto side-by-side negotiation: request v2 first; if agent replies protocolVersion 1 or errors on v2 shape, fall back to v1
      try {
        const raw = await this.rpc.request<AcpV2InitializeResult | AcpV1InitializeResult>("initialize", {
          protocolVersion: 2,
          info: clientInfo,
          clientInfo, // Helps dual-stack v1/v2 agents parse clientInfo cleanly during negotiation
          capabilities: { fs: { readTextFile: {} }, auth: { terminal: {} }, elicitation: { form: {}, url: {} } },
          clientCapabilities: { fs: { readTextFile: true }, auth: { terminal: true }, elicitation: { form: {}, url: {} } },
        });
        if (raw.protocolVersion === 2) {
          this.driver = new AcpV2Driver(this.rpc, raw, { strictHardGate: options.strictHardGate });
        } else {
          this.driver = new AcpV1Driver(this.rpc, raw as AcpV1InitializeResult, {
            strictHardGate: options.strictHardGate,
          });
        }
      } catch (err) {
        if (err instanceof AapError && err.code === "unsupported_capability") throw err;
        this.driver = await AcpV1Driver.initialize(this.rpc, clientInfo, {
          strictHardGate: options.strictHardGate,
        });
      }
    }

    if (!options.agentId) {
      this.agentId = this.driver.agentInfo.name;
    }
    if (this.driver.capabilities.supportsAuthStatus && this.driver.getAuthStatus) {
      try {
        const authStatus = await this.driver.getAuthStatus();
        if (authStatus) {
          this.handleAuthStatusNotification(authStatus);
        }
      } catch {
        // Best-effort initial auth status probe; do not block startup if the server rejects it.
      }
    }
    this.syncAgentDescriptor();
  }

  private syncAgentDescriptor(): void {
    const desc: AgentDescriptor = {
      id: this.agentId,
      title: this.agentTitle ?? this.driver.agentInfo.title ?? this.driver.agentInfo.name,
      version: this.driver.agentInfo.version,
      protocol_version: AAP_PROTOCOL_VERSION,
      status: this.authenticated ? "ready" : "unauthenticated",
      auth: {
        status: this.authenticated ? "authenticated" : "unauthenticated",
        ...(this.accountLabel ? { account_label: this.accountLabel } : {}),
        methods: this.driver.authMethods,
      },
      capabilities: {
        create_session: cap(true, this.authenticated, this.authenticated ? undefined : "unauthenticated"),
        get_sessions: cap(this.driver.capabilities.supportsList, this.driver.capabilities.supportsList && this.authenticated),
        watch_sessions: cap(true, true),
        inspect_context: cap(true, true),
      },
      ext: {
        "acp/protocol_version": this.driver.protocolVersion,
      },
    };
    this.engine.upsertAgent(desc);
  }

  private buildSessionCapabilities(running: boolean) {
    return buildDynamicSessionCapabilities({
      running,
      supportsSteer: this.driver.capabilities.supportsSteer,
      supportsDelete: this.driver.capabilities.supportsDelete,
      supportsRename: this.driver.capabilities.supportsRename,
      supportsFork: this.driver.capabilities.supportsFork,
      supportsImage: this.driver.capabilities.supportsImage,
      supportsAudio: this.driver.capabilities.supportsAudio,
    });
  }

  private ensureManagedSession(
    sessionId: ID,
    meta: { cwd?: string; nativeCwd?: string; title?: string; createdAt?: string; updatedAt?: string; hydrated?: boolean },
  ): ManagedSessionState {
    let st = this.managedSessions.get(sessionId);
    const now = new Date().toISOString();
    const rawCwd = meta.nativeCwd ?? meta.cwd;
    if (!st) {
      st = {
        sessionId,
        cwd: rawCwd ? tryCanonicalizeCwd(rawCwd) : this.defaultCwd,
        ...(rawCwd ? { nativeCwd: rawCwd } : {}),
        cwdKnown: Boolean(rawCwd),
        hydrated: Boolean(meta.hydrated),
        resumed: Boolean(meta.hydrated),
        hydrating: null,
        hydratingUpdatedAt: null,
        resumingPromise: null,
        everHydratedOnce: Boolean(meta.hydrated),
        sawUnstableReplayIds: false,
        running: false,
        configOptions: [],
        legacyModes: null,
        legacyModels: null,
        activeTurn: null,
        subagentTurns: new Map(),
        terminals: new Map(),
      };
      this.managedSessions.set(sessionId, st);

      const updatedAt = meta.updatedAt ?? meta.createdAt ?? now;
      const createdAt =
        meta.createdAt && meta.createdAt <= updatedAt
          ? meta.createdAt
          : updatedAt;

      const sessionObj: Session = {
        id: sessionId,
        agent: {
          id: this.agentId,
          title: this.agentTitle ?? this.driver.agentInfo.title ?? this.driver.agentInfo.name,
          version: this.driver.agentInfo.version,
        },
        native_session_id: sessionId,
        title: meta.title || "Untitled session",
        cwd: st.cwd,
        status: "idle",
        created_at: createdAt,
        updated_at: updatedAt,
        capabilities: this.buildSessionCapabilities(false),
        selections: [],
        commands: [],
        actions: [],
      };
      this.engine.registerSession(sessionObj, {
        epoch: `ep_${sessionId}_1`,
        load: { state: st.hydrated ? "ready" : "loading" },
      });
    } else {
      let cwdChanged = false;
      if (rawCwd && (!st.cwdKnown || st.nativeCwd !== rawCwd)) {
        st.nativeCwd = rawCwd;
        st.cwd = tryCanonicalizeCwd(rawCwd);
        st.cwdKnown = true;
        cwdChanged = true;
      }
      if (cwdChanged || meta.title || meta.updatedAt || meta.createdAt) {
        this.engine.updateSession(sessionId, (cur) => {
          const nextUpdatedAt = meta.updatedAt ?? cur.updated_at;
          let nextCreatedAt = cur.created_at;
          if (meta.createdAt && meta.createdAt < nextCreatedAt) nextCreatedAt = meta.createdAt;
          if (nextUpdatedAt < nextCreatedAt) nextCreatedAt = nextUpdatedAt;
          return {
            ...cur,
            ...(cwdChanged ? { cwd: st!.cwd } : {}),
            ...(meta.title ? { title: meta.title } : {}),
            created_at: nextCreatedAt,
            updated_at: nextUpdatedAt,
          };
        });
      }
    }
    return st;
  }

  private effectiveDriverCwd(st: ManagedSessionState): string {
    return st.nativeCwd ?? st.cwd;
  }

  private async discoverSessionCwd(sessionId: ID, signal?: AbortSignal): Promise<boolean> {
    if (!this.driver.capabilities.supportsList) return false;
    const before = this.managedSessions.get(sessionId);
    const prevEffective = before ? this.effectiveDriverCwd(before) : undefined;
    try {
      const listed = await this.driver.listSessions({}, signal);
      for (const entry of listed.sessions) {
        if (entry.sessionId === this.draftSession?.sessionId) continue;
        if (entry.sessionId === this.activeProbeSession?.sessionId) continue;
        if (this.hiddenProbeSessionIds.has(entry.sessionId)) continue;
        if (!entry.cwd) continue;
        this.ensureManagedSession(entry.sessionId, {
          cwd: entry.cwd,
          nativeCwd: entry.cwd,
          title: entry.title ?? undefined,
          createdAt: entry.createdAt,
          updatedAt: entry.updatedAt,
        });
      }
    } catch {
      return false;
    }
    const after = this.managedSessions.get(sessionId);
    return Boolean(after && after.cwdKnown && this.effectiveDriverCwd(after) !== prevEffective);
  }

  private recordObservedCatalog(
    selections: readonly Selection[],
    commands: readonly Command[] | undefined,
    source: "initial" | "new" | "existing",
  ): void {
    // Only untouched new sessions (or an explicit seed) describe new-session defaults.
    // Existing sessions may have different options, disabled flags and values for every picker.
    if (source !== "existing" && selections.length > 0) this.observedSelections = cloneSelections(selections);
    if (source === "new" || (source === "initial" && selections.length > 0)) this.catalogObserved = true;
    if (commands?.length) this.observedCommands = cloneCommands(commands);
  }

  private applyUpdateToDraft(draft: DraftSessionState, update: AcpSessionUpdate): boolean {
    switch (update.sessionUpdate) {
      case "config_option_update":
      case "current_mode_update":
      case "current_model_update": {
        if (update.sessionUpdate === "config_option_update") draft.configOptions = [...update.configOptions];
        else applyCurrentUpdate(draft, update);
        const selections = mapAcpSelections(draft.configOptions, draft.legacyModes, draft.legacyModels);
        this.recordObservedCatalog(selections, undefined, "new");
        return true;
      }
      case "available_commands_update": {
        draft.commands = mapAcpCommands(update.availableCommands);
        this.recordObservedCatalog([], draft.commands, "new");
        return true;
      }
      default:
        return false;
    }
  }

  private async disposeDraftSession(draft: DraftSessionState, timeoutMs = 3_000): Promise<void> {
    this.hiddenProbeSessionIds.add(draft.sessionId);
    if (!this.driver) return;
    if (this.driver.capabilities.supportsDelete) {
      try {
        await this.driver.deleteSession(draft.sessionId, AbortSignal.timeout(timeoutMs));
        return;
      } catch {
        // Fall through to best-effort close if delete fails.
      }
    }
    if (this.driver.capabilities.supportsClose) {
      await this.driver.closeSession(draft.sessionId, AbortSignal.timeout(timeoutMs)).catch(() => undefined);
    }
  }

  private ensureCatalogProbed(cwd: string, signal?: AbortSignal): Promise<void> {
    if (!this.catalogProbeInflight) {
      this.catalogProbeInflight = this.runCatalogProbe(cwd).finally(() => {
        this.catalogProbeInflight = null;
      });
    }
    return awaitWithAbort(this.catalogProbeInflight, signal);
  }

  private async runCatalogProbe(cwd: string): Promise<void> {
    this.openingCount += 1;
    try {
      let created: { sessionId: string; setup: AcpSessionSetupResult };
      try {
        created = await this.driver.newSession(cwd, AbortSignal.timeout(30_000));
      } catch (err) {
        const domainErr = classifyAcpDomainError(err);
        if (domainErr.code === "auth_required") {
          this.authenticated = false;
          this.syncAgentDescriptor();
          throw new AapError("unauthenticated", domainErr.message);
        }
        throw acpErrorToAapError(err);
      }

      const probe: DraftSessionState = {
        sessionId: created.sessionId,
        cwd,
        setup: created.setup,
        configOptions: created.setup.configOptions ? [...created.setup.configOptions] : [],
        legacyModes: created.setup.modes ?? null,
        legacyModels: created.setup.models ?? null,
        commands: created.setup.availableCommands ? mapAcpCommands(created.setup.availableCommands) : [],
      };

      const buffered = this.preSetupUpdates.get(created.sessionId);
      if (buffered) {
        this.preSetupUpdates.delete(created.sessionId);
        for (const u of buffered) {
          this.applyUpdateToDraft(probe, u);
        }
      }

      this.activeProbeSession = probe;
      try {
        const initialSelections = mapAcpSelections(probe.configOptions, probe.legacyModes, probe.legacyModels);
        const needsSettle =
          this.probeSettleMs > 0 && (initialSelections.length === 0 || probe.commands.length === 0);
        if (needsSettle) {
          const waitMs =
            initialSelections.length === 0 ? Math.min(this.probeSettleMs * 4, 250) : this.probeSettleMs;
          await new Promise<void>((resolve) => {
            let done = false;
            const finish = () => {
              if (done) return;
              done = true;
              clearTimeout(timer);
              if (this.activeProbeNotify === onUpdate) this.activeProbeNotify = null;
              resolve();
            };
            const onUpdate = () => {
              const curSel = mapAcpSelections(probe.configOptions, probe.legacyModes, probe.legacyModels);
              if (curSel.length > 0 && probe.commands.length > 0) finish();
            };
            this.activeProbeNotify = onUpdate;
            const timer = setTimeout(finish, waitMs);
            timer.unref?.();
          });
        }
      } finally {
        if (this.activeProbeSession === probe) this.activeProbeSession = null;
        this.activeProbeNotify = null;
      }

      const selections = mapAcpSelections(probe.configOptions, probe.legacyModes, probe.legacyModels);
      this.recordObservedCatalog(selections, probe.commands, "new");

      if (this.driver.capabilities.supportsDelete) {
        await this.disposeDraftSession(probe, 5_000);
      } else if (!this.draftSession) {
        this.draftSession = probe;
      } else {
        await this.disposeDraftSession(probe, 3_000);
      }
    } finally {
      this.finishOpening();
    }
  }

  private finishOpening(): void {
    if (--this.openingCount === 0) this.preSetupUpdates.clear();
  }

  /** Some agents send configuration in a notification immediately after the RPC response. */
  private async waitForConfig(st: ManagedSessionState, ready: () => boolean, signal?: AbortSignal): Promise<void> {
    if (!this.probeSettleMs || ready()) return;
    let timer: ReturnType<typeof setTimeout>;
    const pending = new Promise<void>(resolve => {
      st.onConfigUpdate = () => { if (ready()) resolve(); };
      timer = setTimeout(resolve, Math.min(this.probeSettleMs * 4, 250));
    });
    try {
      await awaitWithAbort(pending, signal);
    } finally {
      clearTimeout(timer!);
      st.onConfigUpdate = undefined;
    }
  }

  private applySetupToSession(st: ManagedSessionState, setup: AcpSessionSetupResult): void {
    if (setup.configOptions) st.configOptions = [...setup.configOptions];
    if (setup.modes !== undefined) st.legacyModes = setup.modes ?? null;
    if (setup.models !== undefined) st.legacyModels = setup.models ?? null;
    const selections = mapAcpSelections(st.configOptions, st.legacyModes, st.legacyModels);
    const commands = setup.availableCommands ? mapAcpCommands(setup.availableCommands) : undefined;
    if (commands?.length) this.recordObservedCatalog([], commands, "existing");

    this.engine.updateSession(st.sessionId, (cur) => ({
      ...cur,
      ...(setup.title ? { title: setup.title } : {}),
      selections,
      ...(commands !== undefined ? { commands } : {}),
      capabilities: this.buildSessionCapabilities(st.running),
    }));
  }

  private setRunningState(st: ManagedSessionState, running: boolean): void {
    const nextStatus = running ? "running" : "idle";
    const cur = this.engine.getSession(st.sessionId);
    if (st.running === running && cur.status === nextStatus) {
      return;
    }
    st.running = running;
    this.engine.updateSession(st.sessionId, (current) => ({
      ...current,
      status: nextStatus,
      updated_at: new Date().toISOString(),
      capabilities: this.buildSessionCapabilities(running),
    }));
  }

  // ── Streaming Delta Batching (Coalesce Per-Token & Terminal Chunks) ────────────────────────────

  private deltaKey(sessionId: ID, turnId: ID, itemId: ID, slotId?: ID): string {
    return `${sessionId}\u0000${slotId ?? ""}\u0000${turnId}\u0000${itemId}`;
  }

  private getTurnItem(sessionId: ID, turnId: ID, itemId: ID, slotId?: ID): TimelineItem | undefined {
    const pending = this.pendingDeltas.get(this.deltaKey(sessionId, turnId, itemId, slotId));
    if (pending) return pending.item;
    return this.engine.getItem(sessionId, turnId, itemId, slotId);
  }

  private hasTurnItem(sessionId: ID, turnId: ID, itemId: ID, slotId?: ID): boolean {
    if (this.pendingDeltas.has(this.deltaKey(sessionId, turnId, itemId, slotId))) return true;
    return this.engine.hasItem(sessionId, turnId, itemId, slotId);
  }

  private hasPendingNonUserItems(sessionId: ID, turnId: ID, slotId?: ID): boolean {
    for (const entry of this.pendingDeltas.values()) {
      if (entry.sessionId === sessionId && entry.turnId === turnId && entry.slotId === slotId && entry.item.type !== "user") {
        return true;
      }
    }
    return false;
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => this.flushPendingDeltas(), STREAM_FLUSH_INTERVAL_MS);
    this.flushTimer.unref?.();
  }

  private queueDeltaItem(sessionId: ID, turnId: ID, item: TimelineItem, slotId?: ID): void {
    const key = this.deltaKey(sessionId, turnId, item.id, slotId);
    this.pendingDeltas.set(key, { sessionId, turnId, slotId, item });
    this.scheduleFlush();
  }

  private flushPendingDeltas(sessionId?: ID, slotId?: ID): void {
    if (sessionId === undefined && this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }

    if (this.pendingDeltas.size > 0) {
      for (const [key, entry] of [...this.pendingDeltas.entries()]) {
        if (sessionId !== undefined && entry.sessionId !== sessionId) continue;
        if (slotId !== undefined && entry.slotId !== slotId) continue;
        this.pendingDeltas.delete(key);
        if (!this.engine.hasSession(entry.sessionId)) continue;
        try {
          this.engine.upsertItem(
            entry.sessionId,
            entry.turnId,
            entry.item,
            entry.slotId ? { slotId: entry.slotId } : undefined,
          );
        } catch {
          // Turn or slot was reset/deleted before flush.
        }
      }
    }

    if (this.dirtyTerminals.size > 0) {
      for (const [key, entry] of [...this.dirtyTerminals.entries()]) {
        if (sessionId !== undefined && entry.sessionId !== sessionId) continue;
        const targetSlotId = entry.term.slotId ?? entry.fallbackSlotId;
        if (slotId !== undefined && targetSlotId !== slotId) continue;
        this.dirtyTerminals.delete(key);
        if (!this.engine.hasSession(entry.sessionId)) continue;
        const termOut = formatTerminalOutput(entry.term);
        if (termOut === undefined) continue;
        const targetToolId = entry.term.toolCallId ?? entry.terminalId;
        const targetTurnId =
          entry.term.turnId ??
          (targetSlotId ? entry.st.subagentTurns.get(targetSlotId)?.turnId : entry.st.activeTurn?.turnId);
        if (!targetTurnId) continue;
        const existing = this.engine.getItem(entry.sessionId, targetTurnId, targetToolId, targetSlotId);
        if (existing && existing.type === "tool") {
          try {
            this.engine.upsertItem(
              entry.sessionId,
              targetTurnId,
              {
                ...existing,
                output: termOut,
              },
              targetSlotId ? { slotId: targetSlotId } : undefined,
            );
          } catch {
            // Turn or slot was reset/deleted before flush.
          }
        }
      }
    }

    if (this.pendingDeltas.size === 0 && this.dirtyTerminals.size === 0 && this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private discardPendingDeltas(sessionId?: ID): void {
    if (sessionId === undefined) {
      this.pendingDeltas.clear();
      this.dirtyTerminals.clear();
    } else {
      for (const [key, entry] of this.pendingDeltas.entries()) {
        if (entry.sessionId === sessionId) this.pendingDeltas.delete(key);
      }
      for (const [key, entry] of this.dirtyTerminals.entries()) {
        if (entry.sessionId === sessionId) this.dirtyTerminals.delete(key);
      }
    }
    if (this.pendingDeltas.size === 0 && this.dirtyTerminals.size === 0 && this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private async ensureHydrated(sessionId: ID, signal?: AbortSignal): Promise<ManagedSessionState> {
    const st = this.managedSessions.get(sessionId) ?? this.ensureManagedSession(sessionId, {});
    if (st.hydrated) return st;
    if (signal?.aborted) {
      throw new AapError("cancelled", "Operation cancelled");
    }

    if (st.hydrating && st.hydrating.abort.signal.aborted) {
      await st.hydrating.promise;
      if (st.hydrated) return st;
      if (signal?.aborted) {
        throw new AapError("cancelled", "Operation cancelled");
      }
    }

    let task = st.hydrating;
    if (!task) {
      const abort = new AbortController();
      const createdTask: HydrationTask = { promise: Promise.resolve(), waiters: 0, abort };
      const runHydrate = async () => {
        const preservedUpdatedAt = this.engine.getSession(sessionId).updated_at;
        st.hydratingUpdatedAt = preservedUpdatedAt;
        this.engine.setLoadState(sessionId, { state: "loading" });
        if (st.everHydratedOnce || this.engine.getSnapshot(sessionId).turns.length > 0) {
          this.discardPendingDeltas(sessionId);
          this.engine.resetTimelineEpoch(sessionId, []);
          st.subagentTurns.clear();
          st.terminals.clear();
        }
        st.activeTurn = null;
        try {
          if (!st.cwdKnown && this.driver.capabilities.supportsList) {
            await this.discoverSessionCwd(sessionId, abort.signal);
          }
          let readRes: { setup: AcpSessionSetupResult; resumed: boolean };
          try {
            readRes = await this.driver.readSession(sessionId, this.effectiveDriverCwd(st), abort.signal);
          } catch (err) {
            if (
              err instanceof JsonRpcRemoteError &&
              err.code === -32002 &&
              (await this.discoverSessionCwd(sessionId, abort.signal))
            ) {
              readRes = await this.driver.readSession(sessionId, this.effectiveDriverCwd(st), abort.signal);
            } else {
              throw err;
            }
          }
          const { setup, resumed } = readRes;
          this.flushPendingDeltas(sessionId);
          // Finalize any open replay turn populated asynchronously by `session/update` notifications
          const replayTurn = st.activeTurn as ManagedTurnAccumulator | null;
          if (replayTurn) {
            const openTurn = this.engine.getTurn(sessionId, replayTurn.turnId);
            if (openTurn && openTurn.status === "running") {
              this.engine.upsertTurn(
                sessionId,
                {
                  ...openTurn,
                  status: "completed",
                  ended_at: preservedUpdatedAt,
                },
                { preserveUpdatedAt: true },
              );
            }
            if (replayTurn.sawUnstableIds) {
              st.sawUnstableReplayIds = true;
            }
            st.activeTurn = null;
          }
          this.applySetupToSession(st, setup);
          if (this.engine.getSession(sessionId).updated_at !== preservedUpdatedAt) {
            this.engine.updateSession(sessionId, (cur) => ({ ...cur, updated_at: preservedUpdatedAt }));
          }
          st.hydrated = true;
          st.resumed = resumed;
          st.everHydratedOnce = true;
          this.engine.setLoadState(sessionId, { state: "ready" });
        } catch (err) {
          const domainErr = classifyAcpDomainError(err);
          st.activeTurn = null;
          if (abort.signal.aborted || domainErr.code === "cancelled") {
            this.discardPendingDeltas(sessionId);
            if (this.engine.getSnapshot(sessionId).turns.length > 0) {
              this.engine.resetTimelineEpoch(sessionId, []);
              st.subagentTurns.clear();
              st.terminals.clear();
            }
            this.engine.setLoadState(sessionId, { state: "loading" });
            return;
          }
          if (domainErr.code === "auth_required") {
            this.authenticated = false;
            this.syncAgentDescriptor();
          }
          this.engine.setLoadState(sessionId, { state: "failed", error: domainErr });
        } finally {
          if (st.hydrating === createdTask) {
            st.hydrating = null;
            st.hydratingUpdatedAt = null;
          }
        }
      };
      st.hydrating = createdTask;
      createdTask.promise = runHydrate();
      task = createdTask;
    }

    const currentTask = task;
    currentTask.waiters += 1;

    if (!signal) {
      try {
        await currentTask.promise;
        return st;
      } finally {
        currentTask.waiters = Math.max(0, currentTask.waiters - 1);
      }
    }

    let settled = false;
    return await new Promise<ManagedSessionState>((resolve, reject) => {
      const cleanup = () => {
        signal.removeEventListener("abort", onAbort);
        if (!settled) {
          settled = true;
          currentTask.waiters = Math.max(0, currentTask.waiters - 1);
        }
      };
      const onAbort = () => {
        cleanup();
        if (currentTask.waiters === 0) {
          currentTask.abort.abort();
        }
        reject(new AapError("cancelled", "Operation cancelled"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      currentTask.promise.then(
        () => {
          if (settled) return;
          cleanup();
          resolve(st);
        },
        (err) => {
          if (settled) return;
          cleanup();
          reject(err);
        },
      );
    });
  }

  private async ensureResumed(st: ManagedSessionState, signal?: AbortSignal): Promise<void> {
    if (st.resumed) return;
    if (st.resumingPromise) {
      await st.resumingPromise;
      return;
    }
    const runResume = async () => {
      try {
        const setup = await this.driver.attachSession(st.sessionId, this.effectiveDriverCwd(st), signal);
        this.applySetupToSession(st, setup);
        st.resumed = true;
      } catch (err) {
        const aapErr = acpErrorToAapError(err);
        if (aapErr.code === "unauthenticated") {
          this.authenticated = false;
          this.syncAgentDescriptor();
        }
        throw aapErr;
      } finally {
        if (st.resumingPromise === pending) {
          st.resumingPromise = null;
        }
      }
    };
    const pending = runResume();
    st.resumingPromise = pending;
    await pending;
  }

  // ── Inbound ACP Notifications → AAP Whole-Item Upserts ─────────────────────────────────────────

  private handleSessionUpdateNotification(params: AcpSessionUpdateNotificationParams): void {
    if (!params || !params.sessionId || !params.update) return;

    // Determine whether this notification belongs to a child Subagent Slot
    const parentId = params.parentSessionId ?? this.subagentParentMap.get(params.sessionId);
    if (parentId && parentId !== params.sessionId) {
      this.subagentParentMap.set(params.sessionId, parentId);
      const parentSt = this.managedSessions.get(parentId);
      if (parentSt) {
        this.applyUpdateToTarget(parentSt, params.update, params.sessionId);
      }
      return;
    }

    const st = this.managedSessions.get(params.sessionId);
    if (!st) {
      if (this.activeProbeSession && this.activeProbeSession.sessionId === params.sessionId) {
        if (this.applyUpdateToDraft(this.activeProbeSession, params.update)) {
          this.activeProbeNotify?.();
        }
        return;
      }
      if (this.draftSession && this.draftSession.sessionId === params.sessionId) {
        this.applyUpdateToDraft(this.draftSession, params.update);
        return;
      }
      if (this.openingCount > 0 && isSetupRelevantUpdate(params.update)) {
        const list = this.preSetupUpdates.get(params.sessionId) ?? [];
        if (list.length < 64) {
          list.push(params.update);
          this.preSetupUpdates.set(params.sessionId, list);
        }
      }
      return;
    }
    this.applyUpdateToTarget(st, params.update, undefined);
  }

  private ensureTurnAccumulator(st: ManagedSessionState, slotId?: ID): ManagedTurnAccumulator {
    if (slotId) {
      let acc = st.subagentTurns.get(slotId);
      if (!acc) {
        // Ensure timeline slot exists first
        const now = new Date().toISOString();
        if (!this.engine.getSnapshot(st.sessionId).slots.some((s) => s.id === slotId)) {
          this.engine.upsertTimelineSlot(st.sessionId, {
            id: slotId,
            kind: "timeline",
            role: "subagent",
            title: `Subagent ${slotId}`,
            status: "running",
            capabilities: { interrupt: cap(true, true) },
            updated_at: now,
          });
        }
        const seq = this.engine.allocateTurnSeq(st.sessionId, slotId);
        const turnId = `turn_${slotId}_${seq}`;
        this.engine.upsertTurn(
          st.sessionId,
          {
            id: turnId,
            seq,
            status: "running",
            started_at: now,
            items: [],
          },
          { slotId },
        );
        acc = {
          turnId,
          slotId,
          pendingLiveUserEchoItemIds: [],
          echoedUserAcpIds: new Set(),
          activeMessageByAcpId: new Map(),
          activeThoughtByAcpId: new Map(),
          activeToolByAcpId: new Map(),
          sawUnstableIds: false,
        };
        st.subagentTurns.set(slotId, acc);
      }
      return acc;
    }

    if (!st.activeTurn) {
      const seq = this.engine.allocateTurnSeq(st.sessionId);
      const turnId = `turn_${seq}`;
      const isReplay = Boolean(st.hydrating);
      this.engine.upsertTurn(
        st.sessionId,
        {
          id: turnId,
          seq,
          status: isReplay ? "completed" : "running",
          started_at: isReplay && st.hydratingUpdatedAt ? st.hydratingUpdatedAt : new Date().toISOString(),
          items: [],
        },
        ...(isReplay ? [{ preserveUpdatedAt: true }] : []),
      );
      st.activeTurn = {
        turnId,
        pendingLiveUserEchoItemIds: [],
        echoedUserAcpIds: new Set(),
        activeMessageByAcpId: new Map(),
        activeThoughtByAcpId: new Map(),
        activeToolByAcpId: new Map(),
        sawUnstableIds: false,
      };
    }
    return st.activeTurn;
  }

  private applyUsageToSession(
    sessionId: ID,
    usage:
      | {
          used?: number;
          size?: number;
          cost?: { amount?: number; currency?: string };
          contextUsedTokens?: number;
          contextLimitTokens?: number;
          inputTokens?: number;
          outputTokens?: number;
          costUsd?: number;
        }
      | undefined,
  ): void {
    if (!usage) return;
    const ctxUsed = usage.contextUsedTokens ?? usage.used;
    const ctxLimit = usage.contextLimitTokens ?? usage.size;
    const costUsd =
      usage.costUsd ?? (usage.cost?.currency === "USD" || !usage.cost?.currency ? usage.cost?.amount : undefined);
    if (
      ctxUsed === undefined &&
      ctxLimit === undefined &&
      usage.inputTokens === undefined &&
      usage.outputTokens === undefined &&
      costUsd === undefined
    ) {
      return;
    }
    this.engine.updateSession(sessionId, (cur) => ({
      ...cur,
      usage: {
        ...(cur.usage ?? {}),
        ...(typeof ctxUsed === "number" && ctxUsed >= 0 ? { context_used_tokens: Math.trunc(ctxUsed) } : {}),
        ...(typeof ctxLimit === "number" && ctxLimit > 0 ? { context_limit_tokens: Math.trunc(ctxLimit) } : {}),
        ...(typeof usage.inputTokens === "number" && usage.inputTokens >= 0
          ? { input_tokens: Math.trunc(usage.inputTokens) }
          : {}),
        ...(typeof usage.outputTokens === "number" && usage.outputTokens >= 0
          ? { output_tokens: Math.trunc(usage.outputTokens) }
          : {}),
        ...(typeof costUsd === "number" && costUsd >= 0 ? { cost_usd: costUsd } : {}),
      },
    }));
  }

  private applyUpdateToTarget(st: ManagedSessionState, update: AcpSessionUpdate, slotId?: ID): void {
    switch (update.sessionUpdate) {
      case "user_message": {
        if (!slotId && st.hydrating && st.activeTurn) {
          const currentTurn = this.engine.getTurn(st.sessionId, st.activeTurn.turnId);
          const hasNonUser =
            this.hasPendingNonUserItems(st.sessionId, st.activeTurn.turnId) ||
            Boolean(currentTurn?.items.some((it) => it.type !== "user"));
          const distinctUserMsgId = Boolean(
            update.messageId &&
              st.activeTurn.activeUserItemId &&
              st.activeTurn.activeUserItemId !== update.messageId,
          );
          if (hasNonUser || distinctUserMsgId) {
            this.flushPendingDeltas(st.sessionId);
            const flushedTurn = this.engine.getTurn(st.sessionId, st.activeTurn.turnId);
            if (flushedTurn && flushedTurn.status === "running") {
              this.engine.upsertTurn(
                st.sessionId,
                {
                  ...flushedTurn,
                  status: "completed",
                  ended_at: st.hydratingUpdatedAt ?? new Date().toISOString(),
                },
                { preserveUpdatedAt: true },
              );
            }
            st.activeTurn = null;
          }
        }
        if (Array.isArray(update.content)) {
          for (const block of update.content) {
            this.applyUpdateToTarget(
              st,
              {
                sessionUpdate: "user_message_chunk",
                ...(update.messageId ? { messageId: update.messageId } : {}),
                content: block,
              },
              slotId,
            );
          }
        }
        break;
      }

      case "agent_message": {
        if (Array.isArray(update.content)) {
          for (const block of update.content) {
            this.applyUpdateToTarget(
              st,
              {
                sessionUpdate: "agent_message_chunk",
                ...(update.messageId ? { messageId: update.messageId } : {}),
                content: block,
              },
              slotId,
            );
          }
        }
        break;
      }

      case "agent_thought": {
        if (Array.isArray(update.content)) {
          for (const block of update.content) {
            this.applyUpdateToTarget(
              st,
              {
                sessionUpdate: "agent_thought_chunk",
                ...(update.messageId ? { messageId: update.messageId } : {}),
                content: block,
              },
              slotId,
            );
          }
        }
        break;
      }

      case "replay_complete": {
        this.flushPendingDeltas(st.sessionId);
        if (!slotId && st.activeTurn) {
          const openTurn = this.engine.getTurn(st.sessionId, st.activeTurn.turnId);
          if (openTurn && openTurn.status === "running") {
            const isReplay = Boolean(st.hydrating);
            this.engine.upsertTurn(
              st.sessionId,
              {
                ...openTurn,
                status: "completed",
                ended_at: isReplay && st.hydratingUpdatedAt ? st.hydratingUpdatedAt : new Date().toISOString(),
              },
              ...(isReplay ? [{ preserveUpdatedAt: true }] : []),
            );
          }
          if (st.activeTurn.sawUnstableIds) {
            st.sawUnstableReplayIds = true;
          }
          st.activeTurn = null;
        }
        break;
      }

      case "user_message_chunk": {
        const part = acpBlockToAapPart(update.content);
        if (!part) return;

        // If we are in a live turn (NOT replay) and already echoed the user message on `send` or `steer`,
        // swallow the duplicate echo and attach late-bound `stable_id` if ACP provided `messageId`.
        if (!slotId && !st.hydrating && st.activeTurn) {
          if (update.messageId && st.activeTurn.echoedUserAcpIds.has(update.messageId)) {
            return;
          }
          if (st.activeTurn.pendingLiveUserEchoItemIds.length > 0) {
            const targetEchoId = update.messageId
              ? st.activeTurn.pendingLiveUserEchoItemIds.shift()
              : st.activeTurn.pendingLiveUserEchoItemIds[0];
            const userItem = targetEchoId
              ? this.getTurnItem(st.sessionId, st.activeTurn.turnId, targetEchoId)
              : undefined;
            if (userItem && userItem.type === "user") {
              if (update.messageId) {
                st.activeTurn.echoedUserAcpIds.add(update.messageId);
                if (!userItem.stable_id) {
                  this.pendingDeltas.delete(this.deltaKey(st.sessionId, st.activeTurn.turnId, userItem.id));
                  this.engine.upsertItem(st.sessionId, st.activeTurn.turnId, {
                    ...userItem,
                    stable_id: update.messageId,
                  });
                }
              }
              return;
            }
          }
        }

        // During replay (or external user turn): start a fresh Turn if the current turn already has non-user items
        // OR if a distinct user `messageId` arrives.
        if (!slotId && st.activeTurn) {
          const currentTurn = this.engine.getTurn(st.sessionId, st.activeTurn.turnId);
          const hasNonUser =
            this.hasPendingNonUserItems(st.sessionId, st.activeTurn.turnId) ||
            Boolean(currentTurn?.items.some((it) => it.type !== "user"));
          const distinctUserMsgId = Boolean(
            update.messageId &&
              st.activeTurn.activeUserItemId &&
              st.activeTurn.activeUserItemId !== update.messageId,
          );
          if (hasNonUser || distinctUserMsgId) {
            this.flushPendingDeltas(st.sessionId);
            const flushedTurn = this.engine.getTurn(st.sessionId, st.activeTurn.turnId);
            if (flushedTurn && flushedTurn.status === "running") {
              const isReplay = Boolean(st.hydrating);
              this.engine.upsertTurn(
                st.sessionId,
                {
                  ...flushedTurn,
                  status: "completed",
                  ended_at: isReplay && st.hydratingUpdatedAt ? st.hydratingUpdatedAt : new Date().toISOString(),
                },
                ...(isReplay ? [{ preserveUpdatedAt: true }] : []),
              );
            }
            st.activeTurn = null;
          }
        }

        const acc = this.ensureTurnAccumulator(st, slotId);
        if (!update.messageId) acc.sawUnstableIds = true;
        const targetId = update.messageId ?? acc.activeUserItemId ?? `usr_${acc.turnId}`;
        acc.activeUserItemId = targetId;
        const existing = this.getTurnItem(st.sessionId, acc.turnId, targetId, slotId);

        if (existing && existing.type === "user") {
          const mergedParts = [...existing.parts];
          const last = mergedParts[mergedParts.length - 1];
          if (last?.type === "text" && part.type === "text") {
            mergedParts[mergedParts.length - 1] = { type: "text", text: last.text + part.text };
          } else {
            mergedParts.push(part);
          }
          this.queueDeltaItem(
            st.sessionId,
            acc.turnId,
            {
              ...existing,
              ...(update.messageId ? { stable_id: update.messageId } : {}),
              parts: mergedParts,
            },
            slotId,
          );
        } else {
          const seq = this.engine.allocateItemSeq(st.sessionId, acc.turnId, slotId);
          const uniqueId = pickUniqueTurnItemId(
            (id) => this.hasTurnItem(st.sessionId, acc.turnId, id, slotId),
            targetId,
            `usr_${acc.turnId}`,
            seq,
          );
          acc.activeUserItemId = uniqueId;
          this.queueDeltaItem(
            st.sessionId,
            acc.turnId,
            {
              id: uniqueId,
              ...(update.messageId ? { stable_id: update.messageId } : {}),
              seq,
              type: "user",
              parts: [part],
            },
            slotId,
          );
        }
        break;
      }

      case "agent_message_chunk": {
        const part = acpBlockToAapPart(update.content);
        if (!part) return;
        const acc = this.ensureTurnAccumulator(st, slotId);
        if (!update.messageId) acc.sawUnstableIds = true;

        let itemId = update.messageId
          ? acc.activeMessageByAcpId.get(update.messageId)
          : acc.activeMessageItemId;

        const existing = itemId ? this.getTurnItem(st.sessionId, acc.turnId, itemId, slotId) : undefined;

        if (existing && existing.type === "message") {
          const mergedParts = [...existing.parts];
          const last = mergedParts[mergedParts.length - 1];
          if (last?.type === "text" && part.type === "text") {
            mergedParts[mergedParts.length - 1] = { type: "text", text: last.text + part.text };
          } else {
            mergedParts.push(part);
          }
          this.queueDeltaItem(
            st.sessionId,
            acc.turnId,
            {
              ...existing,
              ...(update.messageId ? { stable_id: update.messageId } : {}),
              parts: mergedParts,
            },
            slotId,
          );
        } else {
          const seq = this.engine.allocateItemSeq(st.sessionId, acc.turnId, slotId);
          itemId = pickUniqueTurnItemId(
            (id) => this.hasTurnItem(st.sessionId, acc.turnId, id, slotId),
            update.messageId,
            `msg_${acc.turnId}`,
            seq,
          );
          if (update.messageId) acc.activeMessageByAcpId.set(update.messageId, itemId);
          acc.activeMessageItemId = itemId;
          this.queueDeltaItem(
            st.sessionId,
            acc.turnId,
            {
              id: itemId,
              ...(update.messageId ? { stable_id: update.messageId } : {}),
              seq,
              type: "message",
              parts: [part],
            },
            slotId,
          );
        }
        break;
      }

      case "agent_thought_chunk": {
        if (update.content.type !== "text") return;
        const acc = this.ensureTurnAccumulator(st, slotId);
        if (!update.messageId) acc.sawUnstableIds = true;

        let itemId = update.messageId
          ? acc.activeThoughtByAcpId.get(update.messageId)
          : acc.activeThoughtItemId;
        const existing = itemId ? this.getTurnItem(st.sessionId, acc.turnId, itemId, slotId) : undefined;

        if (existing && existing.type === "thinking") {
          this.queueDeltaItem(
            st.sessionId,
            acc.turnId,
            {
              ...existing,
              ...(update.messageId ? { stable_id: update.messageId } : {}),
              text: existing.text + update.content.text,
            },
            slotId,
          );
        } else {
          const seq = this.engine.allocateItemSeq(st.sessionId, acc.turnId, slotId);
          itemId = pickUniqueTurnItemId(
            (id) => this.hasTurnItem(st.sessionId, acc.turnId, id, slotId),
            update.messageId,
            `thk_${acc.turnId}`,
            seq,
          );
          if (update.messageId) acc.activeThoughtByAcpId.set(update.messageId, itemId);
          acc.activeThoughtItemId = itemId;
          this.queueDeltaItem(
            st.sessionId,
            acc.turnId,
            {
              id: itemId,
              ...(update.messageId ? { stable_id: update.messageId } : {}),
              seq,
              type: "thinking",
              text: update.content.text,
            },
            slotId,
          );
        }
        break;
      }

      case "tool_call":
      case "tool_call_update": {
        const acc = this.ensureTurnAccumulator(st, slotId);
        // Tool breaks consecutive text accumulation so subsequent reply text creates a fresh post-tool message item
        acc.activeMessageItemId = undefined;
        acc.activeThoughtItemId = undefined;

        const mappedToolId = acc.activeToolByAcpId.get(update.toolCallId) ?? update.toolCallId;
        const directExisting = this.getTurnItem(st.sessionId, acc.turnId, mappedToolId, slotId);
        const existingTool = directExisting?.type === "tool" ? directExisting : undefined;
        let toolItemId = mappedToolId;
        let seq: number;
        if (existingTool) {
          seq = existingTool.seq;
        } else {
          seq = this.engine.allocateItemSeq(st.sessionId, acc.turnId, slotId);
          toolItemId = pickUniqueTurnItemId(
            (id) => this.hasTurnItem(st.sessionId, acc.turnId, id, slotId),
            update.toolCallId,
            `tool_${acc.turnId}`,
            seq,
          );
          acc.activeToolByAcpId.set(update.toolCallId, toolItemId);
        }
        let nextTool = {
          ...mergeToolCallIntoItem(existingTool, update, seq),
          id: toolItemId,
        };

        // Link any referenced ACP terminalId to this toolCall so `terminal_update` streams into `ToolItem.output`
        const linkedTermIds: string[] = [];
        if (Array.isArray(update.content)) {
          for (const c of update.content) {
            if (c.type === "terminal" && c.terminalId) {
              linkedTermIds.push(c.terminalId);
            }
          }
        }
        if (linkedTermIds.length === 0 && st.terminals.has(update.toolCallId)) {
          linkedTermIds.push(update.toolCallId);
        }
        for (const tid of linkedTermIds) {
          let term = st.terminals.get(tid);
          if (!term) {
            term = { chunks: [] };
            st.terminals.set(tid, term);
          }
          term.toolCallId = toolItemId;
          term.turnId = acc.turnId;
          term.slotId = slotId;
          this.dirtyTerminals.delete(`${st.sessionId}\u0000${tid}`);
          if (nextTool.output === undefined) {
            const termOut = formatTerminalOutput(term);
            if (termOut !== undefined) {
              nextTool = { ...nextTool, output: termOut };
            }
          }
        }

        const isIncrementalToolProgress =
          existingTool !== undefined &&
          nextTool.status === existingTool.status &&
          (nextTool.status === "pending" || nextTool.status === "in_progress");
        if (isIncrementalToolProgress) {
          this.queueDeltaItem(st.sessionId, acc.turnId, nextTool, slotId);
        } else {
          this.pendingDeltas.delete(this.deltaKey(st.sessionId, acc.turnId, toolItemId, slotId));
          this.flushPendingDeltas(st.sessionId, slotId);
          this.engine.upsertItem(st.sessionId, acc.turnId, nextTool, { slotId });
        }
        break;
      }

      case "terminal_update": {
        if (!update.terminalId) return;
        let term = st.terminals.get(update.terminalId);
        if (!term) {
          term = { chunks: [] };
          st.terminals.set(update.terminalId, term);
        }
        const chunk = decodeTerminalOutput(update.output);
        if (chunk) {
          term.chunks.push(chunk);
        }
        if (update.exitStatus) {
          if (update.exitStatus.exitCode !== undefined) term.exitCode = update.exitStatus.exitCode;
          if (update.exitStatus.signal !== undefined) term.signal = update.exitStatus.signal;
        }

        const targetSlotId = term.slotId ?? slotId;
        this.dirtyTerminals.set(`${st.sessionId}\u0000${update.terminalId}`, {
          sessionId: st.sessionId,
          terminalId: update.terminalId,
          st,
          term,
          fallbackSlotId: slotId,
        });
        if (update.exitStatus) {
          this.flushPendingDeltas(st.sessionId, targetSlotId);
        } else {
          this.scheduleFlush();
        }
        break;
      }

      case "plan": {
        const planSlotId = "plan_default";
        this.engine.upsertChecklistSlot(
          st.sessionId,
          {
            id: planSlotId,
            kind: "checklist",
            role: "plan",
            title: "Execution Plan",
            status: "ready",
            updated_at: new Date().toISOString(),
          },
          mapAcpPlanEntries(update.entries),
        );
        break;
      }

      case "plan_update": {
        const plan = update.plan;
        const planId = plan.planId ?? plan.id ?? "plan_default";
        const now = new Date().toISOString();
        if (plan.type === "markdown") {
          this.engine.upsertDocumentSlot(
            st.sessionId,
            {
              id: planId,
              kind: "document",
              role: "plan",
              title: plan.title ?? "Plan",
              status: "ready",
              updated_at: now,
            },
            "text/markdown",
            plan.markdown ?? plan.content ?? "",
          );
        } else {
          this.engine.upsertChecklistSlot(
            st.sessionId,
            {
              id: planId,
              kind: "checklist",
              role: "plan",
              title: plan.title ?? "Plan",
              status: "ready",
              updated_at: now,
            },
            mapAcpPlanEntries(plan.entries),
          );
        }
        if (!slotId && st.activeTurn) {
          this.flushPendingDeltas(st.sessionId);
          const turn = this.engine.getTurn(st.sessionId, st.activeTurn.turnId);
          const refId = `slotref_${planId}`;
          if (turn && !turn.items.some((it) => it.id === refId)) {
            const seq = this.engine.allocateItemSeq(st.sessionId, st.activeTurn.turnId);
            this.engine.upsertItem(st.sessionId, st.activeTurn.turnId, {
              id: refId,
              seq,
              type: "slot_ref",
              slot_id: planId,
              role: "plan",
              title: plan.title ?? "Plan",
            });
          }
        }
        break;
      }

      case "plan_removed":
        this.engine.deleteSlot(st.sessionId, update.planId);
        break;

      case "config_option_update":
      case "current_mode_update":
      case "current_model_update": {
        if (update.sessionUpdate === "config_option_update") {
          st.configOptions = [...update.configOptions];
          st.configRevision = (st.configRevision ?? 0) + 1;
        } else {
          applyCurrentUpdate(st, update);
        }
        const selections = mapAcpSelections(st.configOptions, st.legacyModes, st.legacyModels);
        if (st.awaitingDefaults && selections.length > 0) {
          this.recordObservedCatalog(selections, undefined, "new");
          st.awaitingDefaults = false;
        }
        this.engine.updateSession(st.sessionId, (cur) => ({ ...cur, selections }));
        if (update.sessionUpdate === "config_option_update") st.onConfigUpdate?.();
        break;
      }

      case "available_commands_update": {
        const commands = mapAcpCommands(update.availableCommands);
        this.recordObservedCatalog([], commands, "existing");
        this.engine.updateSession(st.sessionId, (cur) => ({ ...cur, commands }));
        break;
      }

      case "usage_update": {
        this.applyUsageToSession(st.sessionId, update);
        break;
      }

      case "session_info_update": {
        if (update.title) {
          this.engine.updateSession(st.sessionId, (cur) => ({ ...cur, title: update.title! }));
        }
        break;
      }

      case "subagent_started":
      case "subagent_update":
      case "subagent_completed": {
        const subId = update.subagentSessionId ?? update.sessionId ?? update.childSessionId;
        if (!subId) break;
        this.subagentParentMap.set(subId, st.sessionId);
        const existingSlot = this.engine.getSnapshot(st.sessionId, 0).slots.find((s) => s.id === subId);
        let status: "running" | "completed" | "failed" | "cancelled";
        if (
          update.status === "running" ||
          update.status === "completed" ||
          update.status === "failed" ||
          update.status === "cancelled"
        ) {
          status = update.status;
        } else if (update.state && typeof update.state === "object") {
          const stVal = update.state.state ?? update.state.status;
          const stopVal = update.state.stopReason;
          if (stVal === "error" || stopVal === "error") status = "failed";
          else if (stopVal === "cancelled") status = "cancelled";
          else if (stVal === "idle" || stVal === "completed") status = "completed";
          else status = "running";
        } else if (update.sessionUpdate === "subagent_completed") {
          status = "completed";
        } else if (
          existingSlot &&
          (existingSlot.status === "running" ||
            existingSlot.status === "completed" ||
            existingSlot.status === "failed" ||
            existingSlot.status === "cancelled")
        ) {
          status = existingSlot.status;
        } else {
          status = "running";
        }
        const title =
          (typeof update.title === "string" && update.title.trim().length > 0 ? update.title : undefined) ??
          existingSlot?.title ??
          `Subagent ${subId}`;
        const summary = update.summary ?? existingSlot?.summary;
        const parentTurnId = st.activeTurn?.turnId ?? existingSlot?.parent_turn_id;
        const parentItemId = update.toolCallId ?? existingSlot?.parent_item_id;
        this.engine.upsertTimelineSlot(st.sessionId, {
          id: subId,
          kind: "timeline",
          role: "subagent",
          title,
          status,
          ...(summary ? { summary } : {}),
          ...(parentTurnId ? { parent_turn_id: parentTurnId } : {}),
          ...(parentItemId ? { parent_item_id: parentItemId } : {}),
          capabilities: {
            interrupt: cap(true, status === "running", status === "running" ? undefined : "not_running"),
          },
          updated_at:
            st.hydrating && st.hydratingUpdatedAt ? st.hydratingUpdatedAt : new Date().toISOString(),
        });

        if (status !== "running") {
          this.flushPendingDeltas(st.sessionId, subId);
          const subAcc = st.subagentTurns.get(subId);
          if (subAcc) {
            const subTurn = this.engine.getTurn(st.sessionId, subAcc.turnId, subId);
            if (subTurn && subTurn.status === "running") {
              this.engine.upsertTurn(
                st.sessionId,
                {
                  ...subTurn,
                  status: status === "failed" ? "error" : status === "cancelled" ? "interrupted" : "completed",
                  ended_at: new Date().toISOString(),
                },
                { slotId: subId },
              );
            }
            st.subagentTurns.delete(subId);
          }
        }
        break;
      }

      case "state_update": {
        const rawState = update.state ?? update.status;
        if (slotId) {
          if (rawState === "idle" || rawState === "completed" || rawState === "error") {
            this.flushPendingDeltas(st.sessionId, slotId);
            const subAcc = st.subagentTurns.get(slotId);
            if (subAcc) {
              const subTurn = this.engine.getTurn(st.sessionId, subAcc.turnId, slotId);
              if (subTurn && subTurn.status === "running") {
                this.engine.upsertTurn(
                  st.sessionId,
                  {
                    ...subTurn,
                    status: rawState === "error" ? "error" : update.stopReason === "cancelled" ? "interrupted" : "completed",
                    ended_at: new Date().toISOString(),
                  },
                  { slotId },
                );
              }
              st.subagentTurns.delete(slotId);
            }
          }
          return;
        }

        if (update.usage) {
          this.applyUsageToSession(st.sessionId, update.usage);
        }

        if (rawState === "idle" || rawState === "error") {
          const normalizedError = normalizeStateUpdateError(update.error);
          this.finishForegroundTurn(st, {
            stopReason: update.stopReason,
            error:
              normalizedError ??
              (rawState === "error" || update.stopReason === "error"
                ? { code: "provider_error", message: "Turn failed", retryable: true }
                : undefined),
          });
        } else if (rawState === "running" && !st.running) {
          this.setRunningState(st, true);
        }
        break;
      }
    }
  }

  private finishForegroundTurn(
    st: ManagedSessionState,
    outcome: { stopReason?: string; error?: { code: string; message: string; retryable: boolean } },
  ): void {
    this.flushPendingDeltas(st.sessionId);
    if (st.activeTurn) {
      const turn = this.engine.getTurn(st.sessionId, st.activeTurn.turnId);
      if (turn && turn.status === "running") {
        const finalStatus = outcome.error
          ? "error"
          : outcome.stopReason === "cancelled"
            ? "interrupted"
            : "completed";
        this.engine.upsertTurn(st.sessionId, {
          ...turn,
          status: finalStatus,
          ended_at: new Date().toISOString(),
          ...(outcome.error ? { error: outcome.error } : {}),
        });
      }
      st.activeTurn = null;
    }

    this.setRunningState(st, false);

    // Automatically dispatch next queued message if session did not error or get cancelled
    if (!outcome.error && outcome.stopReason !== "cancelled") {
      void this.drainQueue(st);
    }
  }

  private async drainQueue(st: ManagedSessionState): Promise<void> {
    if (st.running) return;
    const queued = this.engine.getQueued(st.sessionId);
    if (queued.length === 0) return;
    const [next, ...rest] = queued;
    this.engine.setQueued(st.sessionId, rest);
    if (!next) return;
    try {
      await this.dispatchNewForegroundTurn(st, {
        client_msg_id: next.client_msg_id,
        parts: next.parts,
        command: next.command,
      });
    } catch {
      this.engine.setQueued(st.sessionId, [next, ...this.engine.getQueued(st.sessionId)]);
    }
  }

  // ── Reverse ACP Requests (`session/request_permission`, `elicitation/create`) → AAP Interactions ──

  private async handleReverseRequest(
    method: string,
    rawParams: unknown,
    ctx: AcpReverseRequestContext,
  ): Promise<unknown> {
    if (method === "session/request_permission") {
      const params = rawParams as AcpRequestPermissionParams;
      const parentId = this.subagentParentMap.get(params.sessionId);
      const targetSessionId = parentId ?? params.sessionId;
      const slotId = parentId ? params.sessionId : undefined;
      const st = this.managedSessions.get(targetSessionId);
      if (!st) {
        return { outcome: { outcome: "cancelled" } };
      }

      this.flushPendingDeltas(targetSessionId);
      const interactionId = `int_${randomUUID()}`;
      const interaction = mapPermissionRequestToInteraction(interactionId, params, {
        slotId,
        turnId: slotId ? st.subagentTurns.get(slotId)?.turnId : st.activeTurn?.turnId,
      });

      return new Promise<unknown>((resolve) => {
        const onAbort = () => {
          if (this.pendingInteractions.delete(interactionId)) {
            try {
              this.engine.closeInteraction(targetSessionId, interactionId);
            } catch {
              // Already closed
            }
            resolve({ outcome: { outcome: "cancelled" } });
          }
        };
        ctx.signal.addEventListener("abort", onAbort, { once: true });

        this.pendingInteractions.set(interactionId, {
          sessionId: targetSessionId,
          kind: "permission",
          resolveRpc: (res) => {
            ctx.signal.removeEventListener("abort", onAbort);
            resolve(res);
          },
        });
        this.engine.putInteraction(targetSessionId, interaction);
      });
    }

    if (method === "elicitation/create") {
      const params = rawParams as AcpElicitationParams;
      const rawSid = params.sessionId ?? [...this.managedSessions.keys()][0];
      if (!rawSid) {
        return { action: "cancel" };
      }
      const parentId = this.subagentParentMap.get(rawSid);
      const targetSessionId = parentId ?? rawSid;
      const slotId = parentId ? rawSid : undefined;
      const st = this.managedSessions.get(targetSessionId);
      if (!st) {
        return { action: "cancel" };
      }

      this.flushPendingDeltas(targetSessionId);
      const interactionId = params.elicitationId ?? `elic_${randomUUID()}`;
      const interaction = mapElicitationToInteraction(interactionId, params, {
        slotId,
        turnId: slotId ? st.subagentTurns.get(slotId)?.turnId : st.activeTurn?.turnId,
      });

      return new Promise<unknown>((resolve) => {
        const onAbort = () => {
          if (this.pendingInteractions.delete(interactionId)) {
            try {
              this.engine.closeInteraction(targetSessionId, interactionId);
            } catch {
              // Already closed
            }
            resolve({ action: "cancel" });
          }
        };
        ctx.signal.addEventListener("abort", onAbort, { once: true });

        this.pendingInteractions.set(interactionId, {
          sessionId: targetSessionId,
          kind: "elicitation",
          ...(params.requestedSchema ? { requestedSchema: params.requestedSchema } : {}),
          resolveRpc: (res) => {
            ctx.signal.removeEventListener("abort", onAbort);
            resolve(res);
          },
        });
        this.engine.putInteraction(targetSessionId, interaction);
      });
    }

    if (method === "fs/read_text_file") {
      return this.handleFsReadTextFile(rawParams as AcpFsReadTextFileParams | null | undefined, ctx);
    }

    throw new JsonRpcRemoteError({
      code: -32601,
      message: `Unsupported reverse request method: ${method}`,
    });
  }

  private async handleFsReadTextFile(
    params: AcpFsReadTextFileParams | null | undefined,
    ctx: AcpReverseRequestContext,
  ): Promise<{ content: string }> {
    if (!params || typeof params !== "object") {
      throw new JsonRpcRemoteError({ code: -32602, message: "fs/read_text_file requires params object" });
    }
    const rawPath = params.path;
    if (typeof rawPath !== "string" || rawPath.trim().length === 0 || rawPath.includes("\0")) {
      throw new JsonRpcRemoteError({ code: -32602, message: "fs/read_text_file requires a valid non-empty path" });
    }

    const line = params.line;
    if (line !== undefined && line !== null && (!Number.isInteger(line) || line < 1)) {
      throw new JsonRpcRemoteError({ code: -32602, message: "fs/read_text_file `line` must be a 1-based positive integer" });
    }
    const limit = params.limit;
    if (limit !== undefined && limit !== null && (!Number.isInteger(limit) || limit < 1)) {
      throw new JsonRpcRemoteError({ code: -32602, message: "fs/read_text_file `limit` must be a positive integer" });
    }

    let targetPath = rawPath;
    if (!path.isAbsolute(targetPath)) {
      const parentId = params.sessionId ? this.subagentParentMap.get(params.sessionId) : undefined;
      const targetSid = parentId ?? params.sessionId;
      const baseCwd = (targetSid ? this.managedSessions.get(targetSid)?.cwd : undefined) ?? this.defaultCwd;
      if (!baseCwd) {
        throw new JsonRpcRemoteError({
          code: -32602,
          message: "fs/read_text_file requires an absolute path when no session cwd is available",
        });
      }
      targetPath = path.resolve(baseCwd, targetPath);
    }

    let fileStat;
    try {
      fileStat = await stat(targetPath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new JsonRpcRemoteError({ code: -32000, message: `Unable to stat file: ${msg}` });
    }

    if (!fileStat.isFile()) {
      throw new JsonRpcRemoteError({ code: -32000, message: `Path is not a regular file: ${targetPath}` });
    }
    if (fileStat.size > MAX_FS_READ_TEXT_FILE_BYTES) {
      throw new JsonRpcRemoteError({
        code: -32000,
        message: `File exceeds ${MAX_FS_READ_TEXT_FILE_BYTES} byte read limit (${fileStat.size} bytes)`,
      });
    }

    let text: string;
    try {
      text = await readFile(targetPath, { encoding: "utf8", signal: ctx.signal });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new JsonRpcRemoteError({ code: -32000, message: `Unable to read file: ${msg}` });
    }

    if (line != null || limit != null) {
      const lines = text.split("\n");
      const startIndex = (line ?? 1) - 1;
      const sliced = limit != null ? lines.slice(startIndex, startIndex + limit) : lines.slice(startIndex);
      return { content: sliced.join("\n") };
    }
    return { content: text };
  }

  // ── AapHandler Implementation ──────────────────────────────────────────────────────────────────

  async getAgents(_params: Record<string, never>, _ctx: CallOptions): Promise<{ agents: AgentDescriptor[] }> {
    return { agents: this.engine.getAgents() };
  }

  watchAgents(_params: Record<string, never>, ctx: CallOptions): AsyncIterable<AgentsWatchEvent> {
    return this.engine.watchAgents(ctx.signal);
  }

  async authenticate(
    params: { agent?: string; method_id: string; input?: Record<string, string> },
    ctx: CallOptions,
  ): Promise<AuthenticateResult> {
    await this.driver.authenticate(params.method_id, ctx.signal);
    this.authenticated = true;
    this.catalogObserved = false;
    this.observedSelections = [];
    this.observedCommands = [];
    if (this.draftSession) {
      const stale = this.draftSession;
      this.draftSession = null;
      await this.disposeDraftSession(stale, 2_000);
    }
    this.syncAgentDescriptor();
    return { status: "authenticated" };
  }

  async inspectContext(params: InspectContextRequest, ctx: CallOptions): Promise<InspectContextResponse> {
    const cwd = params.cwd ? tryCanonicalizeCwd(params.cwd) : this.defaultCwd;
    if (!this.catalogObserved) {
      await this.ensureCatalogProbed(cwd, ctx.signal);
    }

    let baseSelections = this.observedSelections;
    let baseCommands = this.observedCommands;
    if (this.draftSession && sameCwd(this.draftSession.cwd, cwd)) {
      const draftSelections = mapAcpSelections(
        this.draftSession.configOptions,
        this.draftSession.legacyModes,
        this.draftSession.legacyModels,
      );
      if (draftSelections.length > 0) baseSelections = draftSelections;
      if (this.draftSession.commands.length > 0) baseCommands = this.draftSession.commands;
    }

    return {
      agent: {
        id: this.agentId,
        title: this.agentTitle ?? this.driver.agentInfo.title ?? this.driver.agentInfo.name,
        version: this.driver.agentInfo.version,
      },
      ...(params.cwd ? { cwd: params.cwd } : {}),
      capabilities: this.buildSessionCapabilities(false),
      selections: applyDraftSelections(baseSelections, params.draft_selections),
      commands: cloneCommands(baseCommands),
    };
  }

  async getSessions(
    params: { agent?: string; cwd?: string; cursor?: string; limit?: number; summary_only?: boolean },
    ctx: CallOptions,
  ): Promise<{ sessions: Session[]; next_cursor?: string }> {
    const filterCwd = params.cwd ? tryCanonicalizeCwd(params.cwd) : undefined;
    let nextCursor: string | undefined;
    if (this.driver.capabilities.supportsList) {
      try {
        let listed = await this.driver.listSessions(
          {
            ...(filterCwd ? { cwd: filterCwd } : {}),
            ...(params.cursor ? { cursor: params.cursor } : {}),
          },
          ctx.signal,
        );
        // On Windows, agents that key transcripts by raw cwd string (e.g. drive-letter case or slash style)
        // can return 0 rows for a canonicalized cwd filter; fall back once to an unscoped list so local
        // case-insensitive `sameCwd` filtering in `engine.listSessions` still finds them.
        if (filterCwd && !params.cursor && listed.sessions.length === 0 && isWindowsStylePath(filterCwd)) {
          listed = await this.driver.listSessions({}, ctx.signal);
        }
        nextCursor = listed.nextCursor;
        for (const entry of listed.sessions) {
          if (entry.sessionId === this.draftSession?.sessionId) continue;
          if (entry.sessionId === this.activeProbeSession?.sessionId) continue;
          if (this.hiddenProbeSessionIds.has(entry.sessionId)) continue;
          this.ensureManagedSession(entry.sessionId, {
            cwd: entry.cwd,
            nativeCwd: entry.cwd,
            title: entry.title ?? undefined,
            createdAt: entry.createdAt,
            updatedAt: entry.updatedAt,
          });
        }
      } catch (err) {
        const domainErr = classifyAcpDomainError(err);
        if (domainErr.code === "auth_required") {
          this.authenticated = false;
          this.syncAgentDescriptor();
          throw new AapError("unauthenticated", domainErr.message);
        }
        throw acpErrorToAapError(err);
      }
    }
    return {
      sessions: this.engine.listSessions({
        agent: params.agent,
        cwd: filterCwd,
        limit: params.limit,
        ...(params.summary_only !== undefined ? { summaryOnly: params.summary_only } : {}),
      }),
      ...(nextCursor ? { next_cursor: nextCursor } : {}),
    };
  }

  watchSessions(
    params: { agent?: string; cwd?: string; summary_only?: boolean },
    ctx: CallOptions,
  ): AsyncIterable<SessionsWatchEvent> {
    return this.engine.watchSessions(
      {
        agent: params.agent,
        cwd: params.cwd ? tryCanonicalizeCwd(params.cwd) : undefined,
        ...(params.summary_only !== undefined ? { summaryOnly: params.summary_only } : {}),
      },
      ctx.signal,
    );
  }

  async getSession(params: { session_id: ID }, _ctx: CallOptions): Promise<{ session: Session }> {
    return { session: this.engine.getSession(params.session_id) };
  }

  async createSession(params: CreateSessionRequest, ctx: CallOptions): Promise<CreateSessionResponse> {
    const cwd = params.cwd ? tryCanonicalizeCwd(params.cwd) : this.defaultCwd;
    if (this.catalogProbeInflight && !this.driver.capabilities.supportsDelete) {
      await awaitWithAbort(this.catalogProbeInflight.catch(() => undefined), ctx.signal);
    }

    let sessionId: string;
    let setup: AcpSessionSetupResult;
    let adoptedDraft: DraftSessionState | null = null;
    let buffered: AcpSessionUpdate[] = [];
    if (this.draftSession && sameCwd(this.draftSession.cwd, cwd)) {
      adoptedDraft = this.draftSession;
      this.draftSession = null;
      sessionId = adoptedDraft.sessionId;
      setup = {
        ...adoptedDraft.setup,
        configOptions: adoptedDraft.configOptions,
        modes: adoptedDraft.legacyModes,
        models: adoptedDraft.legacyModels,
      };
    } else {
      this.openingCount++;
      try {
        const created = await this.driver.newSession(cwd, ctx.signal);
        sessionId = created.sessionId;
        setup = created.setup;
        buffered = this.preSetupUpdates.get(sessionId) ?? [];
        this.preSetupUpdates.delete(sessionId);
      } catch (err) {
        const domainErr = classifyAcpDomainError(err);
        if (domainErr.code === "auth_required") {
          this.authenticated = false;
          this.syncAgentDescriptor();
          throw new AapError("unauthenticated", domainErr.message);
        }
        throw acpErrorToAapError(err);
      } finally {
        this.finishOpening();
      }
    }

    const st = this.ensureManagedSession(sessionId, {
      cwd,
      title: params.title ?? setup.title ?? undefined,
      hydrated: true,
    });
    this.applySetupToSession(st, setup);
    for (const update of buffered) this.applyUpdateToTarget(st, update, undefined);
    if (adoptedDraft && adoptedDraft.commands.length > 0 && !setup.availableCommands) {
      this.engine.updateSession(sessionId, (cur) => ({
        ...cur,
        commands: cloneCommands(adoptedDraft!.commands),
      }));
    }
    this.engine.setLoadState(sessionId, { state: "ready" });

    const requested = Object.keys(params.selections ?? {});
    if (requested.length) {
      await this.waitForConfig(st, () => {
        const options = this.engine.getSession(sessionId).selections;
        return requested.every(id => options.some(s => s.id === id));
      }, ctx.signal);
    }
    const defaults = this.engine.getSession(sessionId);
    st.awaitingDefaults = defaults.selections.length === 0;
    if (!st.awaitingDefaults) this.recordObservedCatalog(defaults.selections, defaults.commands, "new");
    if (params.selections && requested.length) {
      await this.applySelections(st, params.selections, ctx, true);
    }

    let sendResult: SendResult | undefined;
    if (params.initial_send) {
      sendResult = await this.send(
        {
          session_id: sessionId,
          client_msg_id: params.initial_send.client_msg_id,
          parts: params.initial_send.parts,
          command: params.initial_send.command,
          delivery: params.initial_send.delivery,
        },
        ctx,
      );
    }

    return {
      session: this.engine.getSession(sessionId),
      ...(sendResult ? { send_result: sendResult } : {}),
    };
  }

  async renameSession(params: { session_id: ID; title: string }, ctx: CallOptions): Promise<{ session: Session }> {
    await this.driver.renameSession(params.session_id, params.title, ctx.signal);
    const updated = this.engine.updateSession(params.session_id, (cur) => ({
      ...cur,
      title: params.title,
      updated_at: new Date().toISOString(),
    }));
    return { session: updated };
  }

  async deleteSession(params: { session_id: ID }, ctx: CallOptions): Promise<{ ok: true }> {
    await this.driver.deleteSession(params.session_id, ctx.signal);
    this.discardPendingDeltas(params.session_id);
    this.managedSessions.delete(params.session_id);
    if (this.engine.hasSession(params.session_id)) {
      this.engine.deleteSession(params.session_id);
    }
    return { ok: true };
  }

  async forkSession(
    params: { session_id: ID; upto_turn_id?: ID; title?: string },
    ctx: CallOptions,
  ): Promise<{ session: Session }> {
    const st = await this.ensureHydrated(params.session_id, ctx.signal);
    let forked: { sessionId: string; setup: AcpSessionSetupResult };
    try {
      forked = await this.driver.forkSession(params.session_id, this.effectiveDriverCwd(st), ctx.signal);
    } catch (err) {
      if (
        err instanceof JsonRpcRemoteError &&
        err.code === -32002 &&
        (await this.discoverSessionCwd(params.session_id, ctx.signal))
      ) {
        forked = await this.driver.forkSession(params.session_id, this.effectiveDriverCwd(st), ctx.signal);
      } else {
        throw acpErrorToAapError(err);
      }
    }
    const newSt = this.ensureManagedSession(forked.sessionId, {
      cwd: st.cwd,
      nativeCwd: this.effectiveDriverCwd(st),
      title: params.title ?? forked.setup.title ?? `${this.engine.getSession(params.session_id).title} (Fork)`,
      hydrated: false,
    });
    this.applySetupToSession(newSt, forked.setup);
    const updated = this.engine.updateSession(forked.sessionId, (cur) => ({
      ...cur,
      forked_from: {
        session_id: params.session_id,
        ...(params.upto_turn_id ? { turn_id: params.upto_turn_id } : {}),
      },
    }));
    return { session: updated };
  }

  async rewindSession(
    _params: { session_id: ID; after_turn_id: ID | null; mode?: "conversation" | "files" | "both" },
    _ctx: CallOptions,
  ): Promise<{ epoch: string }> {
    throw new AapError("unsupported_capability", "ACP does not natively support `rewind`");
  }

  async runSessionAction(
    params: { session_id: ID; action_id: string; input?: string },
    ctx: CallOptions,
  ): Promise<RunSessionActionResponse> {
    if (params.action_id !== "reload") {
      throw new AapError("unsupported_capability", `Unknown session action: ${params.action_id}`);
    }
    const st = this.managedSessions.get(params.session_id);
    if (!st) {
      throw new AapError("not_found", `Session not found: ${params.session_id}`);
    }
    const assertIdle = () => {
      const cur = this.engine.getSession(st.sessionId);
      if (st.running || cur.status === "running" || cur.status === "waiting_interaction") {
        throw new AapError("busy", "Wait for the running turn to finish before reloading");
      }
    };
    assertIdle();
    if (st.hydrating) {
      st.hydrating.abort.abort();
      await st.hydrating.promise.catch(() => undefined);
      assertIdle();
    }
    for (const slot of this.engine.getSnapshot(st.sessionId, 0).slots) {
      this.engine.deleteSlot(st.sessionId, slot.id);
    }
    this.discardPendingDeltas(st.sessionId);
    st.hydrated = false;
    st.resumed = false;
    st.activeTurn = null;
    st.subagentTurns.clear();
    st.terminals.clear();
    this.engine.resetTimelineEpoch(st.sessionId, []);
    await this.ensureHydrated(st.sessionId, ctx.signal);
    return { session: this.engine.getSession(st.sessionId) };
  }

  async getSnapshot(
    params: { session_id: ID; max_turns?: number; include_commands?: boolean; slot_kinds?: SlotKind[] },
    ctx: CallOptions,
  ): Promise<Snapshot> {
    await this.ensureHydrated(params.session_id, ctx.signal);
    this.flushPendingDeltas(params.session_id);
    return this.engine.getSnapshot(params.session_id, params.max_turns, {
      ...(params.include_commands !== undefined ? { includeCommands: params.include_commands } : {}),
      ...(params.slot_kinds !== undefined ? { slotKinds: params.slot_kinds } : {}),
    });
  }

  async getTimeline(
    params: { session_id: ID; slot_id?: ID; epoch?: string; before_turn_seq?: number; max_turns: number },
    ctx: CallOptions,
  ): Promise<TimelineSlice> {
    await this.ensureHydrated(params.session_id, ctx.signal);
    this.flushPendingDeltas(params.session_id, params.slot_id);
    return this.engine.getTimeline(params);
  }

  async *watchSession(
    params: { session_id: ID; max_turns?: number; include_commands?: boolean; slot_kinds?: SlotKind[] },
    ctx: CallOptions,
  ): AsyncIterable<WatchEvent> {
    await this.ensureHydrated(params.session_id, ctx.signal);
    this.flushPendingDeltas(params.session_id);
    yield* this.engine.watchSession(params.session_id, params.max_turns, ctx.signal, {
      ...(params.include_commands !== undefined ? { includeCommands: params.include_commands } : {}),
      ...(params.slot_kinds !== undefined ? { slotKinds: params.slot_kinds } : {}),
    });
  }

  private async dispatchNewForegroundTurn(
    st: ManagedSessionState,
    input: {
      client_msg_id?: string;
      parts: ContentPart[];
      command?: CommandInvocation;
    },
    signal?: AbortSignal,
  ): Promise<{ turn_id: ID; item_id: ID }> {
    if (this.driver.capabilities.supportsAuthStatus && this.driver.getAuthStatus && !this.authenticated) {
      try {
        const authStatus = await this.driver.getAuthStatus(signal);
        if (authStatus) {
          this.handleAuthStatusNotification(authStatus);
        }
      } catch {
        // keep last known auth state
      }
      if (!this.authenticated) {
        throw new AapError("unauthenticated", "Authentication required. Please sign in first.");
      }
    }
    await this.ensureResumed(st, signal);

    const blocks = await aapPartsToAcpPrompt(input.parts, input.command, {
      inlineImageBytes: this.driver.capabilities.supportsImage,
      inlineAudioBytes: this.driver.capabilities.supportsAudio,
    });

    const turnSeq = this.engine.allocateTurnSeq(st.sessionId);
    const turnId = `turn_${turnSeq}`;
    const itemId = `usr_${turnId}_0`;
    const now = new Date().toISOString();

    const userItem: TimelineItem = {
      id: itemId,
      seq: 0,
      type: "user",
      ...(input.client_msg_id ? { client_msg_id: input.client_msg_id } : {}),
      ...(input.command ? { command: input.command } : {}),
      parts: input.parts,
    };

    st.activeTurn = {
      turnId,
      activeUserItemId: itemId,
      pendingLiveUserEchoItemIds: [itemId],
      echoedUserAcpIds: new Set(),
      activeMessageByAcpId: new Map(),
      activeThoughtByAcpId: new Map(),
      activeToolByAcpId: new Map(),
      sawUnstableIds: false,
    };
    this.setRunningState(st, true);

    this.engine.upsertTurn(st.sessionId, {
      id: turnId,
      seq: turnSeq,
      status: "running",
      started_at: now,
      items: [userItem],
    });

    try {
      const submission = await this.driver.submitPrompt(st.sessionId, blocks, {
        idempotencyKey: input.client_msg_id,
      });

      if (submission.mode === "v2_async") {
        // Attach late-bound native `messageId` onto `stable_id` without renaming `item.id`!
        if (submission.acceptedMessageId) {
          if (st.activeTurn?.turnId === turnId) {
            st.activeTurn.echoedUserAcpIds.add(submission.acceptedMessageId);
            const idx = st.activeTurn.pendingLiveUserEchoItemIds.indexOf(itemId);
            if (idx !== -1) st.activeTurn.pendingLiveUserEchoItemIds.splice(idx, 1);
          }
          this.engine.upsertItem(st.sessionId, turnId, {
            ...userItem,
            stable_id: submission.acceptedMessageId,
          });
        }
      } else {
        // ACP v1: `completion` resolves when the turn ends
        void submission.completion.then(
          async (res) => {
            if (res.usage) {
              this.engine.updateSession(st.sessionId, (cur) => ({
                ...cur,
                usage: {
                  ...(cur.usage ?? {}),
                  ...(typeof res.usage!.inputTokens === "number" && res.usage!.inputTokens >= 0
                    ? { input_tokens: Math.trunc(res.usage!.inputTokens) }
                    : {}),
                  ...(typeof res.usage!.outputTokens === "number" && res.usage!.outputTokens >= 0
                    ? { output_tokens: Math.trunc(res.usage!.outputTokens) }
                    : {}),
                  ...(typeof res.usage!.costUsd === "number" && res.usage!.costUsd >= 0
                    ? { cost_usd: res.usage!.costUsd }
                    : {}),
                },
              }));
            }
            const metaErrRaw = res._meta?.["codebuddy.ai/error"] ?? res._meta?.error;
            const metaErrObj =
              metaErrRaw && typeof metaErrRaw === "object" && !Array.isArray(metaErrRaw)
                ? (metaErrRaw as Record<string, unknown>)
                : undefined;
            if (res.stopReason === "error" || metaErrObj) {
              const rawCode = typeof metaErrObj?.code === "string" ? metaErrObj.code : "turn_error";
              const rawMsg =
                typeof metaErrObj?.message === "string" && metaErrObj.message.trim()
                  ? metaErrObj.message.trim()
                  : "Agent turn failed";
              const isAuthErr = /auth|unauthenticated|login|sign.?in/iu.test(`${rawCode} ${rawMsg}`);
              if (isAuthErr) {
                this.authenticated = false;
                this.syncAgentDescriptor();
              }
              this.finishForegroundTurn(st, {
                stopReason: res.stopReason,
                error: {
                  code: isAuthErr ? "auth_required" : rawCode,
                  message: rawMsg,
                  retryable: !isAuthErr,
                },
              });
              return;
            }
            // Some ACP v1 bridges (e.g. CodeBuddy) collapse unauthenticated errors into `{ stopReason: "end_turn" }`
            // with zero assistant items. Re-check `auth/status` before marking an empty turn completed.
            if (
              res.stopReason !== "cancelled" &&
              this.driver.capabilities.supportsAuthStatus &&
              this.driver.getAuthStatus
            ) {
              this.flushPendingDeltas(st.sessionId);
              const curTurn = this.engine.getTurn(st.sessionId, turnId);
              const hasNonUserOutput = Boolean(curTurn?.items.some((item) => item.type !== "user"));
              if (!hasNonUserOutput) {
                try {
                  const authStatus = await this.driver.getAuthStatus();
                  if (authStatus) {
                    this.handleAuthStatusNotification(authStatus);
                  }
                  if (!this.authenticated) {
                    this.finishForegroundTurn(st, {
                      stopReason: "error",
                      error: {
                        code: "auth_required",
                        message: "Authentication required. Please sign in first.",
                        retryable: false,
                      },
                    });
                    return;
                  }
                } catch {
                  // Ignore probe failure and fall through to normal turn completion.
                }
              }
            }
            this.finishForegroundTurn(st, { stopReason: res.stopReason });
          },
          (err) => {
            this.finishForegroundTurn(st, { error: classifyAcpDomainError(err) });
          },
        );
      }
    } catch (err) {
      this.finishForegroundTurn(st, { error: classifyAcpDomainError(err) });
      throw acpErrorToAapError(err);
    }

    return { turn_id: turnId, item_id: itemId };
  }

  async send(
    params: {
      session_id: ID;
      slot_id?: ID;
      client_msg_id: string;
      parts: ContentPart[];
      command?: CommandInvocation;
      delivery?: "auto" | "steer" | "queue";
    },
    ctx: CallOptions,
  ): Promise<SendResult> {
    if (params.slot_id) {
      throw new AapError("unsupported_capability", "Direct send to child subagent slot is not supported by ACP");
    }

    const st = await this.ensureHydrated(params.session_id, ctx.signal);
    return this.engine.deduplicateSend(params.session_id, params.client_msg_id, async () => {
      const delivery = params.delivery ?? "auto";

      if (!st.running) {
        if (delivery === "queue") {
          const queueId = `q_${randomUUID()}`;
          const nextQueue: QueuedMessage = {
            id: queueId,
            client_msg_id: params.client_msg_id,
            parts: params.parts,
            ...(params.command ? { command: params.command } : {}),
            created_at: new Date().toISOString(),
          };
          this.engine.setQueued(params.session_id, [...this.engine.getQueued(params.session_id), nextQueue]);
          queueMicrotask(() => {
            void this.drainQueue(st);
          });
          return { outcome: "queued", queue_id: queueId };
        }
        const started = await this.dispatchNewForegroundTurn(st, params, ctx.signal);
        return { outcome: "started", ...started };
      }

      // Session is currently running a foreground turn
      if (delivery === "steer") {
        if (!this.driver.capabilities.supportsSteer || !st.activeTurn) {
          throw new AapError("unsupported_capability", "Agent does not support mid-turn steering");
        }
        await this.ensureResumed(st, ctx.signal);
        const blocks = await aapPartsToAcpPrompt(params.parts, params.command, {
          inlineImageBytes: this.driver.capabilities.supportsImage,
          inlineAudioBytes: this.driver.capabilities.supportsAudio,
        });
        try {
          await this.driver.steerPrompt(params.session_id, blocks, ctx.signal);
        } catch (err) {
          throw acpErrorToAapError(err);
        }
        this.flushPendingDeltas(params.session_id);
        const itemSeq = this.engine.allocateItemSeq(params.session_id, st.activeTurn.turnId);
        const steerItemId = `usr_steer_${st.activeTurn.turnId}_${itemSeq}`;
        st.activeTurn.pendingLiveUserEchoItemIds.push(steerItemId);
        this.engine.upsertItem(params.session_id, st.activeTurn.turnId, {
          id: steerItemId,
          seq: itemSeq,
          type: "user",
          client_msg_id: params.client_msg_id,
          ...(params.command ? { command: params.command } : {}),
          parts: params.parts,
        });
        return { outcome: "steered", turn_id: st.activeTurn.turnId, item_id: steerItemId };
      }

      // Default `"auto"` or `"queue"` while running -> enqueue
      const queueId = `q_${randomUUID()}`;
      const nextQueue: QueuedMessage = {
        id: queueId,
        client_msg_id: params.client_msg_id,
        parts: params.parts,
        ...(params.command ? { command: params.command } : {}),
        created_at: new Date().toISOString(),
      };
      this.engine.setQueued(params.session_id, [...this.engine.getQueued(params.session_id), nextQueue]);
      return { outcome: "queued", queue_id: queueId };
    });
  }

  async cancelQueued(params: { session_id: ID; queue_id: ID }, _ctx: CallOptions): Promise<{ ok: true }> {
    const current = this.engine.getQueued(params.session_id);
    const filtered = current.filter((q) => q.id !== params.queue_id);
    if (filtered.length !== current.length) {
      this.engine.setQueued(params.session_id, filtered);
    }
    // `sessions.cancel_queued` is idempotent per AAP spec: if the message was already drained or cancelled,
    // succeed cleanly rather than raising `not_found` (HTTP 400).
    return { ok: true };
  }

  async promoteQueued(
    params: { session_id: ID; queue_id: ID; mode: "steer" | "interrupt_and_send" },
    ctx: CallOptions,
  ): Promise<SendResult> {
    const current = this.engine.getQueued(params.session_id);
    const idx = current.findIndex((q) => q.id === params.queue_id);
    if (idx === -1) {
      throw new AapError("not_found", `Queued message not found: ${params.queue_id}`);
    }
    const target = current[idx]!;
    const remaining = current.filter((q) => q.id !== params.queue_id);
    this.engine.setQueued(params.session_id, remaining);

    if (params.mode === "steer") {
      return this.send(
        {
          session_id: params.session_id,
          client_msg_id: target.client_msg_id ?? `promote_${target.id}`,
          parts: target.parts,
          command: target.command,
          delivery: "steer",
        },
        ctx,
      );
    }

    await this.interrupt({ session_id: params.session_id }, ctx);
    const st = await this.ensureHydrated(params.session_id, ctx.signal);
    const started = await this.dispatchNewForegroundTurn(
      st,
      {
        client_msg_id: target.client_msg_id,
        parts: target.parts,
        command: target.command,
      },
      ctx.signal,
    );
    return { outcome: "started", ...started };
  }

  async interrupt(params: { session_id: ID; slot_id?: ID }, _ctx: CallOptions): Promise<{ ok: true }> {
    this.flushPendingDeltas(params.session_id, params.slot_id);
    if (params.slot_id) {
      this.driver.cancelTurn(params.slot_id);
      return { ok: true };
    }
    this.driver.cancelTurn(params.session_id);
    return { ok: true };
  }

  async setSelections(
    params: { session_id: ID; values: Record<string, SelectionValue> },
    ctx: CallOptions,
  ): Promise<{ selections: Selection[] }> {
    const st = await this.ensureHydrated(params.session_id, ctx.signal);
    await this.ensureResumed(st, ctx.signal);
    return this.applySelections(st, params.values, ctx, false);
  }

  private async applySelections(
    st: ManagedSessionState,
    values: Record<string, SelectionValue>,
    ctx: CallOptions,
    initial: boolean,
  ): Promise<{ selections: Selection[] }> {
    const sessionId = st.sessionId;
    const original = this.engine.getSession(sessionId).selections;
    const role = (id: string) => original.find(s => s.id === id)?.role ?? inferSelectionRole({ id, name: id });
    const rank = (id: string) => role(id) === "model" ? 0 : 1;
    const orderedEntries = Object.entries(values).sort(([a], [b]) => rank(a) - rank(b));
    let modelChanged = false;
    for (const [selId, rawVal] of orderedEntries) {
      const targetSel = this.engine.getSession(sessionId).selections.find(s => s.id === selId);
      // A model change can remove an effort picker or replace its choices altogether.
      if (initial && modelChanged && (targetSel?.role ?? role(selId)) === "effort") {
        if (!targetSel || !valueFitsSelection(targetSel, rawVal)) continue;
      }
      if (!targetSel) throw new AapError("invalid_argument", `Unknown selection ID: ${selId}`);
      if (sameSelectionValue(targetSel, rawVal) || (initial && targetSel.disabled)) continue;
      if (targetSel.disabled) {
        throw new AapError(
          "invalid_argument",
          targetSel.disabled_reason
            ? `Selection "${selId}" is currently unavailable (${targetSel.disabled_reason})`
            : `Selection "${selId}" is currently disabled`,
        );
      }
      const previousConfig = st.configOptions;
      const lastUpdate = st.configRevision;
      let updatedSetup: AcpSessionSetupResult | null;
      try {
        updatedSetup = await this.driver.setSelection(sessionId, targetSel, rawVal, ctx.signal);
      } catch (err) {
        if (
          err instanceof JsonRpcRemoteError &&
          err.code === -32603 &&
          /unavailable|unsupported|not trusted|invalid|disabled|must be/iu.test(err.message)
        ) {
          throw new AapError("invalid_argument", err.message, { retryable: false, cause: err });
        }
        throw acpErrorToAapError(err);
      }
      if (updatedSetup && (updatedSetup.configOptions || updatedSetup.modes || updatedSetup.models || updatedSetup.availableCommands)) {
        this.applySetupToSession(st, updatedSetup);
      } else if (previousConfig === st.configOptions) {
        if (targetSel.ext?.["acp/source"] === "legacy_modes" && st.legacyModes) {
          st.legacyModes = { ...st.legacyModes, currentModeId: String(rawVal) };
        } else if (targetSel.ext?.["acp/source"] === "legacy_models" && st.legacyModels) {
          st.legacyModels = { ...st.legacyModels, currentModelId: String(rawVal) };
        } else {
          st.configOptions = st.configOptions.map(c => (c.configId ?? c.id) === selId
            ? { ...c, currentValue: typeof rawVal === "boolean" ? rawVal : String(rawVal) } : c);
        }
        this.applySetupToSession(st, {});
      }
      if (targetSel.role === "model") {
        modelChanged = true;
        if (initial && !updatedSetup?.configOptions && orderedEntries.some(([id]) => role(id) === "effort")) {
          await this.waitForConfig(st, () => st.configRevision !== lastUpdate, ctx.signal);
        }
      }
    }
    return { selections: this.engine.getSession(sessionId).selections };
  }

  async runCommand(
    _params: { session_id: ID; command_id: string; args?: string },
    _ctx: CallOptions,
  ): Promise<{ notice?: string }> {
    throw new AapError("unsupported_capability", "ACP slash commands execute as `turn` commands via `sessions.send`");
  }

  async interact(
    params: { session_id: ID; interaction_id: ID; action_id: string; input?: unknown },
    _ctx: CallOptions,
  ): Promise<{ resolved: boolean }> {
    const pending = this.pendingInteractions.get(params.interaction_id);
    if (pending && pending.sessionId !== params.session_id) {
      throw new AapError("invalid_argument", `Interaction ${params.interaction_id} belongs to another session`);
    }
    // First-responder wins via `closeInteraction` (concurrent second responder throws `interaction_closed`!)
    this.engine.closeInteraction(params.session_id, params.interaction_id);
    if (!pending) {
      return { resolved: true };
    }
    this.pendingInteractions.delete(params.interaction_id);

    if (pending.kind === "permission") {
      pending.resolveRpc({
        outcome: {
          outcome: "selected",
          optionId: params.action_id,
        },
      });
    } else {
      if (params.action_id === "accept") {
        pending.resolveRpc({
          action: "accept",
          ...(params.input && typeof params.input === "object"
            ? { content: mapElicitationInputToContent(pending.requestedSchema, params.input) }
            : {}),
        });
      } else {
        pending.resolveRpc({
          action: params.action_id === "decline" ? "decline" : "cancel",
        });
      }
    }
    return { resolved: true };
  }

  async getCommands(params: { session_id: ID }, ctx: CallOptions): Promise<{ commands: Command[] }> {
    await this.ensureHydrated(params.session_id, ctx.signal);
    return { commands: this.engine.getCommands(params.session_id) };
  }

  async getSlots(params: { session_id: ID; kinds?: SlotKind[] }, ctx: CallOptions): Promise<{ slots: SlotSummary[] }> {
    await this.ensureHydrated(params.session_id, ctx.signal);
    return { slots: this.engine.getSlots(params.session_id, params.kinds) };
  }

  async *watchSlots(
    params: { session_id: ID; kinds?: SlotKind[] },
    ctx: CallOptions,
  ): AsyncIterable<SlotsWatchEvent> {
    await this.ensureHydrated(params.session_id, ctx.signal);
    yield* this.engine.watchSlots(params.session_id, params.kinds, ctx.signal);
  }

  async getSlot(params: { session_id: ID; slot_id: ID; max_turns?: number }, ctx: CallOptions): Promise<SlotSnapshot> {
    await this.ensureHydrated(params.session_id, ctx.signal);
    this.flushPendingDeltas(params.session_id, params.slot_id);
    return this.engine.getSlotSnapshot(params.session_id, params.slot_id, params.max_turns);
  }

  async *watchSlot(
    params: { session_id: ID; slot_id: ID; max_turns?: number },
    ctx: CallOptions,
  ): AsyncIterable<SlotWatchEvent> {
    await this.ensureHydrated(params.session_id, ctx.signal);
    this.flushPendingDeltas(params.session_id, params.slot_id);
    yield* this.engine.watchSlot(params.session_id, params.slot_id, params.max_turns, ctx.signal);
  }

  async close(): Promise<void> {
    this.flushPendingDeltas();
    this.discardPendingDeltas();
    if (this.draftSession) {
      const draft = this.draftSession;
      this.draftSession = null;
      await this.disposeDraftSession(draft, 2_000).catch(() => undefined);
    }
    await this.rpc.close();
  }
}
