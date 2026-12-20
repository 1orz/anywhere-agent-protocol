import { normalizeModels, resolveSelections, withCurrentModel } from "./selection-state.js";
import { inactive, rejectedSteer, validTurnId } from "./turn-state.js";
import { ForkHistory } from "./fork-history.js";
import { Children } from "./children.js";
import { Features, extraItem } from "./native-features.js";
import { collaboration, userMessage } from "./desktop-items.js";
import { DesktopRouter, connectBridge, type CodexDesktopOptions } from "./desktop.js";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { extname } from "node:path";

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
  type CreateSessionRequest,
  type CreateSessionResponse,
  type FormField,
  type ID,
  type InspectContextRequest,
  type InspectContextResponse,
  type Interaction,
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
  type Turn,
  type WatchEvent,
} from "@anywhere-labs/aap";
import {
  formatSlashCommandLine,
  mapElicitationFields,
  mapElicitationInputToContent,
  resolveSessionTitle,
  type ElicitationRequestedSchema,
} from "@anywhere-labs/aap/adapters";

import { AsyncQuestions, displayParts, isAsyncQuestion, questionForm } from "./async-questions.js";
import {
  CODEX_LOCKED_REASON,
  CODEX_PROVIDER_UNAVAILABLE_REASON,
  buildCodexCapabilities,
  buildCodexCommands,
  buildCodexPreSessionSelections,
  type CodexCatalog,
  type CodexModelProviderSummary,
  type CodexProviderCatalog,
} from "./mapper.js";
import { CodexRpc, CodexRpcError, REQUEST_RESOLVED, type CodexRpcLike, type RpcId, type ServerRequestHandler } from "./rpc.js";
import {
  DEFAULT_HYDRATE_TURNS,
  MAX_TURNS_PAGE_SIZE,
  PAGINATED_BASE_SEQ,
  boundTurnsByBytes,
  clampTurnsPageLimit,
  listRecentTurnHeaders,
  mergePaginatedTailTurns,
  readEarliestTurnHeader,
  readOlderTurnsPage,
  readThreadMetadataAndRecentTurns,
} from "./pagination.js";

const AA_ATTACHMENT_PREVIEW_RE =
  /@(?:\/|~\/|[A-Za-z]:[/\\])[^\r\n@]*?[/\\]attachments[/\\](?:[^/\\\s@]+[/\\])?[0-9a-z]{4,14}-[0-9a-f]{12}-((?:[^\s@]+?\.[A-Za-z0-9]{1,10})(?=\s|@|$|[^\x00-\x7F])|[^\s@]+)/gu;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function attachmentBaseName(filePath: string): string {
  const leaf = filePath.split(/[/\\]/u).pop() ?? "";
  return leaf.replace(/^[0-9a-z]{4,14}-[0-9a-f]{12}-/iu, "");
}

function sanitizePreviewTitle(preview: string, cwd?: string): string {
  const attachmentNames: string[] = [];
  let cleaned = preview.replace(AA_ATTACHMENT_PREVIEW_RE, (_match, origName: string) => {
    const trimmed = origName.trim();
    if (trimmed) attachmentNames.push(trimmed);
    return " ";
  });

  const normCwd = cwd?.trim().replace(/[/\\]+$/u, "");
  if (normCwd) {
    const cwdPrefixRe = new RegExp(`@${escapeRegExp(normCwd)}[/\\\\]`, "gu");
    cleaned = cleaned.replace(cwdPrefixRe, "@");
  }

  cleaned = cleaned.replace(/\s+/gu, " ").trim();
  if (cleaned) return cleaned;
  return attachmentNames[0] ?? "";
}

function isRawPathTitle(title: string, cwd?: string): boolean {
  const trimmed = title.trim();
  if (!trimmed) return false;
  if (/[/\\]\.agents-anywhere[/\\]attachments[/\\]/iu.test(trimmed)) return true;
  const unprefixed = trimmed.replace(/^@/u, "").replace(/[/\\]+$/u, "");
  const normCwd = cwd?.trim().replace(/[/\\]+$/u, "");
  if (normCwd && (unprefixed === normCwd || unprefixed.startsWith(`${normCwd}/`) || unprefixed.startsWith(`${normCwd}\\`))) {
    return true;
  }
  return /^@?(?:~\/|[A-Za-z]:[/\\]|\/(?:Users|home|var|tmp|private|opt|etc|Volumes|mnt|root)\/)\S*$/u.test(trimmed);
}

export interface CodexAdapterOptions {
  /** Hosts opt in to one extra model sample for new unnamed sessions. Rechecked before applying the result. */
  shouldAutoTitle?: (sessionId: ID) => boolean;
  /** Optional durable lineage for old servers that omit forkedFromId. */
  forkParent?: (sessionId: ID) => ID | undefined;
  /** Hosts may persist local dismissals and accepted replies without saving any message content. */
  hasInteractionReceipt?: (sessionId: ID, interactionId: ID) => boolean;
  agentId?: string;
  agentTitle?: string;
  defaultCwd?: string;
  codexExecutable?: string;
  codexArgs?: string[];
  /** Opt in to loopback desktop routing. */
  desktop?: CodexDesktopOptions;
  env?: NodeJS.ProcessEnv;
  onStderr?: (line: string) => void;
  /** Inject an RPC connection instead of spawning `codex app-server` (used by tests). */
  rpc?: CodexRpcLike;
  /** Called once when the `codex app-server` process dies on its own (not on `close()`). */
  onExit?: (reason: string) => void;
}

interface ThreadResumeResult {
  thread?: any;
  model?: string | null;
  modelProvider?: string | null;
  reasoningEffort?: string | null;
  approvalPolicy?: unknown;
  approvalsReviewer?: unknown;
  sandbox?: unknown;
  cwd?: string | null;
  initialTurnsPage?: {
    data?: any[];
    nextCursor?: string | null;
    backwardsCursor?: string | null;
  } | null;
  turnsBackwardsCursor?: string | null;
}

interface SessionState {
  id: ID;
  /** Only set at creation, never when loading history or forking. A rename clears it immediately. */
  autoTitle?: "pending" | "sampling";
  /** Notifications can share a stdio read with the turn/start response, before its promise resumes. */
  startingTurn?: Array<{ method: string; params: unknown }>;
  history: ForkHistory;
  questions: AsyncQuestions;
  features: Features;
  threadId: string;
  cwd: string;
  model?: string;
  effort?: string;
  /** Recorded Codex `modelProvider` ID for this thread (e.g. `"openai"`, `"custom"`, `"aa"`). */
  threadModelProvider?: string;
  /** True when `threadModelProvider` is not configured in the active `codex app-server` config (read-only lock). */
  providerUnavailable: boolean;
  mode: string;
  modeOverridden?: boolean;
  exists: boolean;
  /** True while `codex app-server` has this thread loaded in memory; cleared on `thread/closed`, `notLoaded`, or eviction errors. */
  following?: Promise<void>;
  early?: Array<{ method: string; params: unknown }>;
  steering?: Set<string>;
  goal?: { objective: string; status: string } | null;
  goalChecked?: boolean;
  reverting?: boolean;
  revertedToEmpty?: boolean;
  noRevert?: boolean;
  resumed: boolean;
  /** True when another Codex process holds this thread's exclusive writer lock (read-only fallback via `thread/read`). */
  lockedByOtherWriter: boolean;
  resuming: Promise<ThreadResumeResult | null> | null;
  syncing: Promise<{ unlocked: boolean; changed: boolean }> | null;
  hydration: Promise<void> | null;
  /** Opaque `thread/turns/list` cursor pointing to older unloaded turns before `oldestLoadedSeq`, or `null` when complete. */
  olderCursor: string | null;
  /** True when this thread's history is backed by paginated `thread/turns/list` reads. */
  paginated: boolean;
  /** Lowest `turn.seq` currently loaded into `engine` for this session, or `null` when empty. */
  oldestLoadedSeq: number | null;
  /** Serializes lazy backward pagination (`loadOlderTurns`) so cursors and `seq` numbers never interleave. */
  olderLoading: Promise<void> | null;
  turn: { id: ID; interrupted: boolean; rejected?: boolean } | null;
  /** True from `thread/compact/start` until the compaction turn finishes (or fails/closes). */
  compacting: boolean;
  /** Context token count captured just before manual compaction, for `aa/compaction` delta display. */
  pendingCompactTokensBefore?: number;
}

function canonicalCwd(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return dir;
  }
}

function rpcErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** True when `codex app-server` reports that a thread is not loaded in memory (never resumed or evicted/unloaded). */
function isThreadUnloadedError(err: unknown): boolean {
  const msg = rpcErrorMessage(err).toLowerCase();
  if (msg.includes("no rollout found")) return false;
  return (
    msg.includes("thread not found") ||
    msg.includes("thread not loaded") ||
    msg.includes("session not found") ||
    msg.includes("thread is closed") ||
    msg.includes("thread closed")
  );
}

/** True when `codex app-server` has no persisted rollout on disk for the thread (missing or unmaterialized 0-turn thread). */
function isRolloutMissingError(err: unknown): boolean {
  const msg = rpcErrorMessage(err).toLowerCase();
  return msg.includes("no rollout found") || msg.includes("list_turns is not supported");
}

/** Older servers may omit methods or return only a JSON-RPC error code. */
function isMethodUnsupportedError(err: unknown): boolean {
  const msg = rpcErrorMessage(err).toLowerCase();
  return (
    msg.includes("method not found") ||
    msg.includes("unknown method") ||
    msg.includes("-32601") ||
    (err instanceof CodexRpcError && err.code === -32601)
  );
}

/** True when an older `codex app-server` rejects `sortKey: "recency_at"` on `thread/list`. */
function isSortKeyUnsupportedError(err: unknown): boolean {
  const msg = rpcErrorMessage(err).toLowerCase();
  if (msg.includes("modelproviders") || msg.includes("model_providers")) return false;
  return (
    msg.includes("recency_at") ||
    msg.includes("sortkey") ||
    msg.includes("sort_key") ||
    msg.includes("unknown variant")
  );
}

/** True when an older `codex app-server` rejects `modelProviders: []` on `thread/list`. */
function isModelProvidersUnsupportedError(err: unknown): boolean {
  const msg = rpcErrorMessage(err).toLowerCase();
  return msg.includes("modelproviders") || msg.includes("model_providers");
}

/** True when `codex app-server` returns a generic invalid-params rejection on `thread/list`. */
function isGenericInvalidParamsError(err: unknown): boolean {
  const msg = rpcErrorMessage(err).toLowerCase();
  return msg.includes("-32602") || msg.includes("invalid params") || msg.includes("unknown field");
}

/** Extracts the missing Codex model provider ID from a `modelProviderNotConfigured` RPC error, if present. */
function extractUnconfiguredModelProvider(err: unknown): string | undefined {
  if (err && typeof err === "object" && "data" in err) {
    const data = (err as { data?: unknown }).data;
    if (data && typeof data === "object") {
      const rec = data as Record<string, unknown>;
      if (rec.type === "modelProviderNotConfigured" && typeof rec.modelProvider === "string" && rec.modelProvider.trim()) {
        return rec.modelProvider.trim();
      }
    }
  }
  const msg = rpcErrorMessage(err);
  const m = msg.match(/model provider\s+[“"']?([^”"'\s,]+)[”"']?,?\s+which is no longer configured/iu);
  return m?.[1]?.trim() || undefined;
}

/** True when `codex app-server` refuses to resume a thread because its recorded `modelProvider` is no longer configured. */
function isModelProviderNotConfiguredError(err: unknown): boolean {
  if (err && typeof err === "object" && "data" in err) {
    const data = (err as { data?: unknown }).data;
    if (data && typeof data === "object" && (data as Record<string, unknown>).type === "modelProviderNotConfigured") {
      return true;
    }
  }
  const msg = rpcErrorMessage(err).toLowerCase();
  return (
    msg.includes("modelprovidernotconfigured") ||
    (msg.includes("model provider") && msg.includes("no longer configured"))
  );
}

function providerUnavailableError(providerId?: string): AapError {
  const label = providerId ? `“${providerId}”` : "used by this conversation";
  return new AapError(
    "unsupported_capability",
    `This Codex conversation uses model provider ${label}, which is no longer configured. Restore that provider or continue with an active Codex provider.`,
    {
      retryable: false,
      details: {
        reason: CODEX_PROVIDER_UNAVAILABLE_REASON,
        ...(providerId ? { model_provider: providerId } : {}),
      },
    },
  );
}

function parseProviderCatalogFromList(res: unknown): CodexProviderCatalog | null {
  if (!res || typeof res !== "object") return null;
  const rec = res as { data?: unknown; defaultProviderId?: unknown };
  if (!Array.isArray(rec.data)) return null;
  const seen = new Set<string>();
  const providers: CodexModelProviderSummary[] = [];
  for (const item of rec.data) {
    if (!item || typeof item !== "object") continue;
    const raw = item as { id?: unknown; name?: unknown };
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : id;
    providers.push({ id, name });
  }
  if (providers.length === 0) return null;
  const rawDefault = typeof rec.defaultProviderId === "string" ? rec.defaultProviderId.trim() : "";
  const defaultProviderId = rawDefault && seen.has(rawDefault) ? rawDefault : providers[0]!.id;
  return { defaultProviderId, providers };
}

function parseProviderCatalogFromConfig(config: Record<string, unknown> | undefined): CodexProviderCatalog | null {
  if (!config || typeof config !== "object") return null;
  const rawDefault = typeof config.model_provider === "string" ? config.model_provider.trim() : "";
  const rawProviders =
    config.model_providers && typeof config.model_providers === "object" && !Array.isArray(config.model_providers)
      ? (config.model_providers as Record<string, unknown>)
      : null;
  if (!rawDefault && !rawProviders) return null;
  const seen = new Set<string>();
  const providers: CodexModelProviderSummary[] = [];
  if (rawProviders) {
    for (const [key, val] of Object.entries(rawProviders)) {
      const id = key.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const rawName =
        val && typeof val === "object" && typeof (val as Record<string, unknown>).name === "string"
          ? String((val as Record<string, unknown>).name).trim()
          : "";
      providers.push({ id, name: rawName || id });
    }
  }
  if (!seen.has("openai")) {
    seen.add("openai");
    providers.push({ id: "openai", name: "OpenAI" });
  }
  const defaultProviderId = rawDefault && seen.has(rawDefault) ? rawDefault : "openai";
  return { defaultProviderId, providers };
}

/** True when another Codex process (e.g. Codex Desktop or another CLI) holds this thread's exclusive writer lock. */
function isThreadLockedError(err: unknown): boolean {
  const msg = rpcErrorMessage(err).toLowerCase();
  if (msg.includes("already has an active writer")) return true;
  if (err && typeof err === "object" && "data" in err) {
    const data = (err as { data?: unknown }).data;
    if (data && typeof data === "object" && (data as Record<string, unknown>).reason === "thread_active_writer") {
      return true;
    }
  }
  return false;
}

function lockedByOtherWriterError(): AapError {
  return new AapError(
    "busy",
    "This Codex conversation is currently active in another Codex client. Close or release it there and retry.",
    { retryable: true, details: { reason: CODEX_LOCKED_REASON } },
  );
}

function latestCompaction(turn?: Turn) {
  return turn?.items.filter((item) => item.type === "notice" && item.kind === "compaction").at(-1);
}

function turnsContentEqual(prev: readonly Turn[], next: readonly Turn[]): boolean {
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i]!;
    const b = next[i]!;
    if (a.id !== b.id || a.status !== b.status) return false;
    if ((a.error?.code ?? "") !== (b.error?.code ?? "") || (a.error?.message ?? "") !== (b.error?.message ?? "")) {
      return false;
    }
    if (JSON.stringify(a.items) !== JSON.stringify(b.items)) return false;
  }
  return true;
}

/** The permission level a Codex config already sets, so a new session starts where the user's settings put it. */
function modeFromConfig(config: Record<string, unknown> | undefined): string | undefined {
  if (!config) return undefined;
  if (config.sandbox_mode === "danger-full-access") return "bypass";
  if (config.approvals_reviewer === "auto_review") return "auto";
  return "default";
}

function higherAccess(previous: string, next: string) {
  const levels = ["default", "auto", "bypass"];
  return levels.indexOf(next) > levels.indexOf(previous);
}

function modeFromResume(res: ThreadResumeResult): string | undefined {
  const sandboxType =
    typeof res.sandbox === "string"
      ? res.sandbox
      : typeof res.sandbox === "object" && res.sandbox !== null
        ? (res.sandbox as Record<string, unknown>).type
        : undefined;
  if (sandboxType === "dangerFullAccess" || sandboxType === "danger-full-access") {
    return "bypass";
  }
  if (res.approvalsReviewer === "auto_review") return "auto";
  if (res.approvalPolicy !== undefined || res.sandbox !== undefined) return "default";
  return undefined;
}

export class CodexAdapter implements AapHandler {
  readonly engine = new AapSessionEngine();
  protected readonly agentId: string;
  protected readonly agentTitle: string;
  protected readonly defaultCwd: string;
  protected readonly rpc: CodexRpcLike;
  private readonly children: Children;
  protected catalog: CodexCatalog | null = null;
  protected catalogInflight: Promise<CodexCatalog> | null = null;
  protected authState: { status: "authenticated" | "unauthenticated"; accountLabel?: string } | null = null;
  protected readonly states = new Map<ID, SessionState>();
  protected readonly resolving = new Map<ID, Promise<SessionState>>();
  private readonly createRequests = new Map<string, {
    sessionId?: ID;
    pending?: Promise<CreateSessionResponse>;
    response?: CreateSessionResponse;
  }>();
  protected closed = false;

  protected constructor(protected readonly options: CodexAdapterOptions) {
    this.agentId = options.agentId ?? "codex";
    this.agentTitle = options.agentTitle ?? "Codex";
    this.defaultCwd = canonicalCwd(options.defaultCwd ?? process.cwd());
    const spawnManaged = () => new CodexRpc({
        executable: options.codexExecutable,
        args: options.codexArgs,
        cwd: this.defaultCwd,
        env: options.env,
        onStderr: options.onStderr,
      });
    const desktop = options.desktop;
    this.rpc = options.rpc ?? (desktop ? new DesktopRouter({
      desktop: async () => {
        const endpoint = await desktop.endpoint();
        return endpoint && connectBridge(endpoint);
      },
      managed: spawnManaged,
    }, {
      locked: isThreadLockedError,
      busy: id => this.threadBusy(id),
    }, desktop.idleMs) : spawnManaged());
    this.children = new Children(this.rpc, this.engine, (raw, prev) => this.materializeRawTurns(raw, true, prev),
      (raw, seq, done) => this.mapHistoryItem(raw, seq, done),
      (parent, thread, removed) => this.cancelPending(parent, removed ? "thread" : "turn", thread),
      {
        isUnsupported: () => this.turnsListUnsupported,
        markUnsupported: () => { this.turnsListUnsupported = true; },
      });
    if (this.rpc instanceof DesktopRouter) this.rpc.onLost((id) => {
      const child = this.children.find(id);
      if (child) this.cancelPending(child.parent, "thread", id);
      this.children.invalidate(id);
      const st = this.stateByThread(id);
      if (!st) return;
      st.resumed = false;
      st.early = undefined;
      st.goalChecked = false;
      st.goal = undefined;
      st.features.queueVersion++;
      st.features.queue = undefined;
      st.features.terminals = undefined;
      st.features.loaded = undefined;
      this.cancelPending(st.id);
      if (st.turn || st.compacting) {
        st.hydration = null;
        if (st.turn) {
          this.finishTurn(st, "error", {
            code: "connection_lost", message: "Codex disconnected. Reconnect to check the result.", retryable: true,
          }, false);
        } else {
          st.compacting = false;
          st.pendingCompactTokensBefore = undefined;
          this.syncHeader(st);
        }
      }
    });
    this.rpc.setServerRequestHandler(this.handleServerRequest.bind(this));
    this.rpc.onNotification(this.onNotification);
    this.rpc.onClose((reason) => {
      for (const st of this.states.values()) st.resumed = false;
      this.cancelPending();
      this.syncAgentDescriptor(reason);
      if (this.closed) return;
      try {
        this.options.onExit?.(reason);
      } catch {
        // A host callback's failure must not break teardown.
      }
    });
    this.syncAgentDescriptor();
  }

  static async connect(options: CodexAdapterOptions = {}): Promise<CodexAdapter> {
    const adapter = new CodexAdapter(options);
    await adapter.initialize();
    return adapter;
  }

  protected async initialize(): Promise<void> {
    try {
      await this.rpc.request("initialize", {
        clientInfo: { name: "aap-adapter-codex", title: "AAP Adapter", version: "0.1.0" },
        capabilities: { experimentalApi: true },
      });
      this.rpc.notify("initialized");
      await this.loadCatalog();
    } catch (err) {
      this.syncAgentDescriptor(String(err instanceof Error ? err.message : err));
    }
  }

  async close(): Promise<void> {
    this.flush();
    this.texts.clear();
    this.toolOutputs.clear();
    this.closed = true;
    this.rpc.close();
  }

  protected agentRef() {
    return { id: this.agentId, title: this.agentTitle };
  }

  protected hasEnvCredentials(): boolean {
    const merged = { ...process.env, ...(this.options.env ?? {}) };
    return Boolean(merged.OPENAI_API_KEY?.trim() || merged.CODEX_API_KEY?.trim());
  }

  protected async refreshAuthState(): Promise<{ status: "authenticated" | "unauthenticated"; accountLabel?: string }> {
    const envAuthed = this.hasEnvCredentials();
    const authRes = await this.rpc
      .request<{ authMethod?: string | null; requiresOpenaiAuth?: boolean }>("getAuthStatus", {})
      .catch(() => undefined);
    if (authRes !== undefined) {
      const method =
        typeof authRes.authMethod === "string" && authRes.authMethod.trim() !== "" ? authRes.authMethod.trim() : null;
      const requiresAuth = authRes.requiresOpenaiAuth !== false;
      const authenticated = Boolean(method) || !requiresAuth || envAuthed;
      const accountLabel =
        method === "chatgpt"
          ? "ChatGPT"
          : method === "apikey" || method === "api_key"
            ? "API Key"
            : method ?? (envAuthed ? "API Key" : undefined);
      this.authState = {
        status: authenticated ? "authenticated" : "unauthenticated",
        ...(authenticated && accountLabel ? { accountLabel } : {}),
      };
      return this.authState;
    }
    this.authState = envAuthed
      ? { status: "authenticated", accountLabel: "API Key" }
      : { status: "unauthenticated" };
    return this.authState;
  }

  protected syncAgentDescriptor(error?: string): void {
    const authStatus = this.authState?.status ?? (this.hasEnvCredentials() ? "authenticated" : "unauthenticated");
    const accountLabel = authStatus === "authenticated" ? this.authState?.accountLabel : undefined;
    const desc: AgentDescriptor = {
      id: this.agentId,
      title: this.agentTitle,
      protocol_version: AAP_PROTOCOL_VERSION,
      status: error ? "error" : "ready",
      ...(error ? { error_message: error } : {}),
      auth: {
        status: authStatus,
        ...(accountLabel ? { account_label: accountLabel } : {}),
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

  protected async loadCatalog(): Promise<CodexCatalog> {
    if (this.catalog) return this.catalog;
    if (this.catalogInflight) return this.catalogInflight;
    this.catalogInflight = (async () => {
      const rows: unknown[] = [];
      let cursor: string | undefined;
      const seen = new Set<string>();
      do {
        const page = await this.rpc.request<{ data: unknown[]; nextCursor?: string | null }>("model/list", cursor ? { cursor } : {});
        rows.push(...page.data);
        cursor = page.nextCursor ?? undefined;
        if (cursor && seen.has(cursor)) throw new Error("Codex repeated a model cursor");
        if (cursor) seen.add(cursor);
      } while (cursor);
      const profiles = await this.rpc.request<{ data: unknown[] }>("permissionProfile/list", {});
      const [configRes] = await Promise.all([
        this.rpc
          .request<{ config?: Record<string, unknown> }>("config/read", { includeLayers: false })
          .catch(() => undefined),
        this.refreshAuthState(),
      ]);
      const defaultMode = modeFromConfig(configRes?.config);
      await this.refreshProviderCatalog(configRes?.config);
      const catalog: CodexCatalog = {
        ...normalizeModels(rows, configRes?.config),
        profiles: (profiles.data ?? []).map((p: any) => ({
          id: p.id ?? "default",
          description: p.description ?? null,
          allowed: p.allowed !== false,
        })),
        ...(defaultMode ? { defaultMode } : {}),
      };
      this.catalog = catalog;
      this.syncAgentDescriptor();
      return catalog;
    })();
    try { return await this.catalogInflight; }
    finally { this.catalogInflight = null; }
  }

  protected async refreshProviderCatalog(configFromRead?: Record<string, unknown>): Promise<CodexProviderCatalog | null> {
    const listed = await this.rpc
      .request<unknown>("modelProvider/list", {})
      .then((res) => parseProviderCatalogFromList(res))
      .catch(() => null);
    if (listed) {
      this.providerCatalog = listed;
      return listed;
    }
    const cfg =
      configFromRead ??
      (await this.rpc
        .request<{ config?: Record<string, unknown> }>("config/read", { includeLayers: false })
        .then((r) => r.config)
        .catch(() => undefined));
    const fromCfg = parseProviderCatalogFromConfig(cfg);
    if (fromCfg) {
      this.providerCatalog = fromCfg;
      return fromCfg;
    }
    return this.providerCatalog;
  }

  protected isProviderConfigured(providerId: string | undefined): boolean {
    if (!providerId || !this.providerCatalog) return true;
    return this.providerCatalog.providers.some((p) => p.id === providerId);
  }

  protected syncProviderAvailability(st: SessionState, threadModelProvider?: unknown): boolean {
    if (typeof threadModelProvider === "string" && threadModelProvider.trim()) {
      st.threadModelProvider = threadModelProvider.trim();
    }
    const prev = st.providerUnavailable;
    if (st.threadModelProvider && this.providerCatalog) {
      st.providerUnavailable = !this.isProviderConfigured(st.threadModelProvider);
    }
    return prev !== st.providerUnavailable;
  }

  protected markProviderUnavailable(st: SessionState, providerId?: string): void {
    st.resumed = false;
    if (providerId && providerId.trim()) {
      st.threadModelProvider = providerId.trim();
    }
    if (!st.providerUnavailable) {
      st.providerUnavailable = true;
      if (this.engine.hasSession(st.id)) this.syncHeader(st);
    }
  }

  protected mergeProviderExt(
    existing: Record<string, unknown> | undefined,
    st: SessionState,
  ): Record<string, unknown> | undefined {
    const next: Record<string, unknown> = { ...(existing ?? {}) };
    if (st.providerUnavailable) {
      if (st.threadModelProvider) {
        next["codex/thread_model_provider"] = st.threadModelProvider;
      } else {
        delete next["codex/thread_model_provider"];
      }
      if (this.providerCatalog?.defaultProviderId) {
        next["codex/active_model_provider"] = this.providerCatalog.defaultProviderId;
      } else {
        delete next["codex/active_model_provider"];
      }
      if (this.providerCatalog && this.providerCatalog.providers.length > 0) {
        next["codex/available_model_providers"] = this.providerCatalog.providers.map((p) => ({
          id: p.id,
          name: p.name,
        }));
      } else {
        delete next["codex/available_model_providers"];
      }
    } else {
      delete next["codex/thread_model_provider"];
      delete next["codex/active_model_provider"];
      delete next["codex/available_model_providers"];
    }
    return Object.keys(next).length > 0 ? next : undefined;
  }

  protected readonly pending = new Map<ID, { sessionId: ID; requestId: RpcId; method: string; params: Record<string, any>; resolve: (result: unknown) => void }>();

  protected cancelResult(method: string): unknown {
    if (method === "item/tool/requestUserInput") return { answers: {} };
    if (method === "item/permissions/requestApproval") return { permissions: {}, scope: "turn" };
    if (method === "mcpServer/elicitation/request") return { action: "cancel", content: null, _meta: null };
    return { decision: "cancel" };
  }

  /** A non-blocking RPC remains answerable until Codex resolves it or the thread closes. */
  protected cancelPending(sessionId?: ID, scope: "turn" | "thread" = "thread", threadId?: string): void {
    for (const [id, p] of [...this.pending.entries()]) {
      if (sessionId !== undefined && p.sessionId !== sessionId) continue;
      if (threadId && threadId !== p.params.threadId) continue;
      if (scope === "turn" && !threadId && this.children.find(p.params.threadId)) continue;
      if (scope === "turn" && p.method === "item/tool/requestUserInput" && p.params.isBlocking === false) continue;
      try {
        this.engine.closeInteraction(p.sessionId, id);
      } catch {
        // Already closed.
      }
      this.pending.delete(id);
      p.resolve(this.cancelResult(p.method));
    }
  }

  protected handleServerRequest: ServerRequestHandler = (method, params, requestId) => {
    const p = (typeof params === "object" && params !== null ? params : {}) as Record<string, any>;
    const child = this.children.find(p.threadId);
    if (child && !this.children.owns(child.parent, p.threadId)) return Promise.resolve(this.cancelResult(method));
    const st = this.stateByThread(child?.parent ?? p.threadId);
    const known = [
      "item/commandExecution/requestApproval",
      "item/fileChange/requestApproval",
      "item/permissions/requestApproval",
      "item/tool/requestUserInput",
      "mcpServer/elicitation/request",
    ];
    if (!known.includes(method)) return Promise.reject(new Error(`Unsupported server request: ${method}`));
    if (!st) return Promise.resolve(this.cancelResult(method));
    return new Promise<unknown>((resolve) => {
      const id = `int_${randomUUID()}`;
      const turnId = (child ? child.active : st.turn?.id) ?? (typeof p.turnId === "string" ? p.turnId : undefined);
      const base = {
        id,
        ...(child ? { slot_id: child.slot.id } : {}),
        blocking: method !== "item/tool/requestUserInput" || p.isBlocking !== false,
        ...(turnId ? { turn_id: turnId } : {}),
        ...(typeof p.itemId === "string" ? { item_id: p.itemId } : {}),
        created_at: new Date().toISOString(),
        ext: { "codex/method": method },
      };
      let interaction: Interaction;
      if (method === "item/commandExecution/requestApproval") {
        const detail = [p.reason, p.command ? `$ ${p.command}` : undefined, p.cwd ? `cwd: ${p.cwd}` : undefined].filter(Boolean).join("\n");
        interaction = {
          ...base,
          role: "permission",
          title: p.command ? `Run ${this.clipText(String(p.command), 80)}` : "Codex wants to run a command",
          ...(detail ? { summary: detail } : {}),
          actions: [
            { id: "allow", kind: "button", label: "Allow", tone: "accent" },
            { id: "allow_always", kind: "button", label: "Allow for this session" },
            { id: "deny", kind: "button", label: "Deny", tone: "danger" },
          ],
        };
      } else if (method === "item/fileChange/requestApproval") {
        const detail = [p.reason, p.grantRoot ? `Root: ${p.grantRoot}` : undefined].filter(Boolean).join("\n");
        interaction = {
          ...base,
          role: "permission",
          title: "Codex wants to change files",
          ...(detail ? { summary: detail } : {}),
          actions: [
            { id: "allow", kind: "button", label: "Allow", tone: "accent" },
            { id: "allow_always", kind: "button", label: "Allow for this session" },
            { id: "deny", kind: "button", label: "Deny", tone: "danger" },
          ],
        };
      } else if (method === "item/permissions/requestApproval") {
        interaction = {
          ...base,
          role: "permission",
          title: "Codex asks for more permissions",
          ...(p.reason ? { summary: String(p.reason) } : {}),
          actions: [
            { id: "allow", kind: "button", label: "Allow this turn", tone: "accent" },
            { id: "allow_always", kind: "button", label: "Allow for this session" },
            { id: "deny", kind: "button", label: "Deny", tone: "danger" },
          ],
        };
      } else if (method === "item/tool/requestUserInput") {
        const questions: any[] = Array.isArray(p.questions) ? p.questions : [];
        const fields = questions.map<FormField>((q) => ({
          id: String(q.id),
          label: String(q.question ?? q.header ?? ""),
          ...(q.header ? { description: String(q.header) } : {}),
          required: true,
          input: Array.isArray(q.options) && q.options.length > 0
            ? {
                type: "single_select",
                allow_custom: q.isOther === true,
                options: q.options.map((o: any) => ({ value: String(o.label), label: String(o.label), ...(o.description ? { description: String(o.description) } : {}) })),
              }
            : { type: "text", ...(q.isSecret === true ? { secret: true } : {}) },
        }));
        interaction = { ...base, ...questionForm(fields) };
      } else {
        const serverName = String(p.serverName ?? "An MCP server");
        const message = typeof p.message === "string" && p.message.trim() ? p.message : `${serverName} asks for input`;
        const isUrlMode = p.mode === "url" || (!p.requestedSchema && typeof p.url === "string" && p.url.length > 0);
        if (isUrlMode && typeof p.url === "string" && p.url.length > 0) {
          interaction = {
            ...base,
            role: "external_action",
            title: message,
            ...(p.serverName ? { summary: `MCP server: ${serverName}` } : {}),
            actions: [
              { id: "accept", kind: "open_url", label: "Open & Authorize", url: String(p.url), confirm_label: "Done" },
              { id: "decline", kind: "button", label: "Decline", tone: "danger" },
            ],
          };
        } else {
          const requestedSchema =
            p.requestedSchema && typeof p.requestedSchema === "object"
              ? (p.requestedSchema as ElicitationRequestedSchema)
              : undefined;
          const fields = mapElicitationFields(requestedSchema);
          if (fields.length > 0) {
            interaction = {
              ...base,
              role: "question",
              title: message,
              ...(p.serverName ? { summary: `MCP server: ${serverName}` } : {}),
              actions: [
                { id: "accept", kind: "form", label: "Submit", fields, submit_label: "Submit" },
                { id: "decline", kind: "button", label: "Decline" },
              ],
            };
          } else {
            interaction = {
              ...base,
              role: "permission",
              title: `${serverName} asks for input`,
              ...(p.message ? { summary: String(p.message) } : {}),
              actions: [
                { id: "accept", kind: "button", label: "Continue", tone: "accent" },
                { id: "decline", kind: "button", label: "Decline", tone: "danger" },
              ],
            };
          }
        }
      }
      this.flush();
      this.pending.set(id, { sessionId: st.id, requestId, method, params: p, resolve });
      this.engine.putInteraction(st.id, interaction);
    });
  };

  async interact(
    params: { session_id: ID; interaction_id: ID; action_id: string; input?: unknown },
    _ctx: CallOptions,
  ): Promise<{ resolved: boolean }> {
    const st = await this.resolveState(params.session_id);
    if (isAsyncQuestion(params.interaction_id)) {
      await this.ensureHydrated(st);
      return st.questions.respond(params.interaction_id, params.action_id, params.input, async (client_msg_id, text) => {
        const reply = { session_id: st.id, client_msg_id, parts: [{ type: "text" as const, text }] };
        return this.send(reply, _ctx);
      });
    }
    const pending = this.pending.get(params.interaction_id);
    if (!pending) {
      // Throws `interaction_closed` when it was answered already, `not_found` when it never existed.
      this.engine.closeInteraction(st.id, params.interaction_id);
      throw new AapError("internal", `Interaction ${params.interaction_id} has no pending request`);
    }
    if (pending.sessionId !== st.id) throw new AapError("invalid_argument", `Interaction ${params.interaction_id} belongs to another session`);
    if (pending.params.threadId !== st.id && !this.children.owns(st.id, pending.params.threadId)) {
      throw new AapError("interaction_closed", "Child is no longer attached to this session");
    }
    const interaction = this.engine.getInteraction(st.id, params.interaction_id);
    if (interaction && !interaction.actions.some((a) => a.id === params.action_id)) {
      throw new AapError("invalid_argument", `Unknown action: ${params.action_id}`);
    }
    const action = params.action_id;
    let result: unknown;
    switch (pending.method) {
      case "item/commandExecution/requestApproval":
      case "item/fileChange/requestApproval":
        result = { decision: action === "allow" ? "accept" : action === "allow_always" ? "acceptForSession" : "decline" };
        break;
      case "item/permissions/requestApproval":
        result =
          action === "deny"
            ? { permissions: {}, scope: "turn" }
            : { permissions: pending.params.permissions ?? {}, scope: action === "allow_always" ? "session" : "turn" };
        break;
      case "item/tool/requestUserInput": {
        const answers: Record<string, { answers: string[] }> = {};
        if (action !== "decline") {
          const values = typeof params.input === "object" && params.input !== null ? (params.input as Record<string, unknown>) : {};
          for (const q of Array.isArray(pending.params.questions) ? pending.params.questions : []) {
            const v = values[String(q.id)];
            answers[String(q.id)] = { answers: Array.isArray(v) ? v.map(String) : typeof v === "string" && v ? [v] : [] };
          }
        }
        result = { answers };
        break;
      }
      default: {
        if (action === "accept") {
          const requestedSchema =
            pending.params.requestedSchema && typeof pending.params.requestedSchema === "object"
              ? (pending.params.requestedSchema as ElicitationRequestedSchema)
              : undefined;
          const content = requestedSchema ? mapElicitationInputToContent(requestedSchema, params.input) : null;
          result = { action: "accept", content, _meta: null };
        } else {
          result = { action: "decline", content: null, _meta: null };
        }
      }
    }
    // First responder wins: throws `interaction_closed` if someone else answered meanwhile.
    this.engine.closeInteraction(st.id, params.interaction_id);
    this.pending.delete(params.interaction_id);
    pending.resolve(result);
    return { resolved: true };
  }

  // ── Notification mapping ──────────────────────────────────────────────────────────────────────

  protected readonly texts = new Map<string, { sessionId: ID; turnId: ID; seq: number; type: "message" | "thinking"; text: string; dirty: boolean }>();
  protected readonly toolOutputs = new Map<string, { sessionId: ID; turnId: ID; output: string; dirty: boolean }>();
  protected flushTimer: NodeJS.Timeout | null = null;

  private threadBusy(id: string): boolean {
    const child = this.children.find(id);
    if (child && (child.active || child.reading)) return true;
    const st = this.stateByThread(id);
    for (const request of this.pending.values()) {
      if (request.params.threadId === id || request.sessionId === st?.id) return true;
    }
    return Boolean(st && (st.turn || st.startingTurn || st.resuming || st.compacting ||
      st.autoTitle === "sampling" || !this.engine.hasSession(st.id) || !this.engine.getTurns(st.id).length ||
      this.engine.getQueued(st.id).length));
  }

  protected stateByThread(threadId: unknown): SessionState | undefined {
    return typeof threadId === "string" ? this.states.get(threadId) : undefined;
  }

  protected scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => this.flush(), 40);
    this.flushTimer.unref?.();
  }

  protected flush(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    for (const [itemId, acc] of this.texts) {
      if (!acc.dirty) continue;
      acc.dirty = false;
      if (!this.engine.hasSession(acc.sessionId)) continue;
      try {
        this.engine.upsertItem(
          acc.sessionId,
          acc.turnId,
          acc.type === "message"
            ? { id: itemId, seq: acc.seq, type: "message", parts: [{ type: "text", text: acc.text }] }
            : { id: itemId, seq: acc.seq, type: "thinking", text: acc.text },
        );
      } catch {
        // Turn may have been reset before flush.
      }
    }
    for (const [itemId, acc] of this.toolOutputs) {
      if (!acc.dirty) continue;
      acc.dirty = false;
      if (!this.engine.hasSession(acc.sessionId)) continue;
      const item = this.engine.getItem(acc.sessionId, acc.turnId, itemId);
      if (!item || item.type !== "tool") continue;
      try {
        this.engine.upsertItem(acc.sessionId, acc.turnId, { ...item, output: acc.output });
      } catch {
        // Turn may have been reset before flush.
      }
    }
  }

  protected ensureTurnFor(st: SessionState, turnId: unknown): ID | undefined {
    if (!validTurnId(turnId)) return;
    const known = this.engine.getTurn(st.id, turnId);
    if (known && known.status !== "running") return;
    if (st.turn) return st.turn.id === turnId ? turnId : undefined;
    st.turn = { id: turnId, interrupted: false };
    if (!known) this.engine.upsertTurn(st.id, {
      id: turnId,
      seq: this.engine.allocateTurnSeq(st.id),
      status: "running",
      started_at: new Date().toISOString(),
      checkpoint: { files_restorable: false },
      items: [],
    });
    this.syncHeader(st);
    return turnId;
  }

  protected onNotification = (method: string, params: unknown): void => {
    if (method === "skills/changed") {
      for (const st of this.states.values()) if (st.features.loaded) void this.discover(st, true).catch(() => undefined);
      return;
    }
    if (typeof params !== "object" || params === null) return;
    const p = params as Record<string, any>;
    if (method === "mcpServer/elicitation/complete" || method === "elicitation/complete") {
      const elicId = typeof p.elicitationId === "string" ? p.elicitationId : undefined;
      if (!elicId) return;
      for (const [id, pending] of [...this.pending.entries()]) {
        if (pending.method !== "mcpServer/elicitation/request") continue;
        if (pending.params.elicitationId !== elicId) continue;
        this.pending.delete(id);
        try {
          this.engine.closeInteraction(pending.sessionId, id);
        } catch {
          // Already closed.
        }
        pending.resolve({ action: "accept", content: null, _meta: null });
      }
      return;
    }
    if (method === "thread/started" && p.thread?.id) {
      const t = p.thread;
      if (this.children.recordParent(t)) return;
      // The originator may still be awaiting its own start/fork response.
      setImmediate(() => {
        if (this.closed || this.states.has(t.id) || t.source?.subAgent || this.children.find(t.id)) return;
        const state = this.newState(t.id, t.cwd ? canonicalCwd(t.cwd) : this.defaultCwd, true);
        state.model = t.model ?? undefined;
        this.engine.registerSession(this.sessionFromThread(t, state));
      });
      return;
    }
    const tid = p.threadId ?? p.turn?.threadId;
    const child = this.children.find(tid);
    if (child && method !== "serverRequest/resolved") {
      if (method === "thread/closed" || (method === "turn/completed" && child.active === p.turn?.id) ||
          (method === "thread/status/changed" && (p.status?.type ?? p.status) === "notLoaded")) {
        this.cancelPending(child.parent, method === "thread/closed" ? "thread" : "turn", tid);
      }
      if (method === "thread/closed") this.children.invalidate(tid);
      else this.children.changed(child, method, p);
      return;
    }
    const st = this.stateByThread(child?.parent ?? tid);
    if (!st) return;
    if (st.early) {
      st.early.push({ method, params });
      return;
    }
    if (st.startingTurn && (method.startsWith("turn/") || method.startsWith("item/") || method === "rawResponseItem/completed" || method === "error")) {
      st.startingTurn.push({ method, params });
      return;
    }
    const turnId = p.turnId ?? st.turn?.id;
    if (method.startsWith("item/") || method === "turn/plan/updated" || method === "turn/diff/updated" ||
        method === "rawResponseItem/completed") {
      if (!validTurnId(turnId)) return;
      const prior = this.engine.getTurn(st.id, turnId);
      if (prior && prior.status !== "running") {
        // A tool can finish after an interrupt. Only patch its existing row,
        // without allocating a turn or touching the new turn's accumulators.
        if (method === "item/completed" && p.item?.id) {
          const previous = this.engine.getItem(st.id, turnId, p.item.id);
          const item = previous && this.mapHistoryItem(p.item, previous.seq, true);
          if (item) this.engine.upsertItem(st.id, turnId, item);
        }
        return;
      }
      if (st.turn && st.turn.id !== turnId) return;
    }
    switch (method) {
      case "serverRequest/resolved":
        for (const [id, request] of this.pending) {
          if (request.sessionId !== st.id || request.requestId !== p.requestId) continue;
          this.pending.delete(id);
          request.resolve(REQUEST_RESOLVED);
          this.engine.closeInteraction(st.id, id);
          break;
        }
        return;
      case "thread/queue/changed":
        if (st.resumed) void st.features.refreshQueue(st.threadId).then(() => this.syncHeader(st)).catch(() => undefined);
        return;
      case "turn/diff/updated":
        if (typeof p.diff === "string") this.engine.upsertDocumentSlot(st.id, {
          id: "diff:" + turnId, role: "diff", kind: "document", title: "Changes", parent_turn_id: turnId,
          status: "ready", updated_at: new Date().toISOString(),
        }, "text/x-diff", p.diff);
        return;
      case "item/fileChange/patchUpdated":
        this.onItem(st, turnId, { type: "fileChange", id: p.itemId, changes: p.changes }, false);
        return;
      case "item/mcpToolCall/progress":
        this.onOutputDelta(st, p.itemId, String(p.message ?? "") + "\n");
        return;
      case "item/fileChange/outputDelta":
        this.onOutputDelta(st, p.itemId, String(p.delta ?? ""));
        return;
      case "turn/plan/updated": {
        if (!Array.isArray(p.plan)) return;
        const turn = this.ensureTurnFor(st, turnId);
        if (!turn) return;
        const entries = p.plan.map((step: any, i: number) => ({
          id: String(i), text: String(step.step ?? ""),
          status: step.status === "completed" ? "completed" as const : step.status === "inProgress" ? "in_progress" as const : "pending" as const,
        }));
        this.engine.upsertChecklistSlot(st.id, {
          id: "plan_" + turn, kind: "checklist", role: "plan", title: p.explanation || "Plan",
          status: entries.length && entries.every(e => e.status === "completed") ? "completed" : "running",
          parent_turn_id: turn, updated_at: new Date().toISOString(),
        }, entries);
        return;
      }
      case "turn/started":
        this.ensureTurnFor(st, p.turn?.id);
        return;
      case "rawResponseItem/completed":
        if (p.item?.type === "function_call") st.questions.observe(p.item, p.turnId);
        return;
      case "item/started":
      case "item/completed":
        if (p.item?.type === "agentMessage" || method === "item/completed") {
          st.questions.observe(p.item, p.turnId ?? st.turn?.id);
        }
        this.onItem(st, turnId, p.item, method === "item/completed");
        return;
      case "item/plan/delta":
      case "item/agentMessage/delta":
        this.onTextDelta(st, turnId, String(p.itemId), "message", String(p.delta ?? ""));
        return;
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta":
        this.onTextDelta(st, turnId, String(p.itemId), "thinking", String(p.delta ?? ""));
        return;
      case "item/commandExecution/outputDelta":
        this.onOutputDelta(st, String(p.itemId), String(p.delta ?? ""));
        return;
      case "thread/name/updated":
        if (typeof p.threadName === "string" && p.threadName) {
          st.autoTitle = undefined;
          const title = resolveSessionTitle({ explicit: p.threadName, fallback: "Untitled" }).title;
          this.engine.updateSession(st.id, (cur) => ({ ...cur, title }));
        }
        return;
      case "thread/goal/updated":
      case "thread/goal/cleared":
        st.goal = p.goal ?? null;
        st.goalChecked = true;
        this.syncHeader(st);
        return;
      case "thread/reverted":
        if (!st.reverting && !st.turn) void this.syncThreadState(st, { forceEmit: true }).catch(() => { st.hydration = null; });
        return;
      case "thread/closed":
        st.goalChecked = false;
        st.goal = undefined;
        st.resumed = false;
        this.cancelPending(st.id);
        if (st.turn) {
          this.flush();
          this.finishTurn(
            st,
            st.turn.interrupted ? "interrupted" : "error",
            st.turn.interrupted ? undefined : { code: "thread_closed", message: "Codex thread was closed", retryable: true },
          );
        } else if (st.compacting) {
          st.compacting = false;
          st.pendingCompactTokensBefore = undefined;
          this.syncHeader(st);
        }
        return;
      case "thread/compacted":
        this.onThreadCompacted(st, typeof p.turnId === "string" && p.turnId ? p.turnId : undefined);
        return;
      case "thread/status/changed": {
        const statusType = typeof p.status === "object" && p.status !== null ? p.status.type : p.status;
        if (statusType === "notLoaded") {
          st.resumed = false;
        } else if (statusType === "idle" || statusType === "active") {
          st.resumed = true;
        }
        if (inactive(statusType) && !st.startingTurn && st.turn) {
          this.finishTurn(st, st.turn.interrupted || statusType === "notLoaded" ? "interrupted" : "completed");
        }
        return;
      }
      case "thread/tokenUsage/updated":
        this.onTokenUsage(st, p.tokenUsage);
        return;
      case "turn/completed":
        this.onTurnCompleted(st, p.turn);
        return;
      case "error":
        if (p.willRetry !== true) {
          if (st.turn) {
            this.flush();
            this.finishTurn(st, "error", { code: "codex_error", message: String(p.error?.message ?? "Codex stopped with an error"), retryable: false });
          } else if (st.compacting) {
            st.compacting = false;
            st.pendingCompactTokensBefore = undefined;
            this.syncHeader(st);
          }
        }
        return;
      default:
        return;
    }
  };

  protected onTextDelta(st: SessionState, turnId: string, itemId: string, type: "message" | "thinking", delta: string): void {
    if (!delta) return;
    const turn = this.ensureTurnFor(st, turnId);
    if (!turn) return;
    let acc = this.texts.get(itemId);
    if (!acc) {
      const previous = this.engine.getItem(st.id, turn, itemId);
      const prefix = previous?.type === "message"
        ? previous.parts.map(part => part.type === "text" ? part.text : "").join("")
        : previous?.type === "thinking" ? previous.text : "";
      acc = { sessionId: st.id, turnId: turn, seq: previous?.seq ?? this.engine.allocateItemSeq(st.id, turn), type, text: prefix, dirty: false };
      this.texts.set(itemId, acc);
    }
    acc.text += delta;
    acc.dirty = true;
    this.scheduleFlush();
  }

  protected onOutputDelta(st: SessionState, itemId: string, delta: string): void {
    const turnId = st.turn?.id;
    if (!turnId || !delta) return;
    let acc = this.toolOutputs.get(itemId);
    if (!acc || acc.sessionId !== st.id || acc.turnId !== turnId) {
      const item = this.engine.getItem(st.id, turnId, itemId);
      if (!item || item.type !== "tool") return;
      acc = {
        sessionId: st.id,
        turnId,
        output: typeof item.output === "string" ? item.output : "",
        dirty: false,
      };
      this.toolOutputs.set(itemId, acc);
    }
    acc.output = (acc.output + delta).slice(-20000);
    acc.dirty = true;
    this.scheduleFlush();
  }

  protected onTokenUsage(st: SessionState, usage: any): void {
    if (!usage) return;
    const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined);
    const used = num(usage.last?.totalTokens);
    const limit = num(usage.modelContextWindow);
    const input = num(usage.total?.inputTokens);
    const output = num(usage.total?.outputTokens);
    this.engine.updateSession(st.id, (cur) => ({
      ...cur,
      usage: {
        ...(cur.usage ?? {}),
        ...(input !== undefined ? { input_tokens: input } : {}),
        ...(output !== undefined ? { output_tokens: output } : {}),
        ...(used !== undefined ? { context_used_tokens: used } : {}),
        ...(limit ? { context_limit_tokens: limit } : {}),
      },
    }));
    if (used !== undefined && st.pendingCompactTokensBefore !== undefined && st.turn) {
      this.patchCompactionTokenDelta(st, st.turn.id, st.pendingCompactTokensBefore, used);
    }
  }

  protected patchCompactionTokenDelta(st: SessionState, turnId: ID, tokensBefore: number, tokensAfter: number): void {
    const turn = this.engine.getTurn(st.id, turnId);
    if (!turn) return;
    const notice = latestCompaction(turn);
    if (!notice || notice.type !== "notice") return;
    this.engine.upsertItem(st.id, turnId, {
      ...notice,
      ext: {
        ...(notice.ext ?? {}),
        "aa/compaction": { tokens_before: tokensBefore, tokens_after: tokensAfter },
      },
    });
  }

  protected onThreadCompacted(st: SessionState, turnId?: string): void {
    const id = turnId ?? st.turn?.id ?? `compact_${randomUUID()}`;
    const tokensBefore = st.pendingCompactTokensBefore;
    const tokensAfter = this.engine.getSession(st.id).usage?.context_used_tokens;
    // Compatibility fallback for Codex servers that emit `thread/compacted` without `turn/started` / `turn/completed`.
    const turn = this.engine.getTurn(st.id, id);
    if (!turn) {
      const now = new Date().toISOString();
      this.engine.upsertTurn(st.id, {
        id,
        seq: this.engine.allocateTurnSeq(st.id),
        status: "completed",
        started_at: now,
        ended_at: now,
        checkpoint: { files_restorable: false },
        items: [],
      });
    }
    const existing = latestCompaction(turn);
    this.engine.upsertItem(st.id, id, {
      id: existing?.id ?? `cmp_${id}`,
      seq: existing?.seq ?? this.engine.allocateItemSeq(st.id, id),
      type: "notice",
      kind: "compaction",
      title: "Context compacted",
      ext: {
        ...existing?.ext,
        "aap/status": "completed",
        ...(tokensBefore != null && tokensAfter != null
          ? { "aa/compaction": { tokens_before: tokensBefore, tokens_after: tokensAfter } }
          : {}),
      },
    });
    if (st.turn) return;
    st.compacting = false;
    st.pendingCompactTokensBefore = undefined;
    this.syncHeader(st, { status: "idle" });
  }

  protected onTurnCompleted(st: SessionState, turn: any): void {
    if (!validTurnId(turn?.id)) return;
    this.flush();
    for (const item of turn.items ?? []) st.questions.observe(item, turn.id);
    const status = String(turn.status ?? "completed");
    if (!st.turn || turn.id !== st.turn.id) {
      // The idle notification may have settled this turn first.
      const old = this.engine.getTurn(st.id, turn.id);
      if (old?.status === "completed" && (status === "interrupted" || status === "failed")) {
        this.engine.upsertTurn(st.id, status === "interrupted" ? { ...old, status } : {
          ...old, status: "error", error: { code: "codex_error", message: turn.error?.message ?? "Codex stopped with an error", retryable: false },
        });
      }
      return;
    }
    if (status === "failed") {
      this.finishTurn(st, "error", { code: "codex_error", message: String(turn?.error?.message ?? "Codex stopped with an error"), retryable: false });
    } else if (status === "interrupted" || st.turn.interrupted) {
      this.finishTurn(st, "interrupted");
    } else {
      this.finishTurn(st, "completed");
    }
    for (const [id, acc] of this.texts) if (acc.sessionId === st.id) this.texts.delete(id);
    for (const [id, acc] of this.toolOutputs) if (acc.sessionId === st.id) this.toolOutputs.delete(id);
  }

  protected onItem(st: SessionState, turnId: string, item: any, done: boolean): void {
    if (!item || typeof item.id !== "string") return;
    const turn = this.replay ?? this.ensureTurnFor(st, turnId);
    if (!turn) return;
    const id = item.id as string;
    const upsert = (it: TimelineItem): void =>
      void this.engine.upsertItem(st.id, turn, it, this.replay ? { silent: true } : undefined);
    const existing = this.engine.getItem(st.id, turn, id);
    const seq = existing?.seq ?? this.texts.get(id)?.seq ?? this.engine.allocateItemSeq(st.id, turn);
    if (!st.history.inheritedItem(turn, item.id, false)) this.children.link(st.id, turn, item);
    const extra = extraItem(item, seq, done);
    if (extra) { upsert(extra); return; }
    if (done && ["plan", "fileChange", "mcpToolCall"].includes(item.type)) {
      this.flush();
      this.texts.delete(id);
      this.toolOutputs.delete(id);
    }
    switch (item.type) {
      case "userMessage": {
        const client = item.clientId ?? item.clientUserMessageId;
        if (!this.replay && ((!(this.rpc instanceof DesktopRouter) && !st.features.queue) ||
            (client && (st.steering?.has(client) || this.engine.getTurn(st.id, turn)?.items.some(
              it => it.type === "user" && it.client_msg_id === client && it.id !== id))))) return;
        const message = userMessage(item, seq);
        if (message) upsert(message);
        return;
      }
      case "collabAgentToolCall":
        upsert(collaboration(item, seq, done));
        return;
      case "agentMessage":
        if (done && typeof item.text === "string" && item.text.trim()) {
          this.texts.delete(id);
          upsert({ id, seq, type: "message", parts: [{ type: "text", text: item.text }] });
        }
        return;
      case "reasoning": {
        if (!done) return;
        const text = [...(item.summary ?? []), ...(item.content ?? [])].join("\n").trim();
        this.texts.delete(id);
        if (text) upsert({ id, seq, type: "thinking", text });
        return;
      }
      case "plan":
        if (done && typeof item.text === "string") upsert({ id, seq, type: "message", parts: [{ type: "text", text: item.text }] });
        return;
      case "commandExecution": {
        const pendingOutput = this.toolOutputs.get(id);
        if (done) this.toolOutputs.delete(id);
        const liveOutput = pendingOutput && pendingOutput.sessionId === st.id && pendingOutput.turnId === turn
          ? pendingOutput.output
          : existing && existing.type === "tool" && existing.output !== undefined
            ? existing.output
            : undefined;
        upsert({
          id,
          seq,
          type: "tool",
          title: this.clipText(String(item.command ?? "Shell"), 120),
          kind: "execute",
          status: done ? (item.status === "completed" && (item.exitCode ?? 0) === 0 ? "completed" : "failed") : "in_progress",
          input: { command: item.command, cwd: item.cwd },
          ...(done
            ? { output: { output: item.aggregatedOutput ?? "", exit_code: item.exitCode ?? null } }
            : liveOutput !== undefined
              ? { output: liveOutput }
              : {}),
        });
        return;
      }
      case "fileChange": {
        const changes: any[] = Array.isArray(item.changes) ? item.changes : [];
        upsert({
          id,
          seq,
          type: "tool",
          title: changes.length === 1 ? `Edit ${changes[0].path}` : `Edit ${changes.length} files`,
          kind: "edit",
          status: done ? (item.status === "completed" ? "completed" : "failed") : "in_progress",
          input: { paths: changes.map((c) => c.path) },
          locations: changes.filter((c) => typeof c.path === "string" && c.path).map((c) => ({ path: c.path })),
          diffs: changes.filter((c) => typeof c.path === "string" && c.path).map((c) => ({ path: c.path, new_text: String(c.diff ?? "") })),
        });
        return;
      }
      case "mcpToolCall":
        upsert({
          id,
          seq,
          type: "tool",
          title: `${item.server}: ${item.tool}`,
          kind: "mcp",
          status: done ? (item.status === "completed" && !item.error ? "completed" : "failed") : "in_progress",
          input: item.arguments,
          ...(done ? { output: item.error ? { error: item.error.message } : item.result } : {}),
        });
        return;
      case "dynamicToolCall":
        upsert({
          id,
          seq,
          type: "tool",
          title: String(item.tool ?? "Tool"),
          kind: "other",
          status: done ? (item.success === false ? "failed" : "completed") : "in_progress",
          input: item.arguments,
          ...(done ? { output: item.contentItems } : {}),
        });
        return;
      case "webSearch":
        upsert({
          id,
          seq,
          type: "tool",
          title: this.clipText(`Search ${String(item.query ?? "")}`.trim(), 120),
          kind: "search",
          status: done ? "completed" : "in_progress",
          input: { query: item.query },
        });
        return;
      case "imageView":
        upsert({ id, seq, type: "tool", title: `View ${String(item.path ?? "image")}`, kind: "read", status: "completed", input: { path: item.path } });
        return;
      case "contextCompaction": {
        const completed = done || existing?.ext?.["aap/status"] === "completed";
        const tokensBefore = !this.replay ? st.pendingCompactTokensBefore : undefined;
        const tokensAfter = done && !this.replay ? this.engine.getSession(st.id).usage?.context_used_tokens : undefined;
        const ext =
          tokensBefore != null && tokensAfter != null
            ? { ...(existing?.ext ?? {}), "aa/compaction": { tokens_before: tokensBefore, tokens_after: tokensAfter } }
            : existing?.ext;
        upsert({
          id,
          seq,
          type: "notice",
          kind: "compaction",
          title: completed ? "Context compacted" : "Compacting context",
          ext: { ...ext, "aap/status": completed ? "completed" : "running" },
        });
        return;
      }
      default:
        return;
    }
  }

  async getAgents(_p: Record<string, never>, _c: CallOptions): Promise<{ agents: AgentDescriptor[] }> {
    return { agents: this.engine.getAgents() };
  }

  watchAgents(_p: Record<string, never>, ctx: CallOptions): AsyncIterable<AgentsWatchEvent> {
    return this.engine.watchAgents(ctx.signal);
  }

  async authenticate(): Promise<AuthenticateResult> {
    const state = await this.refreshAuthState();
    this.syncAgentDescriptor();
    if (state.status === "authenticated") {
      return {
        status: "authenticated",
        ...(state.accountLabel ? { account_label: state.accountLabel } : {}),
      };
    }
    throw new AapError(
      "unauthenticated",
      "Codex is not signed in. Run `codex login` or configure a model credential.",
    );
  }

  async inspectContext(params: InspectContextRequest, _ctx: CallOptions): Promise<InspectContextResponse> {
    const catalog = await this.loadCatalog();
    const features = new Features(this.rpc, this.engine, "");
    await features.load(params.cwd ?? this.defaultCwd);
    const collaboration = params.draft_selections?.collaboration;
    if (typeof collaboration === "string" && features.modes.some(m => m.mode === collaboration)) features.collaboration = collaboration;
    const selections = buildCodexPreSessionSelections(catalog, params.draft_selections ?? {}).concat(features.selection());
    return {
      agent: this.agentRef(),
      capabilities: buildCodexCapabilities({ running: false }),
      selections,
      commands: buildCodexCommands({ running: false, exists: false }).concat(features.commands(true)),
    };
  }

  protected listedAt = 0;
  protected listInflight: Promise<void> | null = null;
  protected supportsRecencySortKey = true;
  protected supportsAllModelProviders = true;
  protected turnsListUnsupported = false;
  protected providerCatalog: CodexProviderCatalog | null = null;

  protected toOptionalIso(ts: unknown): string | undefined {
    if (typeof ts === "number" && Number.isFinite(ts)) {
      return new Date(ts < 1e12 ? ts * 1000 : ts).toISOString();
    }
    if (typeof ts === "string" && ts.trim()) {
      const parsed = Date.parse(ts);
      if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
    }
    return undefined;
  }

  protected toIso(ts: unknown, fallbackIso?: string): string {
    return this.toOptionalIso(ts) ?? fallbackIso ?? new Date().toISOString();
  }

  /**
   * Codex bumps `thread.updatedAt` to wall-clock NOW whenever `thread/resume` writes a
   * `thread_settings_applied` event to the rollout, even without any new user/assistant turn.
   * `thread.recencyAt` is Codex's dedicated sidebar recency timestamp and only moves on actual
   * conversation activity; fall back to `thread.updatedAt` on older servers that omit `recencyAt`.
   */
  protected threadActivityIso(thread: any): string | undefined {
    if (!thread || typeof thread !== "object") return undefined;
    return this.toOptionalIso(thread.recencyAt) ?? this.toOptionalIso(thread.updatedAt);
  }

  protected clipText(text: string, max: number): string {
    const one = text.replace(/\s+/gu, " ").trim();
    return one.length > max ? `${one.slice(0, max - 1)}…` : one;
  }

  /**
   * A thread's `name` is the user's or Codex's own title; its `preview` is the first user message, which stands in for
   * a missing name (cleaned of attachment markers and the workspace path).
   */
  protected threadTitle(thread: { name?: unknown; preview?: unknown }, cwd?: string): string | undefined;
  protected threadTitle(thread: { name?: unknown; preview?: unknown }, cwd: string | undefined, fallback: string): string;
  protected threadTitle(thread: { name?: unknown; preview?: unknown }, cwd?: string, fallback?: string): string | undefined {
    const resolved = resolveSessionTitle({
      explicit: typeof thread.name === "string" ? thread.name : undefined,
      derived: [typeof thread.preview === "string" ? sanitizePreviewTitle(thread.preview, cwd) : undefined],
      fallback: fallback ?? "",
    });
    return resolved.source === "fallback" ? fallback : resolved.title;
  }

  protected newState(
    id: ID,
    cwd: string,
    exists: boolean,
    resumed = false,
    lockedByOtherWriter = false,
    providerUnavailable = false,
  ): SessionState {
    const history = new ForkHistory(id, this.options.forkParent);
    const st: SessionState = {
      history,
      id,
      features: new Features(this.rpc, this.engine, id),
      questions: new AsyncQuestions(this.engine, id, this.options.hasInteractionReceipt, history),
      threadId: exists ? id : "",
      cwd,
      providerUnavailable,
      mode: this.catalog?.defaultMode ?? "default",
      exists,
      resumed,
      lockedByOtherWriter,
      resuming: null,
      syncing: null,
      hydration: null,
      olderCursor: null,
      paginated: false,
      oldestLoadedSeq: null,
      olderLoading: null,
      turn: null,
      compacting: false,
    };
    this.states.set(id, st);
    return st;
  }

  protected markLocked(st: SessionState): void {
    st.resumed = false;
    if (!st.lockedByOtherWriter) {
      st.lockedByOtherWriter = true;
      if (this.engine.hasSession(st.id)) this.syncHeader(st);
    }
  }

  protected applyThreadReadMeta(st: SessionState, thread: any): Partial<Session> {
    const patch: Partial<Session> = {};
    if (!thread || typeof thread !== "object") return patch;
    st.history.observe(thread);
    if (typeof thread.cwd === "string" && thread.cwd) {
      st.cwd = canonicalCwd(thread.cwd);
      patch.cwd = st.cwd;
    }
    if (!st.model && typeof thread.model === "string" && thread.model) st.model = thread.model;
    if (!st.effort && typeof thread.reasoningEffort === "string" && thread.reasoningEffort) st.effort = thread.reasoningEffort;
    this.syncProviderAvailability(st, thread.modelProvider);
    if (thread.name) st.autoTitle = undefined;
    const resolvedTitle = this.threadTitle(thread, st.cwd);
    if (resolvedTitle) {
      patch.title = resolvedTitle;
    }
    const activityIso = this.threadActivityIso(thread);
    if (activityIso !== undefined) {
      patch.updated_at = activityIso;
    }
    return patch;
  }

  protected applyResumeMeta(st: SessionState, res: ThreadResumeResult): void {
    st.history.observe(res.thread);
    const cwd = res.cwd ?? res.thread?.cwd;
    if (typeof cwd === "string" && cwd) st.cwd = canonicalCwd(cwd);
    if (!st.model && typeof res.model === "string" && res.model) st.model = res.model;
    if (!st.effort && typeof res.reasoningEffort === "string" && res.reasoningEffort) st.effort = res.reasoningEffort;
    const prov = res.modelProvider ?? res.thread?.modelProvider;
    if (typeof prov === "string" && prov.trim()) {
      st.threadModelProvider = prov.trim();
      st.providerUnavailable = false;
    }
    if (!st.modeOverridden) {
      const mode = modeFromResume(res);
      // thread/read omits permissions. A resume inside turn/start must
      // never silently grant more access than the user saw before sending.
      if (mode && (!st.startingTurn || !higherAccess(st.mode, mode))) st.mode = mode;
    }
  }

  protected extractTurnsFromResume(res: ThreadResumeResult | null): {
    turns?: any[];
    olderCursor: string | null;
    paginated: boolean;
  } {
    if (!res) return { turns: undefined, olderCursor: null, paginated: false };
    if (Array.isArray(res.initialTurnsPage?.data)) {
      const olderCursor =
        typeof res.initialTurnsPage.nextCursor === "string" && res.initialTurnsPage.nextCursor.length > 0
          ? res.initialTurnsPage.nextCursor
          : null;
      return {
        turns: [...res.initialTurnsPage.data].reverse(),
        olderCursor,
        paginated: true,
      };
    }
    if (Array.isArray(res.thread?.turns)) {
      return { turns: res.thread.turns, olderCursor: null, paginated: false };
    }
    return { turns: undefined, olderCursor: null, paginated: false };
  }

  /**
   * Ensures `codex app-server` currently has `st.threadId` loaded in memory via `thread/resume`.
   * Defaults `excludeTurns: true` so control-plane calls (send/rewind/goals/queue) never trigger full-history
   * hydration on large paginated threads. Returns the resume payload when a `thread/resume` RPC ran, or `null`
   * when already resumed or unsupported.
   */
  protected async ensureResumed(
    st: SessionState,
    opts: {
      force?: boolean;
      excludeTurns?: boolean;
      initialTurnsPage?: {
        limit?: number;
        sortDirection?: "desc" | "asc";
        itemsView?: "full" | "summary" | "notLoaded";
      };
      signal?: AbortSignal;
    } = {},
  ): Promise<ThreadResumeResult | null> {
    if (!st.exists || !st.threadId) return null;
    if (st.resumed && !opts.force) return null;
    if (st.resuming) {
      const pending = await st.resuming;
      if (st.resumed && !opts.force) return pending;
    }
    const excludeTurns = opts.excludeTurns ?? true;
    const rpcOpts = opts.signal ? { signal: opts.signal } : undefined;
    const req = (async (): Promise<ThreadResumeResult | null> => {
      try {
        const params: Record<string, unknown> = {
          threadId: st.threadId,
          ...(excludeTurns ? { excludeTurns: true } : {}),
          ...(opts.initialTurnsPage ? { initialTurnsPage: opts.initialTurnsPage } : {}),
        };
        let res: ThreadResumeResult;
        try {
          res = await this.rpc.request<ThreadResumeResult>("thread/resume", params, rpcOpts);
        } catch (err) {
          if (
            opts.initialTurnsPage &&
            !isMethodUnsupportedError(err) &&
            !isThreadLockedError(err) &&
            !isModelProviderNotConfiguredError(err) &&
            !isThreadUnloadedError(err) &&
            !isRolloutMissingError(err) &&
            isGenericInvalidParamsError(err)
          ) {
            res = await this.rpc.request<ThreadResumeResult>(
              "thread/resume",
              { threadId: st.threadId },
              rpcOpts,
            );
          } else {
            throw err;
          }
        }
        st.resumed = true;
        st.lockedByOtherWriter = false;
        this.applyResumeMeta(st, res);
        return res;
      } catch (err) {
        if (isMethodUnsupportedError(err)) return null;
        throw err;
      }
    })();
    st.resuming = req;
    try {
      return await req;
    } finally {
      if (st.resuming === req) st.resuming = null;
    }
  }

  /**
   * Runs an app-server RPC that requires the thread to be loaded in memory.
   * Even a previously resumed thread can be unloaded at any time by `codex app-server`; on an unloaded/not-found
   * error, this transparently re-resumes the thread once and retries `fn`.
   */
  protected async withResumedThread<T>(
    st: SessionState,
    fn: () => Promise<T>,
    opts: { eager?: boolean } = {},
  ): Promise<T> {
    const eager = opts.eager ?? true;
    try {
      if (eager && st.exists && !st.resumed) {
        await this.ensureResumed(st, { excludeTurns: true });
      }
      return await fn();
    } catch (err) {
      if (isThreadLockedError(err)) {
        this.markLocked(st);
        throw lockedByOtherWriterError();
      }
      if (isModelProviderNotConfiguredError(err)) {
        const missing = extractUnconfiguredModelProvider(err) ?? st.threadModelProvider;
        this.markProviderUnavailable(st, missing);
        throw providerUnavailableError(missing);
      }
      if (!st.exists || !isThreadUnloadedError(err)) throw err;
      st.resumed = false;
      try {
        const resumed = await this.ensureResumed(st, { force: true, excludeTurns: true });
        if (!resumed) throw err;
        return await fn();
      } catch (retryErr) {
        if (isThreadLockedError(retryErr)) {
          this.markLocked(st);
          throw lockedByOtherWriterError();
        }
        if (isModelProviderNotConfiguredError(retryErr)) {
          const missing = extractUnconfiguredModelProvider(retryErr) ?? st.threadModelProvider;
          this.markProviderUnavailable(st, missing);
          throw providerUnavailableError(missing);
        }
        throw retryErr;
      }
    }
  }

  private async discover(st: SessionState, force = false) {
    const loaded = st.features.loaded;
    await st.features.load(st.cwd, force);
    if ((!loaded || force) && this.engine.hasSession(st.id)) this.syncHeader(st);
  }

  private indexChildren(st: SessionState) {
    const epoch = this.engine.getEpoch(st.id);
    if (st.features.indexedEpoch === epoch) return;
    st.features.indexedEpoch = epoch;
    for (const turn of this.engine.getTurns(st.id)) for (const item of turn.items) {
      const ids = item.ext?.["codex/children"];
      if (!Array.isArray(ids) || st.history.inheritedItem(turn.id, item.id, true)) continue;
      this.children.link(st.id, turn.id, {
        id: item.id, type: "collabAgentToolCall", receiverThreadIds: ids,
        senderThreadId: item.ext?.["codex/sender"], tool: item.ext?.["codex/tool"],
      }, true);
    }
  }

  private async syncFeatures(st: SessionState) {
    this.indexChildren(st);
    await this.discover(st);
    if (st.resumed && !st.lockedByOtherWriter && !st.providerUnavailable && st.features.queue === undefined) {
      await st.features.refreshQueue(st.threadId).catch(() => undefined);
      this.syncHeader(st);
    }
  }

  protected selectionsFor(st: SessionState): Selection[] {
    return buildCodexPreSessionSelections(withCurrentModel(this.catalog ?? { models: [], profiles: [] }, st.model, st.effort), {
      ...(st.model ? { model: st.model } : {}),
      ...(st.effort ? { effort: st.effort } : {}),
      mode: st.mode,
    }).concat(st.features.selection());
  }

  protected sessionFromThread(t: any, st: SessionState): Session {
    st.history.observe(t);
    const createdAt = this.toIso(t.createdAt ?? t.created);
    const updatedAt = this.threadActivityIso(t) ?? createdAt;
    const cwd = t.cwd ? canonicalCwd(String(t.cwd)) : st.cwd;
    this.syncProviderAvailability(st, t.modelProvider);
    const ext = this.mergeProviderExt(undefined, st);
    return {
      id: String(t.id),
      agent: this.agentRef(),
      native_session_id: String(t.id),
      ...(t.forkedFromId && typeof t.forkedFromId === "string" ? { forked_from: { session_id: t.forkedFromId } } : {}),
      title: this.threadTitle(t, cwd, "Untitled"),
      cwd,
      ...(t.gitInfo?.branch ? { branch: String(t.gitInfo.branch) } : {}),
      status: "idle",
      created_at: createdAt,
      updated_at: updatedAt,
      capabilities: buildCodexCapabilities({
        running: false,
        locked: st.lockedByOtherWriter,
        providerUnavailable: st.providerUnavailable,
      }),
      selections: this.selectionsFor(st),
      commands: buildCodexCommands({
        running: false,
        exists: st.exists,
        locked: st.lockedByOtherWriter,
        providerUnavailable: st.providerUnavailable,
      }),
      actions: this.sessionActions(st),
      ...(ext ? { ext } : {}),
    };
  }

  /**
   * What the session offers beyond messaging. `thread/archive` is the Codex app-server's own archive, so archiving
   * here is the same thing `codex archive` does.
   */
  protected sessionActions(st: SessionState): SessionAction[] {
    if (!st.exists) return [];
    const actions: SessionAction[] = [];
    if (st.providerUnavailable && !st.lockedByOtherWriter) {
      const available = this.providerCatalog?.providers ?? [];
      const active = available.find((p) => p.id === this.providerCatalog?.defaultProviderId) ?? available[0];
      actions.push({
        id: "continue_with_provider",
        label: active ? `Continue with ${active.name}` : "Continue with active provider",
        description: "Continue this conversation in a new thread using an active Codex provider",
        kind: "button",
        ...(available.length === 0 ? { disabled: true, disabled_reason: "no_active_provider" } : {}),
      });
    }
    const disabledReason = st.lockedByOtherWriter
      ? CODEX_LOCKED_REASON
      : st.turn || st.compacting
        ? "turn_running"
        : undefined;
    actions.push({
      id: "archive",
      label: "Archive conversation",
      description: "Archive this conversation in Codex",
      kind: "button",
      ...(disabledReason ? { disabled: true, disabled_reason: disabledReason } : {}),
    });
    if (st.resumed && !st.lockedByOtherWriter && !st.providerUnavailable) actions.push(...st.features.queueActions());
    if (st.resumed && st.features.backgroundTerminals && !st.lockedByOtherWriter && !st.providerUnavailable) {
      actions.push({ id: "terminals", kind: "button", label: "Show background terminals" });
      for (const terminal of st.features.terminals ?? []) actions.push({
        id: "terminate:" + terminal.processId, kind: "button", label: "Stop " + terminal.command.slice(0, 60),
        confirm: "Stop this background terminal?",
      });
    }
    if (st.goal !== undefined && !st.lockedByOtherWriter && !st.providerUnavailable) {
      actions.push({ id: "set_goal", kind: "text_input", label: "Set paused goal",
        initial_value: st.goal?.objective, description: st.goal?.status });
      if (st.goal) {
        if (st.goal.status === "active") actions.push({ id: "pause_goal", kind: "button", label: "Pause goal" });
        if (st.goal.status === "paused") actions.push({ id: "resume_goal", kind: "button", label: "Resume goal" });
        actions.push({ id: "clear_goal", kind: "button", label: "Clear goal", confirm: "Clear this conversation goal?" });
      }
    }
    return actions;
  }

  private async readGoal(st: SessionState) {
    if (!st.resumed || st.goalChecked || st.lockedByOtherWriter || st.providerUnavailable) return;
    st.goalChecked = true;
    const result = await this.rpc.request<{ goal: SessionState["goal"] }>("thread/goal/get", { threadId: st.threadId })
      .catch(() => undefined);
    if (result && st.resumed && st.goal === undefined) {
      st.goal = result.goal;
      this.syncHeader(st);
    }
  }

  protected async requestThreadListPage(
    cursor: string | null,
  ): Promise<{ data?: any[]; nextCursor?: string | null }> {
    const buildParams = () => ({
      limit: 100,
      archived: false,
      ...(this.supportsAllModelProviders ? { modelProviders: [] } : {}),
      ...(this.supportsRecencySortKey ? { sortKey: "recency_at" } : {}),
      ...(cursor ? { cursor } : {}),
    });
    while (true) {
      try {
        return await this.rpc.request("thread/list", buildParams());
      } catch (err) {
        if (cursor !== null) throw err;
        if (this.supportsRecencySortKey && isSortKeyUnsupportedError(err)) {
          this.supportsRecencySortKey = false;
          continue;
        }
        if (this.supportsAllModelProviders && isModelProvidersUnsupportedError(err)) {
          this.supportsAllModelProviders = false;
          continue;
        }
        if (isGenericInvalidParamsError(err)) {
          if (this.supportsRecencySortKey) {
            this.supportsRecencySortKey = false;
            continue;
          }
          if (this.supportsAllModelProviders) {
            this.supportsAllModelProviders = false;
            continue;
          }
        }
        throw err;
      }
    }
  }

  /** Picks up threads from `thread/list`, including ones the Codex CLI or app created outside the adapter. */
  protected async refreshSessions(force = false): Promise<void> {
    if (!force && Date.now() - this.listedAt < 3000) return;
    if (this.listInflight) return this.listInflight;
    this.listInflight = (async () => {
      try {
        if (force || !this.providerCatalog) {
          await this.refreshProviderCatalog();
        }
        let cursor: string | null = null;
        let seen = 0;
        do {
          const page = await this.requestThreadListPage(cursor);
          for (const t of page.data ?? []) {
            if (this.children.recordParent(t) || this.children.find(t.id)) continue;
            seen += 1;
            const known = this.states.get(String(t.id));
            if (!known) {
              const st = this.newState(String(t.id), t.cwd ? canonicalCwd(String(t.cwd)) : this.defaultCwd, true);
              st.model = typeof t.model === "string" ? t.model : undefined;
              st.effort = typeof t.reasoningEffort === "string" ? t.reasoningEffort : undefined;
              this.engine.registerSession(this.sessionFromThread(t, st));
              continue;
            }
            known.exists = true;
            if (t.name) known.autoTitle = undefined;
            const availabilityChanged = this.syncProviderAvailability(known, t.modelProvider);
            if (known.turn) continue;
            const cur = this.engine.getSession(known.id);
            const title =
              !t.name && known.autoTitle === "sampling"
                ? cur.title
                : this.threadTitle(t, t.cwd ? canonicalCwd(String(t.cwd)) : known.cwd, "Untitled");
            const nextUpdatedAt = this.threadActivityIso(t) ?? cur.updated_at;
            if (availabilityChanged) {
              this.syncHeader(known, { title, updated_at: nextUpdatedAt });
            } else if (cur.title !== title || cur.updated_at !== nextUpdatedAt) {
              this.engine.updateSession(known.id, (prev) => ({ ...prev, title, updated_at: nextUpdatedAt }));
            }
          }
          cursor = page.nextCursor ?? null;
        } while (cursor && seen < 2000);
        this.listedAt = Date.now();
      } finally {
        this.listInflight = null;
      }
    })();
    return this.listInflight;
  }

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
    const st = await this.resolveState(params.session_id);
    return { session: this.engine.getSession(st.id) };
  }

  async createSession(params: CreateSessionRequest, ctx: CallOptions): Promise<CreateSessionResponse> {
    const requestId = params.client_request_id;
    if (!requestId) {
      return this.completeCreateSession(await this.createThread(params), params, ctx);
    }

    const request = this.createRequests.get(requestId) ?? {};
    if (request.response) return structuredClone(request.response);
    if (request.pending) return structuredClone(await request.pending);

    request.pending = Promise.resolve().then(async () => {
      // Remember the thread even if accepting initial_send fails after creation.
      request.sessionId ??= await this.createThread(params);
      const response = await this.completeCreateSession(request.sessionId, params, ctx);
      request.response = structuredClone(response);
      return response;
    });
    this.createRequests.set(requestId, request);

    try {
      return await request.pending;
    } finally {
      delete request.pending;
      if (request.sessionId === undefined) this.createRequests.delete(requestId);
      for (const [id, entry] of this.createRequests) {
        if (this.createRequests.size <= 128) break;
        if (!entry.pending) this.createRequests.delete(id);
      }
    }
  }

  private async createThread(params: CreateSessionRequest): Promise<ID> {
    const catalog = await this.loadCatalog();
    const cwd = params.cwd ? canonicalCwd(params.cwd) : this.defaultCwd;
    const features = new Features(this.rpc, this.engine, "");
    await features.load(cwd);
    const selected = resolveSelections(catalog, features.modes, params.selections ?? {});
    const mode = selected.mode ?? catalog.defaultMode ?? "default";
    const policy = this.policyFor(mode, cwd);
    const started = await this.rpc.request<{ thread: { id: string; name?: string | null; modelProvider?: string | null };
      model?: string; reasoningEffort?: string | null }>("thread/start", {
      cwd, approvalPolicy: policy.approvalPolicy, sandbox: policy.sandbox, approvalsReviewer: policy.reviewer,
      ...(selected.model ? { model: selected.model } : {}),
      ...(params.selections?.effort ? { config: { model_reasoning_effort: selected.effort } } : {}),
    });
    const id = String(started.thread.id);
    const st = this.newState(id, cwd, true, true);
    const createdProvider = started.thread.modelProvider ?? this.providerCatalog?.defaultProviderId;
    if (typeof createdProvider === "string" && createdProvider.trim()) {
      st.threadModelProvider = createdProvider.trim();
    }
    if (this.options.shouldAutoTitle && !params.title && !started.thread.name) st.autoTitle = "pending";
    st.model = selected.model ?? started.model ?? catalog.defaultModel;
    st.effort = selected.effort ?? started.reasoningEffort ??
      (catalog.models.find(m => m.id === st.model)?.defaultEffort || undefined);
    st.mode = mode;
    st.modeOverridden = selected.mode !== undefined;
    st.features.adopt(features);
    st.features.collaboration = selected.collaboration;
    const selections = this.selectionsFor(st);
    st.hydration = Promise.resolve();
    this.engine.registerSession({
      id,
      agent: this.agentRef(),
      native_session_id: id,
      title: params.title ?? started.thread.name ?? "New conversation",
      cwd: st.cwd,
      status: "idle",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      capabilities: buildCodexCapabilities({ running: false }),
      selections,
      commands: buildCodexCommands({ running: false, exists: true }),
      actions: this.sessionActions(st),
    });
    this.syncHeader(st);
    return id;
  }

  private async completeCreateSession(id: ID, params: CreateSessionRequest, ctx: CallOptions): Promise<CreateSessionResponse> {
    let sendResult: SendResult | undefined;
    if (params.initial_send) {
      sendResult = await this.send(
        {
          session_id: id,
          client_msg_id: params.initial_send.client_msg_id,
          parts: params.initial_send.parts,
          ...(params.initial_send.command ? { command: params.initial_send.command } : {}),
          ...(params.initial_send.delivery ? { delivery: params.initial_send.delivery } : {}),
        },
        ctx,
      );
    }
    return { session: this.engine.getSession(id), ...(sendResult ? { send_result: sendResult } : {}) };
  }

  protected state(sessionId: ID): SessionState {
    const st = this.states.get(sessionId);
    if (!st) throw new AapError("not_found", `Session not found: ${sessionId}`);
    return st;
  }

  /**
   * Resolves a session even on cold open (before `getSessions` ran, after idle wake, or for threads outside
   * `thread/list`'s cap / archived threads) by refreshing the list and falling back to read-only metadata +
   * bounded `thread/turns/list` (using `thread/resume` only when `thread/read` is unsupported or lacks
   * projected turns).
   */
  protected async resolveState(
    sessionId: ID,
    opts?: { maxTurns?: number; signal?: AbortSignal },
  ): Promise<SessionState> {
    const known = this.states.get(sessionId);
    if (known) return known;

    await this.refreshSessions(true).catch(() => undefined);
    const afterList = this.states.get(sessionId);
    if (afterList) return afterList;

    return this.resolveStateDirect(sessionId, opts);
  }

  protected resolveStateDirect(
    sessionId: ID,
    opts?: { maxTurns?: number; signal?: AbortSignal },
  ): Promise<SessionState> {
    const inflight = this.resolving.get(sessionId);
    if (inflight) return inflight;
    const promise = (async (): Promise<SessionState> => {
      let resumedRes: ThreadResumeResult | null = null;
      let thread: any = null;
      let turns: any[] | undefined;
      let olderCursor: string | null = null;
      let paginated = false;
      let wasResumed = false;
      let lockedByOtherWriter = false;
      let providerUnavailable = false;
      let threadModelProvider: string | undefined;
      let needResumeFallback = false;
      let readUnsupported = false;

      try {
        const head = await readThreadMetadataAndRecentTurns(this.rpc, sessionId, {
          maxTurns: opts?.maxTurns,
          signal: opts?.signal,
          turnsListUnsupported: this.turnsListUnsupported,
          onTurnsListUnsupported: () => { this.turnsListUnsupported = true; },
        });
        thread = head.thread;
        turns = head.turns;
        olderCursor = head.olderCursor;
        paginated = head.paginated;
        if (thread) {
          if (typeof thread.modelProvider === "string" && thread.modelProvider.trim()) {
            threadModelProvider = thread.modelProvider.trim();
            providerUnavailable = !this.isProviderConfigured(threadModelProvider);
          }
          if (!providerUnavailable && turns === undefined) {
            needResumeFallback = true;
          }
        }
      } catch (readErr) {
        if (isMethodUnsupportedError(readErr)) {
          readUnsupported = true;
          needResumeFallback = true;
        } else if (isRolloutMissingError(readErr) || isThreadUnloadedError(readErr)) {
          throw new AapError("not_found", `Session not found: ${sessionId}`);
        } else {
          throw AapError.fromUnknown(readErr);
        }
      }

      if (needResumeFallback) {
        try {
          const useInitialPage = !readUnsupported && !this.turnsListUnsupported;
          const rpcOpts = opts?.signal ? { signal: opts.signal } : undefined;
          const resumeParams: Record<string, unknown> = {
            threadId: sessionId,
            ...(useInitialPage
              ? {
                  excludeTurns: true,
                  initialTurnsPage: {
                    limit: clampTurnsPageLimit(opts?.maxTurns),
                    sortDirection: "desc",
                    itemsView: "full",
                  },
                }
              : {}),
          };
          try {
            resumedRes = await this.rpc.request<ThreadResumeResult>("thread/resume", resumeParams, rpcOpts);
          } catch (resumeErr) {
            if (
              useInitialPage &&
              !isMethodUnsupportedError(resumeErr) &&
              !isThreadLockedError(resumeErr) &&
              !isModelProviderNotConfiguredError(resumeErr) &&
              !isThreadUnloadedError(resumeErr) &&
              !isRolloutMissingError(resumeErr) &&
              isGenericInvalidParamsError(resumeErr)
            ) {
              resumedRes = await this.rpc.request<ThreadResumeResult>(
                "thread/resume",
                { threadId: sessionId },
                rpcOpts,
              );
            } else {
              throw resumeErr;
            }
          }
          if (resumedRes?.thread) {
            thread = resumedRes.thread;
            wasResumed = true;
            const extracted = this.extractTurnsFromResume(resumedRes);
            if (extracted.turns !== undefined) {
              turns = extracted.turns;
              olderCursor = extracted.olderCursor;
              paginated = extracted.paginated;
            }
          }
        } catch (err) {
          if (isThreadLockedError(err)) {
            lockedByOtherWriter = true;
          } else if (isModelProviderNotConfiguredError(err)) {
            providerUnavailable = true;
            threadModelProvider = extractUnconfiguredModelProvider(err) ?? threadModelProvider;
          } else if (isRolloutMissingError(err) || isThreadUnloadedError(err)) {
            if (!thread) throw new AapError("not_found", `Session not found: ${sessionId}`);
          } else if (readUnsupported && !isMethodUnsupportedError(err)) {
            throw AapError.fromUnknown(err);
          }
        }
      }

      if (!thread) throw new AapError("not_found", `Session not found: ${sessionId}`);

      const existing = this.states.get(sessionId);
      if (existing) {
        existing.exists = true;
        existing.lockedByOtherWriter = lockedByOtherWriter;
        if (threadModelProvider) existing.threadModelProvider = threadModelProvider;
        existing.providerUnavailable = providerUnavailable;
        let metaPatch: Partial<Session> = {};
        if (wasResumed) {
          existing.resumed = true;
          if (resumedRes) this.applyResumeMeta(existing, resumedRes);
          metaPatch = this.applyThreadReadMeta(existing, thread);
        } else {
          existing.resumed = false;
          metaPatch = this.applyThreadReadMeta(existing, thread);
        }
        this.syncHeader(existing, metaPatch);
        return existing;
      }

      const cwd =
        typeof (resumedRes?.cwd ?? thread.cwd) === "string" && (resumedRes?.cwd ?? thread.cwd)
          ? canonicalCwd(String(resumedRes?.cwd ?? thread.cwd))
          : this.defaultCwd;
      const st = this.newState(sessionId, cwd, true, wasResumed, lockedByOtherWriter, providerUnavailable);
      if (threadModelProvider) st.threadModelProvider = threadModelProvider;
      if (resumedRes) {
        this.applyResumeMeta(st, resumedRes);
      } else {
        st.model = typeof thread.model === "string" ? thread.model : undefined;
        st.effort = typeof thread.reasoningEffort === "string" ? thread.reasoningEffort : undefined;
      }
      this.engine.registerSession(this.sessionFromThread({ ...thread, id: sessionId, cwd: st.cwd }, st));
      if (Array.isArray(turns)) {
        const initialTurns = turns;
        const initialPagination = { olderCursor, paginated };
        st.hydration = Promise.resolve(st.history.prepare(this.rpc, initialTurns)).then(() =>
          this.replayTurns(st, initialTurns, initialPagination),
        );
        await st.hydration;
      }
      return st;
    })().finally(() => {
      if (this.resolving.get(sessionId) === promise) this.resolving.delete(sessionId);
    });
    this.resolving.set(sessionId, promise);
    return promise;
  }

  async renameSession(params: { session_id: ID; title: string }, _ctx: CallOptions): Promise<{ session: Session }> {
    const st = await this.resolveState(params.session_id);
    if (st.lockedByOtherWriter) throw lockedByOtherWriterError();
    if (st.providerUnavailable) throw providerUnavailableError(st.threadModelProvider);
    const title = params.title.trim();
    if (!title) throw new AapError("invalid_argument", "Title must not be empty");
    st.autoTitle = undefined;
    if (st.exists) {
      await this.withResumedThread(
        st,
        () => this.rpc.request("thread/name/set", { threadId: st.threadId, name: title }),
        { eager: false },
      );
    }
    return { session: this.engine.updateSession(st.id, (cur) => ({ ...cur, title })) };
  }

  async deleteSession(params: { session_id: ID }, _ctx: CallOptions): Promise<{ ok: true }> {
    const st = await this.resolveState(params.session_id);
    if (st.lockedByOtherWriter) throw lockedByOtherWriterError();
    if (st.turn || st.compacting) throw new AapError("busy", "A turn is running; interrupt it before deleting the conversation");
    if (st.exists) {
      try {
        await this.rpc.request("thread/delete", { threadId: st.threadId });
      } catch (err) {
        if (isThreadLockedError(err)) {
          this.markLocked(st);
          throw lockedByOtherWriterError();
        }
        if (!isRolloutMissingError(err)) throw err;
      }
    }
    this.cancelPending(st.id);
    this.states.delete(st.id);
    this.engine.deleteSession(st.id);
    return { ok: true };
  }

  async forkSession(
    params: { session_id: ID; upto_turn_id?: ID; title?: string },
    _ctx: CallOptions,
  ): Promise<{ session: Session }> {
    const st = await this.resolveState(params.session_id);
    if (st.lockedByOtherWriter) throw lockedByOtherWriterError();
    if (st.turn || st.compacting) throw new AapError("busy", "A turn is running; wait for it to finish before forking");
    if (!st.exists) throw new AapError("invalid_argument", "Nothing to fork: the conversation has no messages yet");
    const targetProvider = st.providerUnavailable ? this.providerCatalog?.defaultProviderId : undefined;
    const forkCall = () =>
      this.rpc.request<{
        thread: any;
        model?: string | null;
        reasoningEffort?: string | null;
        modelProvider?: string | null;
      }>("thread/fork", {
        threadId: st.threadId,
        ...(targetProvider ? { modelProvider: targetProvider } : {}),
        ...(params.upto_turn_id ? { lastTurnId: params.upto_turn_id } : {}),
        excludeTurns: true,
      });
    const res = st.providerUnavailable
      ? await forkCall()
      : await this.withResumedThread(st, forkCall, { eager: false });
    const forkedId = String(res.thread.id);
    const source = this.engine.getSession(st.id);
    const title = params.title ?? `${source.title} (fork)`;
    const next = this.newState(forkedId, st.cwd, true, true);
    next.history.setSource(st.id);
    next.model =
      st.providerUnavailable
        ? (typeof res.model === "string" && res.model ? res.model : undefined)
        : (typeof res.model === "string" && res.model ? res.model : st.model);
    next.effort =
      st.providerUnavailable
        ? (typeof res.reasoningEffort === "string" && res.reasoningEffort ? res.reasoningEffort : undefined)
        : (typeof res.reasoningEffort === "string" && res.reasoningEffort ? res.reasoningEffort : st.effort);
    const forkedProvider = res.modelProvider ?? res.thread?.modelProvider ?? targetProvider;
    if (typeof forkedProvider === "string" && forkedProvider.trim()) {
      next.threadModelProvider = forkedProvider.trim();
    }
    next.mode = st.mode;
    next.modeOverridden = st.modeOverridden;
    await this.withResumedThread(
      next,
      () => this.rpc.request("thread/name/set", { threadId: forkedId, name: title }),
      { eager: false },
    );
    const now = new Date().toISOString();
    this.engine.registerSession({
      ...source,
      id: forkedId,
      native_session_id: forkedId,
      title,
      status: "idle",
      created_at: now,
      updated_at: now,
      capabilities: buildCodexCapabilities({ running: false }),
      selections: this.selectionsFor(next),
      commands: buildCodexCommands({ running: false, exists: true }),
      actions: this.sessionActions(next),
      ext: this.mergeProviderExt(source.ext, next),
      usage: undefined,
      forked_from: { session_id: st.id, ...(params.upto_turn_id ? { turn_id: params.upto_turn_id } : {}) },
    });
    return { session: this.engine.getSession(forkedId) };
  }

  async rewindSession(params: Parameters<AapHandler["rewindSession"]>[0], ctx: CallOptions): Promise<{ epoch: string }> {
    if (params.mode && params.mode !== "conversation") throw new AapError("unsupported_capability", "Codex cannot rewind files");
    const st = await this.resolveState(params.session_id, { signal: ctx.signal });
    await this.ensureHydrated(st, { signal: ctx.signal });
    await this.followDesktop(st);
    if (st.lockedByOtherWriter) throw lockedByOtherWriterError();
    if (st.providerUnavailable) throw providerUnavailableError(st.threadModelProvider);
    if (st.noRevert) throw new AapError("unsupported_capability", "Codex cannot revert this thread");
    if (st.turn || st.compacting || st.startingTurn || st.reverting || this.engine.getQueued(st.id).length ||
        this.engine.getInteractions(st.id).some(it => !st.questions.owns(it.id))) throw new AapError("busy", "Finish pending work before reverting");
    const turns = this.engine.getTurns(st.id);
    const index = params.after_turn_id === null ? 0 : turns.findIndex(t => t.id === params.after_turn_id) + 1;
    if (params.after_turn_id !== null && !index) throw new AapError("not_found", "Unknown turn");
    let beforeTurnId = turns[index]?.id;
    if (!beforeTurnId && !(params.after_turn_id === null && st.olderCursor !== null)) {
      return { epoch: this.engine.getSnapshot(st.id).epoch };
    }
    st.reverting = true;
    try {
      await this.ensureResumed(st, { excludeTurns: true, signal: ctx.signal });
      const threadId = st.threadId;
      let rawForQuestionsReset: any[] | null = null;
      const rpcOpts = ctx.signal ? { signal: ctx.signal } : undefined;
      const headers = this.turnsListUnsupported
        ? null
        : await listRecentTurnHeaders(this.rpc, threadId, turns.length + 1, rpcOpts);
      if (headers !== null) {
        const remoteTail = headers.turns;
        const tailMatches =
          !st.turn &&
          remoteTail.length >= turns.length &&
          (!headers.complete || st.olderCursor !== null || remoteTail.length === turns.length) &&
          remoteTail.every((t) => !["running", "inProgress"].includes(t.status)) &&
          remoteTail.slice(remoteTail.length - turns.length).every((t, i) => t.id === turns[i]?.id);
        if (!tailMatches) {
          throw new AapError("busy", "Codex history changed. Refresh before reverting");
        }
        if (params.after_turn_id === null && st.olderCursor !== null) {
          const earliest = await readEarliestTurnHeader(this.rpc, threadId, rpcOpts);
          if (earliest?.id) {
            beforeTurnId = String(earliest.id);
          } else {
            throw new AapError("busy", "Codex history changed. Refresh before reverting");
          }
        }
      } else {
        this.turnsListUnsupported = true;
        const { thread } = await this.rpc.request<{ thread: { turns: Turn[] } }>(
          "thread/read",
          { threadId, includeTurns: true },
          rpcOpts,
        );
        const raw = thread.turns;
        if (st.turn || !Array.isArray(raw) || raw.length !== turns.length || raw.some((t, i) =>
          t.id !== turns[i]?.id || ["running", "inProgress"].includes(t.status))) {
          throw new AapError("busy", "Codex history changed. Refresh before reverting");
        }
        rawForQuestionsReset = raw.slice(0, index);
      }
      if (!beforeTurnId) return { epoch: this.engine.getSnapshot(st.id).epoch };
      // Codex excludes the target; AAP keeps the requested turn. Never retry a destructive request.
      await this.rpc.request("thread/revert", { threadId, beforeTurnId }, rpcOpts);
      const removed = new Set(turns.slice(index).map(t => t.id));
      if (rawForQuestionsReset !== null) {
        st.questions.reset(rawForQuestionsReset);
      } else {
        st.questions.dropForTurns(removed);
      }
      for (const slot of this.engine.getSlots(st.id)) {
        if (slot.parent_turn_id && removed.has(slot.parent_turn_id)) {
          this.children.forget(st.id, slot.id);
          this.engine.deleteSlot(st.id, slot.id);
        }
      }
      st.revertedToEmpty = index === 0;
      const kept = turns.slice(0, index);
      if (index === 0) {
        st.olderCursor = null;
        st.oldestLoadedSeq = null;
      } else {
        st.oldestLoadedSeq = kept[0]?.seq ?? st.oldestLoadedSeq;
      }
      const epoch = this.engine.resetTimelineEpoch(st.id, kept);
      this.syncHeader(st, { usage: undefined });
      return { epoch };
    } catch (err) {
      if (!isMethodUnsupportedError(err) && !rpcErrorMessage(err).includes("unknown variant")) throw err;
      st.noRevert = true;
      this.syncHeader(st);
      throw new AapError("unsupported_capability", "Update Codex for conversation rewind");
    } finally { st.reverting = false; }
  }

  async runSessionAction(
    params: { session_id: ID; action_id: string; input?: string },
    _ctx: CallOptions,
  ): Promise<RunSessionActionResponse> {
    // Unarchive needs no session state: an archived thread is not in `thread/list`, so resolving one would fail.
    if (params.action_id === "unarchive") {
      await this.rpc.request("thread/unarchive", { threadId: params.session_id });
      await this.refreshSessions(true).catch(() => undefined);
      const restored = this.states.get(params.session_id);
      if (!restored) throw new AapError("not_found", `Session not found: ${params.session_id}`);
      return { session: this.engine.getSession(params.session_id) };
    }
    const st = await this.resolveState(params.session_id);
    if (params.action_id.startsWith("queue:")) {
      if (!this.sessionActions(st).some(a => a.id === params.action_id)) throw new AapError("invalid_argument", "Unknown queue action");
      try { await st.features.changeQueue(st.threadId, params.action_id, params.input); }
      catch (err) { this.syncHeader(st); throw err; }
      return { session: this.syncHeader(st) };
    }
    if (params.action_id === "terminals" || params.action_id.startsWith("terminate:")) {
      if (!this.sessionActions(st).some(a => a.id === params.action_id)) throw new AapError("invalid_argument", "Unknown terminal action");
      if (params.action_id !== "terminals") {
        const processId = params.action_id.slice("terminate:".length);
        const result = await this.rpc.request<{ terminated: boolean }>("thread/backgroundTerminals/terminate", { threadId: st.threadId, processId });
        if (!result.terminated) throw new AapError("not_found", "The background terminal has already exited");
      }
      try { await st.features.listTerminals(st.threadId); }
      catch (err) {
        if (!isMethodUnsupportedError(err) && !rpcErrorMessage(err).includes("unknown variant")) throw err;
        st.features.backgroundTerminals = false;
        this.syncHeader(st);
        throw new AapError("unsupported_capability", "Background terminals unavailable");
      }
      return { session: this.syncHeader(st) };
    }
    if (["set_goal", "pause_goal", "resume_goal", "clear_goal"].includes(params.action_id)) {
      if (st.lockedByOtherWriter) throw lockedByOtherWriterError();
      if (st.providerUnavailable) throw providerUnavailableError(st.threadModelProvider);
      await this.ensureResumed(st);
      await this.readGoal(st);
      if (!this.sessionActions(st).some(a => a.id === params.action_id)) throw new AapError("unsupported_capability", "Goal action unavailable");
      const base = { threadId: st.threadId, origin: "user" };
      if (params.action_id === "clear_goal") {
        await this.rpc.request("thread/goal/clear", base);
        st.goal = null;
      } else {
        const objective = params.input?.trim();
        if (params.action_id === "set_goal" && !objective) throw new AapError("invalid_argument", "A goal is required");
        const result = await this.rpc.request<{ goal: SessionState["goal"] }>("thread/goal/set", {
          ...base, ...(params.action_id === "set_goal" ? { objective, status: "paused" } : { status: params.action_id === "pause_goal" ? "paused" : "active" }),
        });
        st.goal = result.goal;
      }
      return { session: this.syncHeader(st) };
    }
    if (params.action_id === "continue_with_provider") {
      if (st.lockedByOtherWriter) throw lockedByOtherWriterError();
      if (st.turn || st.compacting) {
        throw new AapError("busy", "A turn is running; wait for it to finish before continuing");
      }
      if (!st.exists) {
        throw new AapError("invalid_argument", "Nothing to continue: the conversation has no messages yet");
      }
      const providers = await this.refreshProviderCatalog();
      const requested = params.input?.trim();
      const targetProvider = requested || providers?.defaultProviderId;
      if (!targetProvider) {
        throw new AapError("invalid_argument", "No active Codex model provider is configured");
      }
      if (providers && !providers.providers.some((p) => p.id === targetProvider)) {
        throw new AapError("invalid_argument", `Codex provider "${targetProvider}" is not configured`);
      }
      const res = await this.rpc.request<{
        thread: any;
        model?: string | null;
        reasoningEffort?: string | null;
        modelProvider?: string | null;
      }>("thread/fork", {
        threadId: st.threadId,
        modelProvider: targetProvider,
        excludeTurns: true,
      });
      const forkedId = String(res.thread.id);
      const source = this.engine.getSession(st.id);
      const title = source.title;
      const next = this.newState(forkedId, st.cwd, true, true);
      next.history.setSource(st.id);
      next.model = typeof res.model === "string" && res.model ? res.model : undefined;
      next.effort = typeof res.reasoningEffort === "string" && res.reasoningEffort ? res.reasoningEffort : undefined;
      const resolvedProvider = res.modelProvider ?? res.thread?.modelProvider ?? targetProvider;
      if (typeof resolvedProvider === "string" && resolvedProvider.trim()) {
        next.threadModelProvider = resolvedProvider.trim();
      }
      next.mode = st.mode;
      next.modeOverridden = st.modeOverridden;
      await this.withResumedThread(
        next,
        () => this.rpc.request("thread/name/set", { threadId: forkedId, name: title }),
        { eager: false },
      ).catch(() => undefined);
      const now = new Date().toISOString();
      this.engine.registerSession({
        ...source,
        id: forkedId,
        native_session_id: forkedId,
        title,
        status: "idle",
        created_at: now,
        updated_at: now,
        capabilities: buildCodexCapabilities({ running: false }),
        selections: this.selectionsFor(next),
        commands: buildCodexCommands({ running: false, exists: true }),
        actions: this.sessionActions(next),
        ext: this.mergeProviderExt(source.ext, next),
        usage: undefined,
        forked_from: { session_id: st.id },
      });
      return { created_session: this.engine.getSession(forkedId) };
    }
    if (params.action_id === "archive") {
      if (st.lockedByOtherWriter) throw lockedByOtherWriterError();
      const cur = this.engine.getSession(st.id);
      if (st.turn || st.compacting || cur.status === "running" || cur.status === "waiting_interaction") {
        throw new AapError("busy", "Wait for the running turn to finish before archiving");
      }
      if (st.exists) {
        try {
          await this.rpc.request("thread/archive", { threadId: st.threadId });
        } catch (err) {
          if (isThreadLockedError(err)) {
            this.markLocked(st);
            throw lockedByOtherWriterError();
          }
          if (!isRolloutMissingError(err)) throw err;
        }
      }
      this.cancelPending(st.id);
      this.states.delete(st.id);
      this.engine.deleteSession(st.id);
      return { deleted: true, notice: "Conversation archived" };
    }
    if (params.action_id === "compact_context") {
      await this.runCommand(
        { session_id: st.id, command_id: "compact", ...(params.input ? { args: params.input } : {}) },
        _ctx,
      );
      return {};
    }
    if (params.action_id !== "reload") {
      throw new AapError("unsupported_capability", `Unknown session action: ${params.action_id}`);
    }
    const isSilentPoll = params.input === "poll";
    const cur = this.engine.getSession(st.id);
    if (st.turn || st.compacting || cur.status === "running" || cur.status === "waiting_interaction") {
      if (isSilentPoll) return { session: cur };
      throw new AapError("busy", "Wait for the running turn to finish before reloading");
    }
    await this.syncThreadState(st, { forceEmit: !isSilentPoll, clearSlots: !isSilentPoll });
    return { session: this.engine.getSession(st.id) };
  }

  private async followDesktop(st: SessionState): Promise<void> {
    if (st.following) return st.following;
    if (!(this.rpc instanceof DesktopRouter) || !st.exists || st.resumed || st.providerUnavailable || st.startingTurn || st.turn) return;
    const events: NonNullable<SessionState["early"]> = [];
    st.early = events;
    st.following = this.rpc.follow(st.threadId).catch(() => undefined).then(async (result?: ThreadResumeResult) => {
      if (st.early !== events || !result?.thread) return;
      st.history.observe(result.thread);
      const extracted = this.extractTurnsFromResume(result);
      if (extracted.turns) await st.history.prepare(this.rpc, extracted.turns);
      if (st.early !== events) return;
      this.restoreDesktop(st, result);
      st.early = undefined;
      for (const event of events) this.onNotification(event.method, event.params);
      this.flush();
    }).finally(() => {
      st.early = undefined;
      st.following = undefined;
    });
    return st.following;
  }

  private restoreDesktop(st: SessionState, result: ThreadResumeResult): void {
    st.resumed = true;
    st.lockedByOtherWriter = false;
    this.applyResumeMeta(st, result);
    const extracted = this.extractTurnsFromResume(result);
    const turns = extracted.turns;
    if (Array.isArray(turns)) {
      const last = turns.at(-1);
      st.questions.restore(turns);
      const current = this.engine.getTurns(st.id);
      const active = !inactive(result.thread.status);
      const materialized = this.materializeRawTurns(turns, active, current);
      let next: Turn[];
      if (extracted.paginated || st.paginated || st.olderCursor !== null || extracted.olderCursor !== null) {
        const merged = mergePaginatedTailTurns({
          prevTurns: current,
          tailTurns: materialized,
          tailOlderCursor: extracted.olderCursor,
          prevOlderCursor: st.olderCursor,
          prevOldestLoadedSeq: st.oldestLoadedSeq,
        });
        next = merged.turns;
        st.olderCursor = merged.olderCursor;
        st.oldestLoadedSeq = merged.oldestLoadedSeq;
        st.paginated = extracted.paginated || st.paginated;
      } else {
        next = materialized.map((t, i) => ({ ...t, seq: i + 1 }));
        st.olderCursor = null;
        st.oldestLoadedSeq = next[0]?.seq ?? null;
      }
      if (!turnsContentEqual(current, next)) this.engine.resetTimelineEpoch(st.id, next);
      st.turn = active && validTurnId(last?.id) && (last.status === "inProgress" || last.status === "running")
        ? { id: last.id, interrupted: false } : null;
    }
    this.syncHeader(st);
  }

  async getSnapshot(
    params: { session_id: ID; max_turns?: number; include_commands?: boolean; slot_kinds?: SlotKind[] },
    ctx: CallOptions,
  ): Promise<Snapshot> {
    const st = await this.resolveState(params.session_id, {
      maxTurns: params.max_turns,
      signal: ctx.signal,
    });
    await this.ensureHydrated(st, {
      maxTurns: params.max_turns ?? DEFAULT_HYDRATE_TURNS,
      signal: ctx.signal,
    });
    this.flush();
    await this.followDesktop(st);
    await this.readGoal(st);
    await this.syncFeatures(st);
    const snap = this.engine.getSnapshot(st.id, params.max_turns ?? 50, {
      ...(params.include_commands !== undefined ? { includeCommands: params.include_commands } : {}),
      ...(params.slot_kinds !== undefined ? { slotKinds: params.slot_kinds } : {}),
    });
    const bounded = boundTurnsByBytes(snap.turns, snap.has_more || Boolean(st.olderCursor));
    return {
      ...snap,
      turns: bounded.turns,
      has_more: bounded.has_more,
    };
  }

  async getTimeline(
    params: { session_id: ID; slot_id?: ID; epoch?: string; before_turn_seq?: number; max_turns: number },
    ctx: CallOptions,
  ): Promise<TimelineSlice> {
    const st = await this.resolveState(params.session_id, { signal: ctx.signal });
    await this.ensureHydrated(st, { signal: ctx.signal });
    this.flush();
    if (params.slot_id === undefined) {
      const currentEpoch = this.engine.getEpoch(st.id);
      if (params.epoch !== undefined && params.epoch !== currentEpoch) {
        throw new AapError("epoch_mismatch", `Session epoch mismatch: expected ${currentEpoch}, got ${params.epoch}`);
      }
      const requested = Math.max(0, Math.floor(params.max_turns));
      if (requested > 0 && st.olderCursor) {
        const localTurns = this.engine.getTurns(st.id);
        const matching =
          params.before_turn_seq !== undefined
            ? localTurns.filter((t) => t.seq < params.before_turn_seq!).length
            : localTurns.length;
        if (matching < requested) {
          await this.loadOlderTurns(st, requested - matching, ctx.signal);
        }
      }
      const slice = this.engine.getTimeline({
        session_id: st.id,
        ...(params.epoch !== undefined ? { epoch: params.epoch } : {}),
        ...(params.before_turn_seq !== undefined ? { before_turn_seq: params.before_turn_seq } : {}),
        max_turns: params.max_turns,
      });
      const bounded = boundTurnsByBytes(slice.turns, slice.has_more || Boolean(st.olderCursor));
      return {
        ...slice,
        turns: bounded.turns,
        has_more: bounded.has_more,
      };
    }
    return this.engine.getTimeline({
      session_id: st.id,
      slot_id: params.slot_id,
      ...(params.epoch !== undefined ? { epoch: params.epoch } : {}),
      ...(params.before_turn_seq !== undefined ? { before_turn_seq: params.before_turn_seq } : {}),
      max_turns: params.max_turns,
    });
  }

  async *watchSession(
    params: { session_id: ID; max_turns?: number; include_commands?: boolean; slot_kinds?: SlotKind[] },
    ctx: CallOptions,
  ): AsyncIterable<WatchEvent> {
    const existedBeforeResolve = this.states.has(params.session_id);
    const st = await this.resolveState(params.session_id, {
      maxTurns: params.max_turns,
      signal: ctx.signal,
    });
    const alreadyHydrated = existedBeforeResolve && st.hydration !== null;
    await this.ensureHydrated(st, {
      maxTurns: params.max_turns ?? DEFAULT_HYDRATE_TURNS,
      signal: ctx.signal,
    });
    if (st.exists && !st.turn && !st.compacting && alreadyHydrated) {
      if (st.lockedByOtherWriter || !st.resumed) {
        await this.syncThreadState(st, { forceEmit: false }).catch(() => undefined);
      }
    }
    await this.followDesktop(st);
    await this.readGoal(st);
    await this.syncFeatures(st);
    for await (const ev of this.engine.watchSession(st.id, params.max_turns ?? 50, ctx.signal, {
      ...(params.include_commands !== undefined ? { includeCommands: params.include_commands } : {}),
      ...(params.slot_kinds !== undefined ? { slotKinds: params.slot_kinds } : {}),
    })) {
      if (ev.type === "snapshot") {
        const bounded = boundTurnsByBytes(ev.snapshot.turns, ev.snapshot.has_more || Boolean(st.olderCursor));
        yield {
          ...ev,
          snapshot: {
            ...ev.snapshot,
            turns: bounded.turns,
            has_more: bounded.has_more,
          },
        };
      } else {
        yield ev;
      }
    }
  }

  async getCommands(params: { session_id: ID }, _ctx: CallOptions): Promise<{ commands: Command[] }> {
    const st = await this.resolveState(params.session_id);
    await this.ensureHydrated(st);
    await this.discover(st);
    return { commands: this.engine.getCommands(st.id) };
  }

  async getSlots(params: { session_id: ID; kinds?: SlotKind[] }, _ctx: CallOptions): Promise<{ slots: SlotSummary[] }> {
    const st = await this.resolveState(params.session_id);
    await this.ensureHydrated(st);
    this.indexChildren(st);
    return { slots: this.engine.getSlots(st.id, params.kinds) };
  }

  async *watchSlots(
    params: { session_id: ID; kinds?: SlotKind[] },
    ctx: CallOptions,
  ): AsyncIterable<SlotsWatchEvent> {
    const st = await this.resolveState(params.session_id);
    await this.ensureHydrated(st);
    this.indexChildren(st);
    yield* this.engine.watchSlots(st.id, params.kinds, ctx.signal);
  }

  async getSlot(params: { session_id: ID; slot_id: ID; max_turns?: number }, _ctx: CallOptions): Promise<SlotSnapshot> {
    const st = await this.resolveState(params.session_id);
    await this.ensureHydrated(st);
    this.indexChildren(st);
    if (params.slot_id.startsWith("subagent:")) await this.children.read(this.children.lookup(st.id, params.slot_id));
    return this.engine.getSlotSnapshot(st.id, params.slot_id, params.max_turns ?? 50);
  }

  async *watchSlot(
    params: { session_id: ID; slot_id: ID; max_turns?: number },
    ctx: CallOptions,
  ): AsyncIterable<SlotWatchEvent> {
    const st = await this.resolveState(params.session_id);
    await this.ensureHydrated(st);
    this.indexChildren(st);
    if (params.slot_id.startsWith("subagent:")) await this.children.read(this.children.lookup(st.id, params.slot_id));
    yield* this.engine.watchSlot(st.id, params.slot_id, params.max_turns ?? 50, ctx.signal);
  }

  protected async ensureHydrated(
    st: SessionState,
    opts?: { maxTurns?: number; signal?: AbortSignal },
  ): Promise<void> {
    const alreadyHydrated = st.hydration !== null;
    if (!st.hydration) {
      st.hydration = this.hydrate(st, opts).catch((err: unknown) => {
        st.hydration = null;
        throw AapError.fromUnknown(err);
      });
    }
    await st.hydration;
    if (
      alreadyHydrated &&
      typeof opts?.maxTurns === "number" &&
      Number.isFinite(opts.maxTurns) &&
      opts.maxTurns > 0 &&
      st.olderCursor
    ) {
      const desired = clampTurnsPageLimit(opts.maxTurns);
      const loaded = this.engine.getTurns(st.id).length;
      if (loaded < desired) {
        await this.loadOlderTurns(st, desired - loaded, opts.signal);
      }
    }
  }

  protected async loadOlderTurns(st: SessionState, targetAdditionalTurns: number, signal?: AbortSignal): Promise<void> {
    if (!st.exists || !st.olderCursor || targetAdditionalTurns <= 0) return;
    while (st.olderLoading) {
      await st.olderLoading;
      if (signal?.aborted) {
        throw new AapError("cancelled", "Timeline request was cancelled", { retryable: true });
      }
      if (!st.olderCursor) return;
    }
    const run = (async (): Promise<void> => {
      let added = 0;
      const fallbackIso = this.engine.hasSession(st.id) ? this.engine.getSession(st.id).updated_at : undefined;
      while (st.olderCursor && added < targetAdditionalTurns) {
        if (signal?.aborted) {
          throw new AapError("cancelled", "Timeline request was cancelled", { retryable: true });
        }
        const currentCursor = st.olderCursor;
        const limit = clampTurnsPageLimit(targetAdditionalTurns - added);
        const page = await readOlderTurnsPage(this.rpc, st.threadId, currentCursor, limit, {
          ...(signal ? { signal } : {}),
        });
        st.olderCursor = page.nextCursor && page.nextCursor !== currentCursor ? page.nextCursor : null;
        if (page.turns.length === 0) {
          if (!page.nextCursor) break;
          continue;
        }
        await st.history.prepare(this.rpc, page.turns);
        st.questions.restore(page.turns);
        const materialized = this.materializeRawTurns(
          page.turns,
          st.lockedByOtherWriter || !st.resumed,
          [],
          fallbackIso,
        );
        const fresh = materialized.filter((t) => !this.engine.getTurn(st.id, t.id));
        if (fresh.length === 0) {
          if (!page.nextCursor) break;
          continue;
        }
        const currentTurns = this.engine.getTurns(st.id);
        const anchorSeq = st.oldestLoadedSeq ?? currentTurns[0]?.seq ?? PAGINATED_BASE_SEQ;
        const startSeq = anchorSeq - fresh.length;
        if (startSeq < 1) {
          const combined = [...fresh, ...currentTurns].map((t, i) => ({
            ...t,
            seq: (st.olderCursor ? PAGINATED_BASE_SEQ : 1) + i,
          }));
          this.engine.resetTimelineEpoch(st.id, combined);
          st.oldestLoadedSeq = combined[0]?.seq ?? null;
          added += fresh.length;
          continue;
        }
        for (let i = 0; i < fresh.length; i += 1) {
          const seq = startSeq + i;
          this.engine.upsertTurn(
            st.id,
            { ...fresh[i]!, seq },
            { silent: true, preserveUpdatedAt: true },
          );
        }
        st.oldestLoadedSeq = startSeq;
        added += fresh.length;
        for (const turn of fresh) {
          for (const item of turn.items) {
            const ids = item.ext?.["codex/children"];
            if (!Array.isArray(ids) || st.history.inheritedItem(turn.id, item.id, true)) continue;
            this.children.link(st.id, turn.id, {
              id: item.id,
              type: "collabAgentToolCall",
              receiverThreadIds: ids,
              senderThreadId: item.ext?.["codex/sender"],
              tool: item.ext?.["codex/tool"],
            }, true);
          }
        }
      }
    })();
    st.olderLoading = run;
    try {
      await run;
    } finally {
      if (st.olderLoading === run) st.olderLoading = null;
    }
  }

  /** Set while a stored thread is replayed into the timeline: the turn being filled. */
  protected replay: ID | null = null;

  protected mapHistoryItem(item: any, seq: number, done: boolean): TimelineItem | null {
    if (!item || typeof item.id !== "string") return null;
    const id = item.id as string;
    const extra = extraItem(item, seq, done);
    if (extra) return extra;
    switch (item.type) {
      case "userMessage": return userMessage(item, seq);
      case "collabAgentToolCall": return collaboration(item, seq, done);
      case "agentMessage":
        if (typeof item.text === "string" && item.text.trim()) {
          return { id, seq, type: "message", parts: [{ type: "text", text: item.text }] };
        }
        return null;
      case "reasoning": {
        const text = [...(item.summary ?? []), ...(item.content ?? [])].join("\n").trim();
        return text ? { id, seq, type: "thinking", text } : null;
      }
      case "plan":
        return typeof item.text === "string" && (done || item.text.trim())
          ? { id, seq, type: "message", parts: [{ type: "text", text: item.text }] }
          : null;
      case "commandExecution":
        return {
          id,
          seq,
          type: "tool",
          title: this.clipText(String(item.command ?? "Shell"), 120),
          kind: "execute",
          status: done ? (item.status === "completed" && (item.exitCode ?? 0) === 0 ? "completed" : "failed") : "in_progress",
          input: { command: item.command, cwd: item.cwd },
          ...(done ? { output: { output: item.aggregatedOutput ?? "", exit_code: item.exitCode ?? null } } : {}),
        };
      case "fileChange": {
        const changes: any[] = Array.isArray(item.changes) ? item.changes : [];
        return {
          id,
          seq,
          type: "tool",
          title: changes.length === 1 ? `Edit ${changes[0].path}` : `Edit ${changes.length} files`,
          kind: "edit",
          status: done ? (item.status === "completed" ? "completed" : "failed") : "in_progress",
          input: { paths: changes.map((c) => c.path) },
          locations: changes.filter((c) => typeof c.path === "string" && c.path).map((c) => ({ path: c.path })),
          diffs: changes.filter((c) => typeof c.path === "string" && c.path).map((c) => ({ path: c.path, new_text: String(c.diff ?? "") })),
        };
      }
      case "mcpToolCall":
        return {
          id,
          seq,
          type: "tool",
          title: `${item.server}: ${item.tool}`,
          kind: "mcp",
          status: done ? (item.status === "completed" && !item.error ? "completed" : "failed") : "in_progress",
          input: item.arguments,
          ...(done ? { output: item.error ? { error: item.error.message } : item.result } : {}),
        };
      case "dynamicToolCall":
        return {
          id,
          seq,
          type: "tool",
          title: String(item.tool ?? "Tool"),
          kind: "other",
          status: done ? (item.success === false ? "failed" : "completed") : "in_progress",
          input: item.arguments,
          ...(done ? { output: item.contentItems } : {}),
        };
      case "webSearch":
        return {
          id,
          seq,
          type: "tool",
          title: this.clipText(`Search ${String(item.query ?? "")}`.trim(), 120),
          kind: "search",
          status: done ? "completed" : "in_progress",
          input: { query: item.query },
        };
      case "imageView":
        return { id, seq, type: "tool", title: `View ${String(item.path ?? "image")}`, kind: "read", status: "completed", input: { path: item.path } };
      case "contextCompaction":
        return {
          id, seq, type: "notice", kind: "compaction", title: "Context compacted",
          ...(item.completedAtMs != null ? { ext: { "aap/status": "completed" } } : {}),
        };
      default:
        return null;
    }
  }

  protected materializeRawTurns(
    turns: readonly any[],
    allowInProgress = false,
    prevTurns: readonly Turn[] = [],
    fallbackIso?: string,
  ): Turn[] {
    const prevById = new Map(prevTurns.map((t) => [t.id, t]));
    const out: Turn[] = [];
    for (let turnSeq = 0; turnSeq < turns.length; turnSeq += 1) {
      const t = turns[turnSeq];
      const id = String(t.id);
      const prev = prevById.get(id);
      const turnInProgress = allowInProgress && (t.status === "inProgress" || t.status === "running");
      const status: Turn["status"] =
        t.status === "failed"
          ? "error"
          : t.status === "interrupted"
            ? "interrupted"
            : turnInProgress
              ? "running"
              : "completed";
      const parsedStart = this.toOptionalIso(t.startedAt);
      const parsedEnd = this.toOptionalIso(t.completedAt);
      const startedAt = parsedStart ?? prev?.started_at ?? fallbackIso ?? new Date().toISOString();
      const endedAt = turnInProgress
        ? undefined
        : parsedEnd ?? parsedStart ?? prev?.ended_at ?? startedAt;
      const items: TimelineItem[] = [];
      let itemSeq = 0;
      for (const rawItem of t.items ?? []) {
        const itemDone = !turnInProgress || (rawItem?.status !== "inProgress" && rawItem?.status !== "in_progress");
        const mapped = this.mapHistoryItem(rawItem, itemSeq, itemDone);
        if (mapped) {
          items.push(mapped);
          itemSeq += 1;
        }
      }
      out.push({
        id,
        seq: turnSeq,
        status,
        started_at: startedAt,
        ...(endedAt !== undefined ? { ended_at: endedAt } : {}),
        ...(status === "error"
          ? { error: { code: "codex_error", message: String(t.error?.message ?? "Codex stopped with an error"), retryable: false } }
          : {}),
        checkpoint: { files_restorable: false },
        items,
      });
    }
    return out;
  }

  protected replayTurns(
    st: SessionState,
    turns: readonly any[],
    pagination?: { olderCursor: string | null; paginated: boolean },
  ): void {
    st.questions.restore(turns);
    const fallbackIso = this.engine.hasSession(st.id) ? this.engine.getSession(st.id).updated_at : undefined;
    const materialized = this.materializeRawTurns(
      turns,
      st.lockedByOtherWriter || !st.resumed,
      [],
      fallbackIso,
    );
    const olderCursor = pagination?.olderCursor ?? null;
    const paginated = pagination?.paginated ?? false;
    const existingTurns = this.engine.getTurns(st.id);

    if (olderCursor !== null && existingTurns.length === 0) {
      let firstSeq: number | null = null;
      for (let i = 0; i < materialized.length; i += 1) {
        const seq = PAGINATED_BASE_SEQ + i;
        if (firstSeq === null) firstSeq = seq;
        this.engine.upsertTurn(
          st.id,
          { ...materialized[i]!, seq },
          { silent: true, preserveUpdatedAt: true },
        );
      }
      st.olderCursor = olderCursor;
      st.oldestLoadedSeq = firstSeq ?? PAGINATED_BASE_SEQ;
      st.paginated = true;
      return;
    }

    for (const turn of materialized) {
      const existing = this.engine.getTurn(st.id, turn.id);
      this.engine.upsertTurn(
        st.id,
        {
          ...turn,
          seq: existing?.seq ?? this.engine.allocateTurnSeq(st.id),
        },
        { silent: true, preserveUpdatedAt: true },
      );
    }
    const after = this.engine.getTurns(st.id);
    st.olderCursor = olderCursor;
    st.oldestLoadedSeq = after[0]?.seq ?? null;
    st.paginated = paginated;
  }

  /**
   * Synchronizes timeline and metadata from `codex app-server`.
   * - When the session is unlocked, uses read-only `thread/read(includeTurns: false)` + bounded
   *   `thread/turns/list` (falling back to legacy `thread/read(includeTurns: true)` only on older servers)
   *   so reloading or re-opening never mutates the rollout file or hydrates unbounded history.
   * - When the session is already known to be locked by another Codex writer, probes `thread/resume`
   *   (with `initialTurnsPage`) to detect lock release and falls back to read-only pagination while locked.
   * Preserves already-loaded older pages on paginated threads and updates atomically without blanking turns.
   */
  protected syncThreadState(
    st: SessionState,
    opts: { forceEmit?: boolean; clearSlots?: boolean } = {},
  ): Promise<{ unlocked: boolean; changed: boolean }> {
    if (st.syncing) return st.syncing;
    const task = (async (): Promise<{ unlocked: boolean; changed: boolean }> => {
      if (!st.exists || st.turn || st.compacting) {
        return { unlocked: false, changed: false };
      }
      const wasLocked = st.lockedByOtherWriter;
      const wasProviderUnavailable = st.providerUnavailable;
      if (wasProviderUnavailable) {
        await this.refreshProviderCatalog();
        this.syncProviderAvailability(st);
      }
      const prevModel = st.model;
      const prevEffort = st.effort;
      const prevTurns = this.engine.getTurns(st.id);
      const syncLimit = clampTurnsPageLimit(Math.max(prevTurns.length, DEFAULT_HYDRATE_TURNS));
      let rawTurns: any[] | undefined;
      let tailOlderCursor: string | null = null;
      let tailPaginated = false;
      let readFallbackTurns: any[] | undefined;
      let metaPatch: Partial<Session> = {};

      if (wasLocked && !st.providerUnavailable) {
        try {
          const resumed = await this.ensureResumed(st, {
            force: true,
            excludeTurns: !this.turnsListUnsupported,
            ...(this.turnsListUnsupported
              ? {}
              : { initialTurnsPage: { limit: syncLimit, sortDirection: "desc", itemsView: "full" } }),
          });
          if (resumed) {
            const extracted = this.extractTurnsFromResume(resumed);
            if (
              extracted.turns !== undefined &&
              (extracted.paginated || extracted.turns.length > 0 || !resumed.thread?.preview?.trim())
            ) {
              rawTurns = extracted.turns;
              tailOlderCursor = extracted.olderCursor;
              tailPaginated = extracted.paginated;
            }
            if (resumed.thread) metaPatch = this.applyThreadReadMeta(st, resumed.thread);
          }
        } catch (err) {
          if (isThreadLockedError(err)) {
            st.lockedByOtherWriter = true;
            st.resumed = false;
          } else if (isModelProviderNotConfiguredError(err)) {
            st.providerUnavailable = true;
            st.resumed = false;
            const missing = extractUnconfiguredModelProvider(err);
            if (missing) st.threadModelProvider = missing;
          } else if (isRolloutMissingError(err) && prevTurns.length === 0) {
            rawTurns = [];
          } else {
            throw err;
          }
        }
      }

      if (rawTurns === undefined) {
        let readUnsupported = false;
        try {
          const head = await readThreadMetadataAndRecentTurns(this.rpc, st.threadId, {
            maxTurns: syncLimit,
            turnsListUnsupported: this.turnsListUnsupported,
            onTurnsListUnsupported: () => { this.turnsListUnsupported = true; },
            allowResumeFallbackForUnprojected: !st.revertedToEmpty && !wasLocked && !st.providerUnavailable,
          });
          if (head.thread) {
            metaPatch = this.applyThreadReadMeta(st, head.thread);
            if (head.turns !== undefined) {
              rawTurns = head.turns;
              tailOlderCursor = head.olderCursor;
              tailPaginated = head.paginated;
            } else {
              readFallbackTurns = Array.isArray(head.thread.turns) ? head.thread.turns : undefined;
            }
          } else {
            rawTurns = [];
          }
        } catch (err) {
          if (isRolloutMissingError(err) && prevTurns.length === 0) {
            rawTurns = [];
          } else if (isMethodUnsupportedError(err) && !wasLocked) {
            readUnsupported = true;
          } else {
            throw err;
          }
        }

        if (rawTurns === undefined && !wasLocked && !st.providerUnavailable) {
          try {
            const useInitialPage = !readUnsupported && !this.turnsListUnsupported;
            const resumed = await this.ensureResumed(st, {
              force: true,
              excludeTurns: useInitialPage,
              ...(useInitialPage
                ? { initialTurnsPage: { limit: syncLimit, sortDirection: "desc", itemsView: "full" } }
                : {}),
            });
            const extracted = this.extractTurnsFromResume(resumed);
            if (extracted.turns !== undefined) {
              rawTurns = extracted.turns;
              tailOlderCursor = extracted.olderCursor;
              tailPaginated = extracted.paginated;
              if (resumed?.thread) metaPatch = this.applyThreadReadMeta(st, resumed.thread);
            } else {
              rawTurns = prevTurns.length > 0 ? undefined : (readFallbackTurns ?? []);
            }
          } catch (err) {
            if (isThreadLockedError(err)) {
              st.lockedByOtherWriter = true;
              st.resumed = false;
              rawTurns = prevTurns.length > 0 ? undefined : (readFallbackTurns ?? []);
            } else if (isModelProviderNotConfiguredError(err)) {
              st.providerUnavailable = true;
              st.resumed = false;
              const missing = extractUnconfiguredModelProvider(err);
              if (missing) st.threadModelProvider = missing;
              rawTurns = prevTurns.length > 0 ? undefined : (readFallbackTurns ?? []);
            } else if (isRolloutMissingError(err) && prevTurns.length === 0) {
              rawTurns = [];
            } else if (readUnsupported) {
              throw err;
            } else {
              rawTurns = prevTurns.length > 0 ? undefined : (readFallbackTurns ?? []);
            }
          }
        }
      }

      if (rawTurns) await st.history.prepare(this.rpc, rawTurns);
      if (st.turn || st.compacting) {
        return { unlocked: false, changed: false };
      }

      const cur = this.engine.getSession(st.id);
      const materialized =
        rawTurns !== undefined
          ? this.materializeRawTurns(
              rawTurns,
              st.lockedByOtherWriter || !st.resumed,
              prevTurns,
              cur.updated_at,
            )
          : undefined;
      let nextTurns = prevTurns;
      if (materialized !== undefined) {
        if (tailPaginated || st.paginated || st.olderCursor !== null || tailOlderCursor !== null) {
          const merged = mergePaginatedTailTurns({
            prevTurns,
            tailTurns: materialized,
            tailOlderCursor,
            prevOlderCursor: st.olderCursor,
            prevOldestLoadedSeq: st.oldestLoadedSeq,
          });
          nextTurns = merged.turns;
          st.olderCursor = merged.olderCursor;
          st.oldestLoadedSeq = merged.oldestLoadedSeq;
          st.paginated = tailPaginated || st.paginated;
        } else {
          nextTurns = materialized.map((t, i) => ({ ...t, seq: i + 1 }));
          st.olderCursor = null;
          st.oldestLoadedSeq = nextTurns[0]?.seq ?? null;
        }
      }
      const turnsChanged = materialized !== undefined && !turnsContentEqual(prevTurns, nextTurns);
      const lockChanged = wasLocked !== st.lockedByOtherWriter || wasProviderUnavailable !== st.providerUnavailable;
      const metaChanged =
        st.model !== prevModel ||
        st.effort !== prevEffort ||
        (metaPatch.title !== undefined && metaPatch.title !== cur.title) ||
        (metaPatch.updated_at !== undefined && metaPatch.updated_at !== cur.updated_at) ||
        (metaPatch.cwd !== undefined && metaPatch.cwd !== cur.cwd);

      if (opts.clearSlots) {
        for (const slot of this.engine.getSnapshot(st.id, 0).slots) {
          this.engine.deleteSlot(st.id, slot.id);
        }
      }
      if (rawTurns) st.questions.restore(rawTurns);
      if (opts.forceEmit || turnsChanged) {
        this.engine.resetTimelineEpoch(st.id, nextTurns);
      }
      if (opts.forceEmit || lockChanged || metaChanged) {
        this.syncHeader(st, metaPatch);
      }
      st.hydration = Promise.resolve();
      return {
        unlocked: wasLocked && !st.lockedByOtherWriter,
        changed: turnsChanged || lockChanged || metaChanged,
      };
    })().finally(() => {
      if (st.syncing === task) st.syncing = null;
    });
    st.syncing = task;
    return task;
  }

  /**
   * Loads a stored thread's metadata + bounded tail of recent turns via read-only
   * `thread/read(includeTurns: false)` + `thread/turns/list` (falling back to legacy `thread/read(includeTurns: true)`
   * only on older Codex servers) so passively viewing a large historical conversation never calls `thread/resume`
   * or serializes megabytes of older rollout history.
   */
  protected async hydrate(
    st: SessionState,
    opts?: { maxTurns?: number; signal?: AbortSignal },
  ): Promise<void> {
    if (!st.exists || st.turn) return;
    const prevModel = st.model;
    const prevEffort = st.effort;
    let turns: any[] | undefined;
    let olderCursor: string | null = null;
    let paginated = false;
    let resumed: ThreadResumeResult | null = null;
    let metaPatch: Partial<Session> = {};
    let readUnsupported = false;

    try {
      const head = await readThreadMetadataAndRecentTurns(this.rpc, st.threadId, {
        maxTurns: opts?.maxTurns,
        signal: opts?.signal,
        turnsListUnsupported: this.turnsListUnsupported,
        onTurnsListUnsupported: () => { this.turnsListUnsupported = true; },
        allowResumeFallbackForUnprojected: !st.revertedToEmpty,
      });
      if (head.thread) {
        metaPatch = this.applyThreadReadMeta(st, head.thread);
      }
      turns = head.turns;
      olderCursor = head.olderCursor;
      paginated = head.paginated;
    } catch (err) {
      if (isRolloutMissingError(err) && this.engine.getTurns(st.id).length === 0) {
        return;
      }
      if (isMethodUnsupportedError(err)) {
        readUnsupported = true;
      } else {
        throw err;
      }
    }

    if (turns === undefined && !st.providerUnavailable) {
      try {
        const useInitialPage = !readUnsupported && !this.turnsListUnsupported;
        resumed = await this.ensureResumed(st, {
          excludeTurns: useInitialPage,
          ...(useInitialPage
            ? {
                initialTurnsPage: {
                  limit: clampTurnsPageLimit(opts?.maxTurns),
                  sortDirection: "desc",
                  itemsView: "full",
                },
              }
            : {}),
          signal: opts?.signal,
        });
      } catch (err) {
        if (isThreadLockedError(err)) {
          st.lockedByOtherWriter = true;
          st.resumed = false;
          turns = [];
        } else if (isModelProviderNotConfiguredError(err)) {
          st.providerUnavailable = true;
          st.resumed = false;
          const missing = extractUnconfiguredModelProvider(err);
          if (missing) st.threadModelProvider = missing;
          turns = [];
        } else if (isRolloutMissingError(err) && this.engine.getTurns(st.id).length === 0) {
          return;
        } else if (readUnsupported) {
          throw err;
        } else {
          turns = [];
        }
      }
      if (resumed) {
        const extracted = this.extractTurnsFromResume(resumed);
        if (extracted.turns !== undefined) {
          turns = extracted.turns;
          olderCursor = extracted.olderCursor;
          paginated = extracted.paginated;
        }
        if (resumed.thread) metaPatch = this.applyThreadReadMeta(st, resumed.thread);
      }
    }

    if (turns) await st.history.prepare(this.rpc, turns);
    if (st.turn) return;
    this.replayTurns(st, turns ?? [], { olderCursor, paginated });
    const cur = this.engine.getSession(st.id);
    const headerChanged =
      Boolean(resumed) ||
      st.lockedByOtherWriter ||
      st.providerUnavailable ||
      st.model !== prevModel ||
      st.effort !== prevEffort ||
      (metaPatch.cwd !== undefined && metaPatch.cwd !== cur.cwd) ||
      (metaPatch.title !== undefined && metaPatch.title !== cur.title) ||
      (metaPatch.updated_at !== undefined && metaPatch.updated_at !== cur.updated_at);
    if (headerChanged) {
      this.syncHeader(st, metaPatch);
    }
  }

  protected policyFor(mode: string, cwd: string): { approvalPolicy: string; sandbox: string; sandboxPolicy: Record<string, unknown>; reviewer?: string } {
    const writable = { type: "workspaceWrite", writableRoots: [cwd], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
    if (mode === "auto") return { approvalPolicy: "on-request", sandbox: "workspace-write", sandboxPolicy: writable, reviewer: "auto_review" };
    if (mode === "bypass") return { approvalPolicy: "never", sandbox: "danger-full-access", sandboxPolicy: { type: "dangerFullAccess" }, reviewer: "user" };
    return { approvalPolicy: "on-request", sandbox: "workspace-write", sandboxPolicy: writable, reviewer: "user" };
  }

  protected toInput(parts: Parameters<AapHandler["send"]>[0]["parts"], command?: Parameters<AapHandler["send"]>[0]["command"], features?: Features): unknown[] {
    const input: unknown[] = [];
    const skill = command && features?.skills.get(command.id.replace(/^skill:/, ""));
    if (skill) {
      input.push({ type: "skill", name: skill.name, path: skill.path });
      input.push({ type: "text", text: ("$" + skill.name + " " + (command?.args ?? "")).trim(), text_elements: [] });
    } else if (command?.id.startsWith("skill:")) throw new AapError("invalid_argument", "Skill unavailable");
    else if (command) input.push({ type: "text", text: formatSlashCommandLine(command), text_elements: [] });
    const imageExts = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
    // Place user text/snippets/file_refs before attachments so Codex's thread.preview starts with the user's message
    // and never glues a leading `@<attachment-path>` onto user text without whitespace.
    const ordered = [
      ...parts.filter((p) => p.type !== "attachment"),
      ...parts.filter((p) => p.type === "attachment"),
    ];
    for (const p of ordered) {
      if (p.type === "text") {
        if (p.text) input.push({ type: "text", text: p.text, text_elements: [] });
      } else if (p.type === "snippet") {
        const header = p.source_path ? `${p.source_path}\n` : "";
        input.push({
          type: "text",
          text: `${header}\`\`\`${p.language ?? ""}\n${p.text}\n\`\`\``,
          text_elements: [],
        });
      } else if (p.type === "file_ref") {
        const range = p.start_line ? `#L${p.start_line}${p.end_line ? `-${p.end_line}` : ""}` : "";
        input.push({ type: "text", text: `@${p.path}${range}`, text_elements: [] });
      } else if (p.type === "attachment") {
        const isImage =
          (typeof p.media_type === "string" && p.media_type.startsWith("image/")) ||
          imageExts.has(extname(p.path).toLowerCase());
        if (isImage) {
          input.push({ type: "localImage", path: p.path });
        } else {
          input.push({ type: "text", text: `@${p.path}`, text_elements: [] });
        }
      }
    }
    return input;
  }

  async send(params: Parameters<AapHandler["send"]>[0], _ctx: CallOptions): Promise<SendResult> {
    const st = await this.resolveState(params.session_id);
    if (st.reverting) throw new AapError("busy", "Reverting history");
    const shownMode = st.mode;
    if (params.slot_id) {
      await this.ensureHydrated(st);
      this.indexChildren(st);
      if (st.lockedByOtherWriter) throw lockedByOtherWriterError();
      if (st.providerUnavailable) throw providerUnavailableError(st.threadModelProvider);
      if (params.delivery === "queue" || params.command) throw new AapError("unsupported_capability", "Child queues and commands unavailable");
      const child = this.children.lookup(st.id, params.slot_id);
      return this.engine.deduplicateSend(st.id, params.client_msg_id, () =>
        this.children.send(child, this.toInput(params.parts), params.client_msg_id, params.delivery === "steer"));
    }
    await this.ensureHydrated(st);
    await this.followDesktop(st);
    if (st.lockedByOtherWriter && this.rpc instanceof DesktopRouter) await this.syncThreadState(st);
    if (st.lockedByOtherWriter) throw lockedByOtherWriterError();
    if (st.providerUnavailable) throw providerUnavailableError(st.threadModelProvider);
    if (!st.modeOverridden && higherAccess(shownMode, st.mode)) {
      st.mode = shownMode;
      this.syncHeader(st);
    }
    return this.engine.deduplicateSend(st.id, params.client_msg_id, async () => {
      const delivery = params.delivery ?? "auto";
      if (params.command) await this.discover(st);
      if (delivery === "queue") {
        if (!st.exists || !st.threadId) return this.enqueue(st, params);
        if (!st.resumed) await this.ensureResumed(st);
        if (st.features.queue === undefined) await st.features.refreshQueue(st.threadId);
        if (st.features.queue) {
          const input = this.toInput(params.parts, params.command, st.features);
          const result = await st.features.add(st.threadId, input, params.client_msg_id);
          this.syncHeader(st);
          return result;
        }
        return this.enqueue(st, params);
      }
      if (st.turn) {
        try { return await this.steer(st, params); }
        catch (err) {
          if (delivery !== "auto" || st.turn || !(err instanceof AapError) || !rejectedSteer(err.cause)) throw err;
          return this.startTurn(st, params);
        }
      }
      if (st.compacting) throw new AapError("busy", "Compaction is starting; wait or queue your message");
      if (delivery === "steer") throw new AapError("invalid_argument", "Cannot steer: no active turn");
      return this.startTurn(st, params);
    });
  }

  protected enqueue(st: SessionState, input: Pick<Parameters<AapHandler["send"]>[0], "client_msg_id" | "parts" | "command">): SendResult {
    const id = `q_${randomUUID()}`;
    this.engine.setQueued(st.id, [
      ...this.engine.getQueued(st.id),
      { id, client_msg_id: input.client_msg_id, parts: input.parts, ...(input.command ? { command: input.command } : {}), created_at: new Date().toISOString() },
    ]);
    if (!st.turn) void this.drainQueue(st);
    return { outcome: "queued", queue_id: id };
  }

  protected async drainQueue(st: SessionState): Promise<void> {
    if (st.turn || st.features.queue) return;
    const queued = this.engine.getQueued(st.id);
    const next = queued[0];
    if (!next) return;
    this.engine.setQueued(st.id, queued.slice(1));
    try {
      await this.startTurn(st, { client_msg_id: next.client_msg_id ?? next.id, parts: next.parts, ...(next.command ? { command: next.command } : {}) });
    } catch (err) {
      this.engine.setQueued(st.id, [next, ...this.engine.getQueued(st.id)]);
      this.options.onStderr?.(`queued message not delivered: ${AapError.fromUnknown(err).message}`);
    }
  }

  protected async startTurn(st: SessionState, input: Pick<Parameters<AapHandler["send"]>[0], "client_msg_id" | "parts" | "command">, nativeInput?: unknown[]): Promise<SendResult> {
    const items = nativeInput ?? this.toInput(input.parts, input.command, st.features);
    if (items.length === 0) throw new AapError("invalid_argument", "Nothing to send");
    const policy = this.policyFor(st.mode, st.cwd);
    if (!st.exists) {
      const started = await this.rpc.request<{ thread: { id: string } }>("thread/start", {
        cwd: st.cwd,
        ...(st.model ? { model: st.model } : {}),
        approvalPolicy: policy.approvalPolicy,
        sandbox: policy.sandbox,
        approvalsReviewer: policy.reviewer,
      });
      st.threadId = String(started.thread.id);
      st.exists = true;
      st.resumed = true;
    }
    if (st.startingTurn) throw new AapError("busy", "A turn is starting", { retryable: true });
    const early: NonNullable<SessionState["startingTurn"]> = [];
    st.startingTurn = early;
    try {
      return await this.submitTurn(st, input, items);
    } finally {
      st.startingTurn = undefined;
      for (const event of early) this.onNotification(event.method, event.params);
    }
  }

  private async submitTurn(
    st: SessionState,
    input: Pick<Parameters<AapHandler["send"]>[0], "client_msg_id" | "parts" | "command">,
    items: unknown[],
  ): Promise<SendResult> {
    const res = await this.withResumedThread(st, () => {
      const activePolicy = this.policyFor(st.mode, st.cwd);
      const model = st.model ?? this.catalog?.defaultModel ?? this.catalog?.models[0]?.id;
      return this.rpc.request<{ turn: { id: string } }>("turn/start", {
        threadId: st.threadId,
        input: items,
        ...st.features.settings(model, st.effort),
        clientUserMessageId: input.client_msg_id,
        cwd: st.cwd,
        ...(st.model ? { model: st.model } : {}),
        ...(st.effort ? { effort: st.effort } : {}),
        approvalPolicy: activePolicy.approvalPolicy,
        sandboxPolicy: activePolicy.sandboxPolicy,
        ...(activePolicy.reviewer ? { approvalsReviewer: activePolicy.reviewer } : {}),
      });
    });
    const turnId = String(res.turn.id);
    st.turn = { id: turnId, interrupted: false };
    this.engine.upsertTurn(st.id, {
      id: turnId,
      seq: this.engine.allocateTurnSeq(st.id),
      status: "running",
      started_at: new Date().toISOString(),
      checkpoint: { files_restorable: false },
      items: [],
    });
    const itemId = `u_${turnId}`;
    const parts = displayParts(input.parts);
    this.engine.upsertItem(st.id, turnId, {
      id: itemId,
      seq: this.engine.allocateItemSeq(st.id, turnId),
      type: "user",
      client_msg_id: input.client_msg_id,
      ...(input.command ? { command: input.command } : {}),
      parts,
    });
    const text = parts.map((p) => (p.type === "text" ? p.text : "")).join(" ");
    const firstAttachment = parts.find((p) => p.type === "attachment");
    const attachmentLabel =
      firstAttachment?.type === "attachment"
        ? (firstAttachment.name?.trim() || attachmentBaseName(firstAttachment.path))
        : "";
    const previewSeed = text.trim() || attachmentLabel;
    const title = this.engine.getSession(st.id).title === "New conversation" && previewSeed ? this.clipText(previewSeed, 60) : undefined;
    this.syncHeader(st, title ? { title } : {});
    return { outcome: "started", turn_id: turnId, item_id: itemId };
  }

  protected async steer(st: SessionState, input: Pick<Parameters<AapHandler["send"]>[0], "client_msg_id" | "parts" | "command">, nativeInput?: unknown[]): Promise<SendResult> {
    const turn = st.turn;
    if (!turn) throw new AapError("invalid_argument", "Cannot steer: no active turn");
    const items = nativeInput ?? this.toInput(input.parts, input.command, st.features);
    if (items.length === 0) throw new AapError("invalid_argument", "Nothing to send");
    (st.steering ??= new Set()).add(input.client_msg_id);
    try {
      await this.rpc.request("turn/steer", { threadId: st.threadId, input: items, clientUserMessageId: input.client_msg_id, expectedTurnId: turn.id });
    } catch (err) {
      if (rejectedSteer(err)) {
        if (st.turn === turn) {
          turn.rejected = true;
          this.finishTurn(st, "interrupted", undefined, false);
        }
        throw new AapError("invalid_argument", "Cannot steer: no active turn", { cause: err });
      }
      throw new AapError("invalid_argument", `Cannot steer: ${rpcErrorMessage(err)}`, { cause: err });
    } finally {
      st.steering.delete(input.client_msg_id);
    }
    const itemId = `u_${randomUUID()}`;
    this.engine.upsertItem(st.id, turn.id, {
      id: itemId,
      seq: this.engine.allocateItemSeq(st.id, turn.id),
      type: "user",
      client_msg_id: input.client_msg_id,
      ...(input.command ? { command: input.command } : {}),
      parts: displayParts(input.parts),
    });
    return { outcome: "steered", turn_id: turn.id, item_id: itemId };
  }

  async cancelQueued(params: { session_id: ID; queue_id: ID }, _ctx: CallOptions): Promise<{ ok: true }> {
    const st = await this.resolveState(params.session_id);
    const queued = this.engine.getQueued(st.id);
    if (st.features.queue) {
      await st.features.remove(st.threadId, params.queue_id);
      this.syncHeader(st);
      return { ok: true };
    }
    const next = queued.filter((q) => q.id !== params.queue_id);
    if (next.length === queued.length) throw new AapError("not_found", `Queued message not found: ${params.queue_id}`);
    this.engine.setQueued(st.id, next);
    return { ok: true };
  }

  async promoteQueued(params: { session_id: ID; queue_id: ID; mode: "steer" | "interrupt_and_send" }, _ctx: CallOptions): Promise<SendResult> {
    const st = await this.resolveState(params.session_id);
    const queued = this.engine.getQueued(st.id);
    const message = queued.find((q) => q.id === params.queue_id);
    if (!message) throw new AapError("not_found", `Queued message not found: ${params.queue_id}`);
    if (st.features.queue && !st.turn) {
      const { turn } = await this.rpc.request<{ turn: { id: string } }>("thread/queue/start", {
        threadId: st.threadId, queuedSubmissionId: params.queue_id,
      });
      if (!this.engine.getTurn(st.id, turn.id)) this.ensureTurnFor(st, turn.id);
      const existing = this.engine.getTurn(st.id, turn.id)?.items.find(item => item.type === "user");
      const itemId = existing?.id ?? "u_" + turn.id;
      if (!existing) this.engine.upsertItem(st.id, turn.id, {
        id: itemId, seq: this.engine.allocateItemSeq(st.id, turn.id), type: "user",
        client_msg_id: message.client_msg_id, parts: message.parts,
      });
      await st.features.refreshQueue(st.threadId).catch(() => undefined);
      return { outcome: "started", turn_id: turn.id, item_id: itemId };
    }
    const nativeInput = st.features.queuedInput.get(params.queue_id);
    if (st.features.queue) await st.features.remove(st.threadId, params.queue_id);
    else this.engine.setQueued(st.id, queued.filter((q) => q.id !== params.queue_id));
    const input = { client_msg_id: message.client_msg_id ?? message.id, parts: message.parts, ...(message.command ? { command: message.command } : {}) };
    if (st.turn && params.mode === "steer") {
      const active = st.turn;
      try { return await this.steer(st, input, nativeInput); }
      catch (err) {
        // The deleted submission was definitely rejected. An unknown delivery
        // (timeout or disconnect) must never trigger another write.
        if (!(err instanceof AapError) || !rejectedSteer(err.cause)) throw err;
        if (!st.turn && !active.rejected) return this.startTurn(st, input, nativeInput);
        // A final notification is still in flight or another turn has begun.
        if (nativeInput) return st.features.add(st.threadId, nativeInput, input.client_msg_id);
        return this.enqueue(st, input);
      }
    }
    if (st.turn) await this.interruptAndWait(st);
    return this.startTurn(st, input, nativeInput);
  }

  async interrupt(params: { session_id: ID; slot_id?: ID }, _ctx: CallOptions): Promise<{ ok: true }> {
    const st = await this.resolveState(params.session_id);
    if (params.slot_id) {
      await this.ensureHydrated(st);
      this.indexChildren(st);
      if (st.lockedByOtherWriter) throw lockedByOtherWriterError();
      if (st.providerUnavailable) throw providerUnavailableError(st.threadModelProvider);
      const child = await this.children.control(this.children.lookup(st.id, params.slot_id));
      if (child.active) await this.rpc.request("turn/interrupt", { threadId: child.threadId, turnId: child.active });
      return { ok: true };
    }
    await this.interruptAndWait(st);
    return { ok: true };
  }

  protected async interruptAndWait(st: SessionState): Promise<void> {
    const turn = st.turn;
    if (!turn) return;
    turn.interrupted = true;
    try {
      await this.rpc.request("turn/interrupt", { threadId: st.threadId, turnId: turn.id });
    } catch {
      // The turn ended on its own; the notification path finishes it.
    }
    const started = Date.now();
    while (st.turn === turn) {
      if (Date.now() - started > 5000) {
        this.finishTurn(st, "interrupted");
        break;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    }
  }

  protected finishTurn(st: SessionState, status: "completed" | "interrupted" | "error", error?: { code: string; message: string; retryable: boolean }, drain = true): void {
    const active = st.turn;
    if (!active) return;
    this.flush();
    for (const [id, acc] of this.texts) if (acc.sessionId === st.id) this.texts.delete(id);
    for (const [id, acc] of this.toolOutputs) if (acc.sessionId === st.id) this.toolOutputs.delete(id);
    st.turn = null;
    st.compacting = false;
    const tokensBefore = st.pendingCompactTokensBefore;
    st.pendingCompactTokensBefore = undefined;
    this.cancelPending(st.id, "turn");
    const planId = "plan_" + active.id;
    if (this.engine.getSlots(st.id, ["checklist"]).some(slot => slot.id === planId && slot.status === "running")) {
      const plan = this.engine.getSlotSnapshot(st.id, planId);
      if (plan.kind === "checklist") this.engine.upsertChecklistSlot(st.id, {
        ...plan.slot, status: status === "error" ? "failed" : status === "interrupted" ? "cancelled" : "ready",
        updated_at: new Date().toISOString(),
      }, plan.entries);
    }
    const turn = this.engine.getTurn(st.id, active.id);
    if (turn) {
      const tokensAfter = status === "completed" ? this.engine.getSession(st.id).usage?.context_used_tokens : undefined;
      const items = turn.items.map((it) => {
        if (it.type === "tool" && (it.status === "pending" || it.status === "in_progress")) {
          return { ...it, status: status === "completed" ? ("completed" as const) : ("failed" as const) };
        }
        if (it.type === "notice" && it.kind === "compaction") {
          // Only settle unfinished notices. A later error in this turn cannot undo a successful compaction.
          const ext = { ...it.ext };
          if (ext["aap/status"] === "running") {
            ext["aap/status"] = status === "error" ? "failed" : status === "interrupted" ? "cancelled" : "completed";
          }
          if (tokensBefore != null && tokensAfter != null && !ext["aa/compaction"]) {
            ext["aa/compaction"] = { tokens_before: tokensBefore, tokens_after: tokensAfter };
          }
          return { ...it, title: ext["aap/status"] === "completed" ? "Context compacted" : "Context compaction stopped", ext };
        }
        return it;
      });
      this.engine.upsertTurn(st.id, { ...turn, items, status, ended_at: new Date().toISOString(), ...(status === "error" && error ? { error } : {}) });
    }
    this.syncHeader(st, { status: "idle" });
    if (st.autoTitle === "pending") {
      st.autoTitle = undefined;
      if (status === "completed" && turn?.items.some((item) => item.type === "user")) {
        void this.generateTitle(st, active.id);
      }
    }
    if (drain) void this.drainQueue(st);
  }

  /** A sample reuses the current model and context without sending a message or creating a second turn. */
  private async generateTitle(st: SessionState, turnId: ID): Promise<void> {
    st.autoTitle = "sampling";
    const eligible = () => st.autoTitle === "sampling" && this.states.get(st.id) === st &&
      !this.closed && st.resumed && !st.lockedByOtherWriter && this.options.shouldAutoTitle?.(st.id);
    try {
      if (!eligible()) return;
      const sample = await this.rpc.request<{ sourceTurnId: string; text: string | null }>("thread/sample", {
        threadId: st.threadId,
        expectedTurnId: turnId,
        disableMcp: true,
        prompt: "Write a concise conversation title describing the user's main task in the language of their request. " +
          "Return only the title, one line under 60 characters, without quotes or Markdown. Never call tools, output file or workspace paths, or include secrets.",
      });
      if (!eligible() || sample.sourceTurnId !== turnId || typeof sample.text !== "string") return;
      const title = sample.text.trim();
      if (!title || /[\p{Cc}\u2028\u2029]/u.test(title) || Array.from(title).length > 80 || isRawPathTitle(title, st.cwd)) return;

      // Another client can rename the thread without a notification. Never resume a closed thread for a title.
      const { thread } = await this.rpc.request<{ thread: { name?: string | null } }>("thread/read", {
        threadId: st.threadId, includeTurns: false,
      });
      if (thread.name || !eligible()) return;
      await this.rpc.request("thread/name/set", { threadId: st.threadId, name: title });
      if (eligible()) this.engine.updateSession(st.id, (cur) => ({ ...cur, title }));
    } catch {
      // Older app-servers lack thread/sample. Keep the first-message preview on any failure.
    } finally {
      st.autoTitle = undefined;
    }
  }

  /** Re-derives capabilities and selections from the adapter's state and publishes the session header. */
  protected syncHeader(st: SessionState, patch: Partial<Session> = {}): Session {
    const busy = Boolean(st.turn || st.compacting);
    if (st.revertedToEmpty && this.engine.getTurns(st.id).length) st.revertedToEmpty = false;
    return this.engine.updateSession(st.id, (cur) => {
      const ext = this.mergeProviderExt(patch.ext ?? cur.ext, st);
      return {
        ...cur,
        ...patch,
        status: busy ? "running" : cur.status === "error" ? "error" : "idle",
        capabilities: buildCodexCapabilities({
          running: busy,
          noRevert: st.noRevert,
          locked: st.lockedByOtherWriter,
          providerUnavailable: st.providerUnavailable,
        }),
        selections: this.selectionsFor(st),
        commands: buildCodexCommands({
          running: busy,
          exists: st.exists && !st.revertedToEmpty,
          locked: st.lockedByOtherWriter,
          providerUnavailable: st.providerUnavailable,
        }).concat(st.features.commands(busy || st.lockedByOtherWriter || st.providerUnavailable)),
        actions: this.sessionActions(st),
        ext,
      };
    });
  }

  async setSelections(
    params: { session_id: ID; values: Record<string, SelectionValue> },
    _ctx: CallOptions,
  ): Promise<{ selections: Selection[] }> {
    const st = await this.resolveState(params.session_id);
    if (st.lockedByOtherWriter) throw lockedByOtherWriterError();
    if (st.providerUnavailable) throw providerUnavailableError(st.threadModelProvider);
    const catalog = await this.loadCatalog();
    if (params.values.collaboration !== undefined) await st.features.load(st.cwd);
    const next = resolveSelections(withCurrentModel(catalog, st.model, st.effort), st.features.modes, params.values, st);
    if (next.model !== undefined) st.model = next.model;
    st.effort = next.effort;
    if (next.collaboration !== undefined) st.features.collaboration = next.collaboration;
    if (next.mode !== undefined) {
      st.mode = next.mode;
      st.modeOverridden = true;
    }
    return { selections: this.syncHeader(st).selections };
  }

  async runCommand(
    params: { session_id: ID; command_id: string; args?: string },
    _ctx: CallOptions,
  ): Promise<{ notice?: string }> {
    const st = await this.resolveState(params.session_id);
    await this.ensureHydrated(st);
    if (st.lockedByOtherWriter) throw lockedByOtherWriterError();
    const cmdId = params.command_id.replace(/^\/+/u, "").toLowerCase();
    if (cmdId !== "compact") {
      if (st.turn || st.compacting || st.startingTurn) throw new AapError("busy", "A turn is running");
      if (st.providerUnavailable) throw providerUnavailableError(st.threadModelProvider);
      await this.discover(st);
      if (cmdId === "review") {
        if (!st.features.review) throw new AapError("unsupported_capability", "Review unavailable");
        const instructions = params.args?.trim();
        const result = await this.withResumedThread(st, () => this.rpc.request<{ turn: { id: string } }>("review/start", {
          threadId: st.threadId, delivery: "inline", target: instructions ? { type: "custom", instructions } : { type: "uncommittedChanges" },
        })).catch(err => {
          if (!isMethodUnsupportedError(err) && !rpcErrorMessage(err).includes("unknown variant")) throw err;
          st.features.review = false;
          this.syncHeader(st);
          throw new AapError("unsupported_capability", "Review unavailable");
        });
        if (!this.engine.getTurn(st.id, result.turn.id)) this.ensureTurnFor(st, result.turn.id);
        return {};
      }
      const skill = st.features.skills.get(params.command_id.replace(/^skill:|^\//, ""));
      if (skill) {
        await this.send({ session_id: st.id, client_msg_id: randomUUID(), parts: [],
          command: { id: "skill:" + skill.name, name: skill.name, args: params.args } }, _ctx);
        return {};
      }
      throw new AapError("invalid_argument", `Unknown Codex command: ${params.command_id}`);
    }
    if (params.args?.trim()) {
      throw new AapError("invalid_argument", "Codex /compact does not accept arguments");
    }
    if (st.turn || st.compacting) {
      throw new AapError("busy", "A turn is running; wait for it to finish before compacting");
    }
    if (!st.exists || !st.threadId || st.revertedToEmpty) {
      throw new AapError("invalid_argument", "Nothing to compact: the conversation has not started yet");
    }
    st.compacting = true;
    st.pendingCompactTokensBefore = this.engine.getSession(st.id).usage?.context_used_tokens;
    this.syncHeader(st);
    try {
      await this.withResumedThread(st, () =>
        this.rpc.request("thread/compact/start", { threadId: st.threadId }),
      );
    } catch (err) {
      st.compacting = false;
      st.pendingCompactTokensBefore = undefined;
      this.syncHeader(st);
      throw AapError.fromUnknown(err);
    }
    return {};
  }

}
