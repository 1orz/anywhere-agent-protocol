import type { HistoryWindow } from "./native/pages.js";
import { acpReplayIndex, boundWatchSnapshot, loadingPreview } from "./native/local-history.js";
import { modeSelection } from "./native/mode.js";
import { families } from "./native/models.js";
import { serverPath } from "./native/server.js";
import { NativeRuntime } from "./native/runtime.js";
import { installAgySidecar } from "./native/plugin.js";
import type { NativeOptions } from "./native/server.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import * as path from "node:path";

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
  type ChecklistEntry,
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
  type UsageSummary,
  type WatchEvent,
} from "@anywhere-labs/aap";
import {
  mapElicitationInputToContent,
  type ElicitationRequestedSchema,
} from "@anywhere-labs/aap/adapters";

import { createProcessAgyCliRunner, groupAgyModelFamilies, type AgyCliRunner } from "./cli-runner.js";
import { JsonRpcRemoteError, type AgyReverseRequestContext } from "./jsonrpc.js";
import {
  DEFAULT_AGY_COMMANDS,
  aapPartsToAgyPrompt,
  acpModeForPreset,
  agyBlockToAapPart,
  agyErrorToAapError,
  buildAgyCapabilities,
  buildAgySessionActions,
  buildFallbackConfigOptions,
  buildPreSessionSelections,
  classifyAgyDomainError,
  extractBelongsToAppDataDir,
  flattenConfigOptionValues,
  isAgyUpdateStepsTool,
  mapAgyAuthMethods,
  mapAgyCommands,
  mapAgyPlanEntries,
  mapElicitationToInteraction,
  mapLiveSelections,
  mapPermissionRequestToInteraction,
  mergeAgyToolCallIntoItem,
  parseAgyModelSlugForConfig,
  parseAgyUpdateStepsInput,
} from "./mapper.js";
import {
  DEFAULT_PRIMARY_APP_DATA_DIR,
  DEFAULT_SECONDARY_APP_DATA_DIR,
  agySettingsPath,
  deleteIdleConversationFiles,
  extractAgyCompactionSummary,
  findConversationFileAppDataDir,
  hasAnyConversationFilesOnDiskSync,
  hasPrecompactBackupSync,
  hasSessionContentSync,
  hasTranscriptFileSync,
  inferSessionAppDataDir,
  isAgyPermissionPreset,
  readAgySettingsPresetSync,
  readAnnotationSync,
  readBrainDocumentSlot,
  readBrainLogSlot,
  readBrainSlotSummaries,
  readBrainSubagentSlot,
  readChildConversationIdsSync,
  readStoreIndex,
  readTranscriptCheckpointsTail,
  readTranscriptFile,
  readTranscriptFileSizeSync,
  readTranscriptLastModel,
  readTranscriptMetadata,
  resolveTranscriptPathSync,
  watchDirectoriesDebounced,
  writeAgySettingsPreset,
  writeAnnotationPatch,
  type AgyPermissionPreset,
  type DiscoveredSubagentRef,
  type ParsedTranscriptMetadata,
  type TranscriptCheckpoint,
} from "./store.js";
import type {
  AgyAvailableCommand,
  AgyContentBlock,
  AgyCustomAgentEntry,
  AgyElicitationParams,
  AgyInitializeResult,
  AgyModelFamily,
  AgyPlanEntry,
  AgyPromptResult,
  AgyPromptUsage,
  AgyRequestPermissionParams,
  AgySessionConfigOption,
  AgySessionListEntry,
  AgySessionModeState,
  AgySessionSetupResult,
  AgySessionUpdatePayload,
  AgyToolCall,
} from "./types.js";
import {
  AgyWorkerPool,
  DEFAULT_AGY_CLIENT_INFO,
  buildWorkerKey,
  type AgyWorkerInstance,
  type AgyWorkerSpawner,
} from "./worker-pool.js";

// @@SECTION imports-extra (filled by later edits)

/**
 * App data dir of the throwaway `agy acp` worker that reports the model catalog through `session/new`.
 * It must stay separate from the user's real dirs (`antigravity-cli`, `antigravity`): a probe session
 * in a real dir is never deleted by `session/close` and would surface as an unasked "Untitled session".
 */
const CATALOG_PROBE_APP_DATA_DIR = "antigravity-catalog-probe";

/** The first line of a conversation's preview, as a title candidate (Antigravity caps previews itself). */
function previewTitle(preview: string | undefined): string | undefined {
  const line = preview?.split("\n").map((part) => part.trim()).find(Boolean);
  return line ? line.slice(0, 80) : undefined;
}

export interface AgyAdapterOptions {
  agentId?: string;
  agentTitle?: string;
  agyCommand?: string;
  native?: NativeOptions;
  /** Extra arguments for the optional ACP transport. */
  acpArgs?: readonly string[];
  defaultCwd?: string;
  geminiDir?: string;
  primaryAppDataDir?: string;
  secondaryAppDataDirs?: readonly string[];
  /** App data directory for newly created sessions. Defaults to `primaryAppDataDir`. */
  createAppDataDir?: string;
  env?: NodeJS.ProcessEnv;
  clientInfo?: { name: string; version: string };
  cliRunner?: AgyCliRunner;
  /** Defaults to native. A legacy spawner implies ACP unless transport is explicit. */
  transport?: "native" | "acp";
  spawner?: AgyWorkerSpawner;
  initTimeoutMs?: number;
  catalogCacheTtlMs?: number;
  onStderr?: (line: string) => void;
  /** Called once when the primary `agy acp` worker exits on its own (not on `close()`). */
  onExit?: (reason: string) => void;
}

function tryCanonicalizeCwd(cwd: string): string {
  try {
    return realpathSync(cwd);
  } catch {
    return cwd;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface ManagedTurnAccumulator {
  turnId: ID;
  slotId?: ID;
  activeUserItemId?: ID;
  /** Live sends echoed this user message back as `user_message_chunk`; swallow the echo, bind stable_id. */
  pendingLiveUserEchoItemIds: ID[];
  echoedUserMessageIds: Set<string>;
  activeMessageItemId?: ID;
  activeMessageByNativeId: Map<string, ID>;
  activeThoughtItemId?: ID;
  activeThoughtByNativeId: Map<string, ID>;
  activeToolByToolCallId: Map<string, ID>;
  /** Lightweight counters so `splitTurnIfNeeded` avoids cloning the whole turn on every user chunk. */
  itemCount: number;
  hasNonUser: boolean;
  firstUserIsCompact: boolean;
  /** True when this turn was triggered by `/compact` (or `compact_context`), so we emit & enrich a compaction notice. */
  isCompactTurn?: boolean;
  compactionNoticeId?: ID;
  checkpointIds?: Map<ID, ID>;
  compactionTrigger?: "manual" | "auto";
  tokensBeforeCompact?: number;
  lastCompletedCompactionNotice?: { id: ID; seq: number; tokensBefore?: number; trigger?: "manual" | "auto" };
  startedAtMs?: number;
}

type AapCompactionStatus = "running" | "completed" | "failed" | "cancelled";

function parseAgyCompactionStatus(raw: unknown): AapCompactionStatus {
  if (typeof raw !== "string") return "completed";
  const normalized = raw.trim().toLowerCase();
  if (
    normalized === "running" ||
    normalized === "in_progress" ||
    normalized === "started" ||
    normalized === "pending" ||
    normalized === "generating"
  ) {
    return "running";
  }
  if (normalized === "failed" || normalized === "error") return "failed";
  if (normalized === "cancelled" || normalized === "canceled" || normalized === "interrupted") return "cancelled";
  return "completed";
}

function parseAgyCompactionTrigger(raw: unknown): "manual" | "auto" | undefined {
  if (typeof raw !== "string") return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "manual" || normalized === "auto") return normalized;
  return undefined;
}

function compactionTitleForStatus(status: AapCompactionStatus, explicit?: unknown): string {
  if (typeof explicit === "string" && explicit.trim()) return explicit.trim();
  if (status === "running") return "Compacting context";
  if (status === "failed") return "Context compaction failed";
  if (status === "cancelled") return "Context compaction stopped";
  return "Conversation compacted";
}

function positiveIntOrUndefined(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? Math.trunc(raw) : undefined;
}

function isCompactUserText(text: string): boolean {
  return /^\/compact(?:\s|$)/iu.test(text.trim());
}

function isCompactCommandInput(input: Pick<DispatchSendInput, "parts" | "command">): boolean {
  if (input.command) {
    const name = input.command.name.replace(/^\/+/u, "").toLowerCase();
    const id = input.command.id.replace(/^\/+/u, "").toLowerCase();
    return name === "compact" || id === "compact";
  }
  return input.parts.length === 1 && input.parts[0]?.type === "text" && isCompactUserText(input.parts[0].text);
}

function isCompactUserItem(item: Turn["items"][number] | undefined): boolean {
  if (!item || item.type !== "user") return false;
  if (item.command) {
    const name = item.command.name.replace(/^\/+/u, "").toLowerCase();
    const id = item.command.id.replace(/^\/+/u, "").toLowerCase();
    if (name === "compact" || id === "compact") return true;
  }
  const text = item.parts
    .filter((p): p is Extract<ContentPart, { type: "text" }> => p.type === "text")
    .map((p) => p.text)
    .join("\n")
    .trim();
  return text.length > 0 && isCompactUserText(text);
}

function normalizeCompactionMatchText(text: string | undefined): string {
  if (!text) return "";
  return text
    .replace(/@\[[^\]]+\]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function compactionUserTextsMatch(a: string | undefined, b: string | undefined): boolean {
  const na = normalizeCompactionMatchText(a);
  const nb = normalizeCompactionMatchText(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const minLen = Math.min(na.length, nb.length);
  return minLen >= 12 && (na.includes(nb) || nb.includes(na));
}

function extractTurnUserTexts(turn: Turn): string[] {
  const texts: string[] = [];
  for (const item of turn.items) {
    if (item.type !== "user") continue;
    const text = item.parts
      .filter((p): p is Extract<ContentPart, { type: "text" }> => p.type === "text")
      .map((p) => p.text)
      .join("\n")
      .trim();
    if (text) texts.push(text);
  }
  if (texts.length > 1) {
    texts.push(texts.join("\n"));
  }
  return texts;
}

function turnMatchesCompactionUserText(turn: Turn, expected: string | undefined): boolean {
  if (!expected) return false;
  return extractTurnUserTexts(turn).some((text) => compactionUserTextsMatch(text, expected));
}

/**
 * Matches a chronological transcript event (compaction checkpoint or subagent invocation) to its
 * replayed parent user turn without falling back to the final turn when unmatched.
 */
function matchTranscriptAnchorToUserTurn(
  userTurns: readonly Turn[],
  cursor: number,
  anchor: { precedingUserText?: string; followingUserText?: string },
): number {
  const candidates: number[] = [];
  if (anchor.precedingUserText) {
    for (let i = cursor; i < userTurns.length; i++) {
      if (turnMatchesCompactionUserText(userTurns[i]!, anchor.precedingUserText)) {
        candidates.push(i);
      }
    }
  }

  if (candidates.length === 1) {
    return candidates[0]!;
  }
  if (candidates.length > 1) {
    if (anchor.followingUserText) {
      const byNextTurn = candidates.find(
        (i) =>
          i + 1 < userTurns.length &&
          turnMatchesCompactionUserText(userTurns[i + 1]!, anchor.followingUserText),
      );
      const bySameTurn =
        byNextTurn ??
        candidates.find((i) => turnMatchesCompactionUserText(userTurns[i]!, anchor.followingUserText));
      return bySameTurn ?? candidates[0]!;
    }
    return candidates[candidates.length - 1]!;
  }
  if (
    anchor.followingUserText &&
    normalizeCompactionMatchText(anchor.followingUserText).length >= 8
  ) {
    const startNext = Math.max(cursor + 1, 1);
    for (let j = startNext; j < userTurns.length; j++) {
      if (turnMatchesCompactionUserText(userTurns[j]!, anchor.followingUserText)) {
        return j - 1;
      }
    }
  }
  return -1;
}

interface PendingReverseInteraction {
  sessionId: ID;
  kind: "permission" | "elicitation";
  requestedSchema?: ElicitationRequestedSchema;
  resolveRpc: (result: unknown) => void;
}

type LazyBrainSlotSource =
  | { kind: "document"; filePath: string; name: string }
  | { kind: "log"; filePath: string; taskName: string }
  | { kind: "timeline"; childSessionId: string; ref?: DiscoveredSubagentRef };

interface ManagedSessionState {
  nativeMode?: AgyPermissionPreset;
  allowedModes?: AgyPermissionPreset[];
  mimeTypes?: string[];
  supportsRevert?: boolean;
  sessionId: ID;
  appDataDir: string;
  agentPersona?: string;
  cwd: string;
  title: string;
  createdAt: string;
  hydrated: boolean;
  resumed: boolean;
  everHydratedOnce: boolean;
  /** History came from `transcript.jsonl` because `session/load` was unavailable (busy / foreign app). */
  transcriptFallback: boolean;
  hydrating: Promise<void> | null;
  /** Set while `session/load` replays history so chunks build completed turns with preserved timestamps. */
  replaying: boolean;
  replayIndex?: ReturnType<typeof acpReplayIndex>;
  historyWindow?: HistoryWindow;
  /** Native diffs and checkpoints can arrive after replay. Index their owning turns. */
  nativeTools?: Map<ID, ID>;
  nativeBoundaries?: Map<ID, ID>;
  lastNativeTurn?: ID;
  hydratingUpdatedAt: string | null;
  running: boolean;
  /** Request keys of in-flight `session/prompt` calls (steering supersedes the earlier prompt on the same turn). */
  activePrompts: Set<ID>;
  configOptions: AgySessionConfigOption[];
  legacyModes: AgySessionModeState | null;
  commands: Command[];
  activeTurn: ManagedTurnAccumulator | null;
  subagentTurns: Map<ID, ManagedTurnAccumulator>;
  lazyBrainSlots: Map<ID, LazyBrainSlotSource>;
  hydratedBrainSlots: Set<ID>;
  slotWatchers: number;
  slotWatchStop: (() => void) | null;
  transcriptTailPath: string | null;
  transcriptTailOffset: number;
  seenLiveCheckpointSteps: Set<number>;
  liveCompactionWatchStop: (() => void) | null;
  liveCompactionPollTimer: ReturnType<typeof setInterval> | null;
  liveCompactionPollInFlight: boolean;
  lastContextUsedTokens?: number;
  pendingDropTokensBefore?: number;
}

interface CreateSessionMeta {
  appDataDir: string;
  cwd?: string;
  title?: string;
  createdAt?: string;
  updatedAt?: string;
  hydrated?: boolean;
  agentPersona?: string;
}

interface DispatchSendInput {
  session_id: ID;
  client_msg_id: string;
  parts: ContentPart[];
  command?: CommandInvocation;
}

function encodeSessionsCursor(offset: number): string {
  return Buffer.from(`o:${offset}`, "utf8").toString("base64url");
}

function decodeSessionsCursor(cursor: string | undefined): number {
  if (!cursor) return 0;
  try {
    const match = /^o:(\d+)$/u.exec(Buffer.from(cursor, "base64url").toString("utf8"));
    if (!match) throw new Error("malformed");
    return Number.parseInt(match[1]!, 10);
  } catch {
    throw new AapError("invalid_argument", `Invalid sessions cursor: ${cursor}`);
  }
}

function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new AapError("cancelled", "Operation cancelled"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new AapError("cancelled", "Operation cancelled"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function isUnsupportedMethod(err: unknown): boolean {
  return err instanceof JsonRpcRemoteError && err.code === -32601;
}

function nativeMessageId(update: unknown): string | undefined {
  if (!isRecord(update)) return undefined;
  const value = update.messageId;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

const STREAM_FLUSH_INTERVAL_MS = 40;

interface PendingDeltaItem {
  sessionId: ID;
  turnId: ID;
  slotId?: ID;
  item: TimelineItem;
  silent: boolean;
}

function pickUniqueTurnItemId(
  hasId: (id: string) => boolean,
  preferredId: string | undefined,
  fallbackPrefix: string,
  seq: number,
): string {
  if (preferredId && !hasId(preferredId)) return preferredId;
  const base = preferredId ? `${fallbackPrefix}_${preferredId}` : `${fallbackPrefix}_${seq}`;
  if (!hasId(base)) return base;
  return `${base}_${seq}`;
}

/**
 * Native AAP v0.1 adapter for Antigravity with per-directory Connect backends, annotation-backed
 * rename, CLI-backed conversation management and a transcript.jsonl hydration fallback.
 */
export class AgyAgentAdapter implements AapHandler {
  readonly engine = new AapSessionEngine();
  readonly geminiDir: string;
  readonly primaryAppDataDir: string;
  protected readonly secondaryAppDataDirs: readonly string[];
  protected createAppDataDirValue: string;
  protected readonly agentId: string;
  protected readonly agentTitle: string;
  protected readonly defaultCwd: string;
  protected readonly cli: AgyCliRunner;
  protected readonly pool: AgyWorkerPool;
  protected readonly catalogCacheTtlMs: number;
  protected init: AgyInitializeResult = { protocolVersion: 1 };
  protected authenticated = true;
  protected accountLabel?: string;
  protected fatalError?: string;
  protected permissionPreset: AgyPermissionPreset;
  protected readonly workersPendingRecycle = new Set<string>();

  protected readonly managedSessions = new Map<ID, ManagedSessionState>();
  protected readonly subagentParentMap = new Map<ID, ID>();
  protected readonly pendingInteractions = new Map<ID, PendingReverseInteraction>();
  protected readonly archivedIds = new Set<ID>();
  protected readonly deletedIds = new Set<ID>();
  protected readonly childIds = new Set<ID>();
  protected readonly listedIds = new Set<ID>();
  protected readonly createRequestCache = new Map<string, CreateSessionResponse>();
  protected catalogModels: { at: number; families: AgyModelFamily[] } | null = null;
  protected catalogAgents: { at: number; agents: AgyCustomAgentEntry[] } | null = null;
  protected catalogProbeInflight: Promise<AgyModelFamily[] | undefined> | null = null;
  /** Cross-restart copy of the last known model catalog, so the first inspect after a restart needs no probe. */
  private readonly catalogCacheFile: string;
  protected refreshing: Promise<void> | null = null;
  protected refreshingIncludesServer = false;
  protected closed = false;
  protected readonly pendingDeltas = new Map<string, PendingDeltaItem>();
  protected flushTimer: NodeJS.Timeout | null = null;

  private readonly acp: boolean;
  protected constructor(protected readonly options: AgyAdapterOptions) {
    this.acp = options.transport ? options.transport === "acp" : !!options.spawner;
    this.agentId = options.agentId ?? "antigravity";
    this.agentTitle = options.agentTitle ?? "Antigravity";
    this.defaultCwd = tryCanonicalizeCwd(options.defaultCwd ?? process.cwd());
    this.geminiDir = options.geminiDir ?? path.join(os.homedir(), ".gemini");
    this.primaryAppDataDir = options.primaryAppDataDir ?? DEFAULT_PRIMARY_APP_DATA_DIR;
    this.secondaryAppDataDirs =
      options.secondaryAppDataDirs ??
      (options.primaryAppDataDir
        ? options.primaryAppDataDir === DEFAULT_SECONDARY_APP_DATA_DIR
          ? [DEFAULT_PRIMARY_APP_DATA_DIR]
          : []
        : [DEFAULT_SECONDARY_APP_DATA_DIR]);
    const supportsDesktop = options.native?.managed || options.native?.desktop || options.native?.serverPath ||
      options.env?.AGY_LANGUAGE_SERVER || process.env.AGY_LANGUAGE_SERVER || serverPath();
    this.createAppDataDirValue = options.createAppDataDir?.trim() ||
      (this.acp || options.primaryAppDataDir || !supportsDesktop ? this.primaryAppDataDir : DEFAULT_SECONDARY_APP_DATA_DIR);
    this.permissionPreset = readAgySettingsPresetSync(this.geminiDir, this.primaryAppDataDir, options.acpArgs);
    // The catalog only changes when the account gains or loses models; fetching it costs a network
    // round trip or a language-server start, so keep it for minutes, not seconds.
    this.catalogCacheTtlMs = options.catalogCacheTtlMs ?? 10 * 60_000;
    const digest = createHash("sha256").update(`${this.geminiDir}\u0000${this.agentId}`).digest("hex").slice(0, 16);
    this.catalogCacheFile = path.join(os.tmpdir(), `aa-agy-${this.acp ? "model" : "native"}-catalog-${digest}.json`);
    this.loadCatalogCache();
    const agyCommand = options.agyCommand ?? process.env.AGY_BIN ?? "agy";
    this.cli = options.cliRunner ?? createProcessAgyCliRunner(agyCommand, { env: options.env });
    this.pool = new AgyWorkerPool({
      agyCommand,
      native: options.native,
      acpArgs: options.acpArgs,
      primaryAppDataDir: this.primaryAppDataDir,
      geminiDirFlag: options.geminiDir,
      defaultCwd: this.defaultCwd,
      env: options.env,
      clientInfo: options.clientInfo ?? DEFAULT_AGY_CLIENT_INFO,
      onStderr: options.onStderr,
      transport: this.acp ? "acp" : "native",
      spawner: this.acp ? options.spawner : undefined,
      initTimeoutMs: options.initTimeoutMs,
      onNotification: (worker, method, params) => this.handleWorkerNotification(worker, method, params),
      onRequest: (worker, method, params, ctx) => this.handleReverseRequest(worker, method, params, ctx),
      onPrimaryExit: (reason) => this.handlePrimaryExit(reason),
    });
    this.syncAgentDescriptor();
  }

  static async connect(options: AgyAdapterOptions = {}): Promise<AgyAgentAdapter> {
    const adapter = new AgyAgentAdapter(options);
    await adapter.start();
    return adapter;
  }

  protected async start(): Promise<void> {
    if (this.options.native?.installPlugin && !this.acp) {
      await installAgySidecar({
        directory: this.options.native.pluginDirectory ?? path.join(this.geminiDir, ".aap"),
        agyCommand: this.options.agyCommand ?? process.env.AGY_BIN,
        env: this.options.env,
        node: this.options.native.node,
      });
    }
    const primary = await this.pool.ensureWorker();
    this.init = primary.init;
    const tier = primary.init.agentCapabilities?._meta?.antigravity?.tier;
    if (tier && typeof tier === "object" && typeof tier.name === "string" && tier.name.trim()) {
      this.accountLabel = tier.name.trim();
    }
    this.fatalError = undefined;
    this.syncAgentDescriptor();
    if (primary.rpc instanceof NativeRuntime) return;
    // `agy acp initialize` returns without booting its internal language server backend; kick off a
    // lightweight warm-up RPC on the primary worker and any secondary app-data dir present on disk so
    // opening the first conversation does not wait ~2–3s for cold backend boot + OAuth + model fetch.
    void this.warmWorkerBackend(primary);
    for (const dir of this.appDataDirs()) {
      if (dir === this.primaryAppDataDir) continue;
      if (dir === this.createAppDataDirValue || this.hasLocalAppDataDir(dir)) {
        void this.ensureAndWarmWorker(dir);
      }
    }
  }

  get createAppDataDir(): string {
    return this.createAppDataDirValue;
  }

  setCreateAppDataDir(appDataDir: string): void {
    const normalized = appDataDir.trim() || this.primaryAppDataDir;
    if (this.createAppDataDirValue === normalized) return;
    this.createAppDataDirValue = normalized;
    this.syncAgentDescriptor();
    if (!this.closed) {
      void this.ensureAndWarmWorker(normalized);
    }
  }

  protected hasLocalAppDataDir(appDataDir: string): boolean {
    const base = path.join(this.geminiDir, appDataDir);
    return (
      existsSync(path.join(base, "conversation_summaries.db")) ||
      existsSync(path.join(base, "conversations"))
    );
  }

  protected async warmWorkerBackend(worker: AgyWorkerInstance): Promise<void> {
    if (this.closed || worker.rpc.isClosed) return;
    await worker.rpc.request("session/list", {}).catch(() => undefined);
  }

  protected async ensureAndWarmWorker(appDataDir: string, agentPersona?: string): Promise<void> {
    if (this.closed) return;
    try {
      const worker = await this.pool.ensureWorker(appDataDir, agentPersona);
      void this.warmWorkerBackend(worker);
    } catch {
      // Best-effort warm-up; subsequent direct calls surface real errors.
    }
  }

  async close(): Promise<void> {
    this.flushPendingDeltas();
    this.discardPendingDeltas();
    for (const st of this.managedSessions.values()) {
      this.stopLiveCompactionWatcher(st);
      this.disposeSlotWatcher(st);
    }
    this.closed = true;
    await this.pool.close();
  }

  // ── Streaming Delta Batching ─────────────────────────────────────────────────────────────────

  protected deltaKey(sessionId: ID, turnId: ID, itemId: ID, slotId?: ID): string {
    return `${sessionId}\u0000${slotId ?? ""}\u0000${turnId}\u0000${itemId}`;
  }

  protected getTurnItem(sessionId: ID, turnId: ID, itemId: ID, slotId?: ID): TimelineItem | undefined {
    const pending = this.pendingDeltas.get(this.deltaKey(sessionId, turnId, itemId, slotId));
    if (pending) return pending.item;
    return this.engine.getItem(sessionId, turnId, itemId, slotId);
  }

  protected hasTurnItem(sessionId: ID, turnId: ID, itemId: ID, slotId?: ID): boolean {
    if (this.pendingDeltas.has(this.deltaKey(sessionId, turnId, itemId, slotId))) return true;
    return this.engine.hasItem(sessionId, turnId, itemId, slotId);
  }

  protected scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => this.flushPendingDeltas(), STREAM_FLUSH_INTERVAL_MS);
    this.flushTimer.unref?.();
  }

  protected queueDeltaItem(
    sessionId: ID,
    turnId: ID,
    item: TimelineItem,
    options?: { slotId?: ID; silent?: boolean },
  ): void {
    const silent = Boolean(options?.silent);
    const key = this.deltaKey(sessionId, turnId, item.id, options?.slotId);
    const prev = this.pendingDeltas.get(key);
    this.pendingDeltas.set(key, {
      sessionId,
      turnId,
      slotId: options?.slotId,
      item,
      // If any buffered update was live (non-silent), keep it live on flush.
      silent: prev ? prev.silent && silent : silent,
    });
    if (!silent) {
      this.scheduleFlush();
    }
  }

  protected flushPendingDeltas(sessionId?: ID, slotId?: ID): void {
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
          this.engine.upsertItem(entry.sessionId, entry.turnId, entry.item, {
            ...(entry.slotId ? { slotId: entry.slotId } : {}),
            ...(entry.silent ? { silent: true } : {}),
          });
        } catch {
          // Turn or slot was reset/deleted before flush.
        }
      }
    }
    if (this.pendingDeltas.size === 0 && this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  protected discardPendingDeltas(sessionId?: ID): void {
    if (sessionId === undefined) {
      this.pendingDeltas.clear();
    } else {
      for (const [key, entry] of this.pendingDeltas.entries()) {
        if (entry.sessionId === sessionId) this.pendingDeltas.delete(key);
      }
    }
    if (this.pendingDeltas.size === 0 && this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  protected handlePrimaryExit(reason: string): void {
    this.fatalError = reason;
    this.syncAgentDescriptor();
    try {
      this.options.onExit?.(reason);
    } catch {
      // A listener's failure must not break worker teardown.
    }
  }

  private async checkAuth(signal?: AbortSignal, explicit = false) {
    if (this.acp || this.desktopBlocked) return;
    const worker = await this.pool.ensureWorker(this.createAppDataDirValue);
    if (!(worker.rpc instanceof NativeRuntime)) return;
    const result = await worker.rpc.auth(signal, explicit).catch(() => undefined);
    if (result) {
      this.authenticated = result.authenticated;
      this.accountLabel = result.label;
      this.syncAgentDescriptor();
      return result;
    }
  }

  private desktopBlocked = false;
  private async checkDesktop() {
    if (this.acp || this.createAppDataDirValue !== "antigravity") return;
    const worker = await this.pool.ensureWorker(this.createAppDataDirValue);
    if (!(worker.rpc instanceof NativeRuntime)) return;
    const blocked = !await worker.rpc.canCreate().catch(() => false);
    if (this.desktopBlocked !== blocked) {
      this.desktopBlocked = blocked;
      this.syncAgentDescriptor();
    }
  }

  protected syncAgentDescriptor(): void {
    const failed = this.fatalError !== undefined;
    const desc: AgentDescriptor = {
      id: this.agentId,
      title: this.agentTitle,
      ...(this.init.agentInfo?.version ? { version: this.init.agentInfo.version } : {}),
      protocol_version: AAP_PROTOCOL_VERSION,
      status: failed ? "error" : this.authenticated ? "ready" : "unauthenticated",
      ...(failed ? { error_message: this.fatalError } : {}),
      auth: {
        status: this.authenticated ? "authenticated" : "unauthenticated",
        ...(this.accountLabel ? { account_label: this.accountLabel } : {}),
        methods: mapAgyAuthMethods(this.init.authMethods),
      },
      capabilities: {
        create_session: this.desktopBlocked ? cap(true, false, "desktop_unavailable") : cap(true, this.authenticated && !failed, failed ? "agent_error" : this.authenticated ? undefined : "unauthenticated"),
        get_sessions: cap(true, true),
        watch_sessions: cap(true, true),
        inspect_context: cap(true, true),
      },
      ext: {
        ...(this.acp ? { "agy/acp_protocol_version": this.init.protocolVersion } : { "agy/transport": "connect" }),
        "agy/primary_app_data_dir": this.primaryAppDataDir,
        "agy/create_app_data_dir": this.createAppDataDirValue,
        "agy/app_data_dirs": this.appDataDirs(),
      },
    };
    this.engine.upsertAgent(desc);
  }

  protected async loadCatalog(
    signal?: AbortSignal,
  ): Promise<{ families: AgyModelFamily[]; agents: AgyCustomAgentEntry[] }> {
    const fresh = (at: number | undefined) => at !== undefined && Date.now() - at <= this.catalogCacheTtlMs;
    const pending: Array<Promise<void>> = [];
    const refreshInBackground = (refresh: () => Promise<void>) => {
      void refresh().catch(() => undefined);
    };
    // Known-but-stale catalogs are served as they are and refreshed behind the caller's back; only
    // the first-ever call has to wait. The two refreshes are independent and slow, so run them together.
    if (fresh(this.catalogModels?.at)) {
      // cached
    } else if (this.catalogModels) {
      refreshInBackground(() => this.refreshCatalogModels());
    } else {
      pending.push(this.refreshCatalogModels(signal));
    }
    if (!this.acp) {
      this.catalogAgents = { at: Date.now(), agents: [] };
    } else if (fresh(this.catalogAgents?.at)) {
      // cached
    } else if (this.catalogAgents) {
      refreshInBackground(() => this.refreshCatalogAgents());
    } else {
      pending.push(this.refreshCatalogAgents(signal));
    }
    await Promise.all(pending);
    return { families: this.catalogModels?.families ?? [], agents: this.catalogAgents?.agents ?? [] };
  }

  /**
   * Models come from the agent itself: a real session (`session/new` or `session/load`) reports its
   * catalog in `models.availableModels`, and the throwaway probe worker asks for one session on a
   * dir of its own. The CLI (`agy models`) is the last resort — it fetches over the network on every
   * call and its text output drifts from release to release.
   */
  private async refreshCatalogModels(signal?: AbortSignal): Promise<void> {
    const probed = await this.probeCatalogModels();
    if (probed && probed.length > 0) {
      this.catalogModels = { at: Date.now(), families: probed };
      this.persistCatalogCache();
      return;
    }
    if (!this.acp) return;
    try {
      const models = await this.cli.listModels(signal);
      this.catalogModels = { at: Date.now(), families: groupAgyModelFamilies(models) };
      this.persistCatalogCache();
    } catch (err) {
      if (err instanceof AapError && err.code === "cancelled") throw err;
      if (!this.catalogModels) this.catalogModels = { at: Date.now(), families: [] };
    }
  }

  private async refreshCatalogAgents(signal?: AbortSignal): Promise<void> {
    try {
      this.catalogAgents = { at: Date.now(), agents: await this.cli.listAgents(signal) };
      this.persistCatalogCache();
    } catch (err) {
      if (err instanceof AapError && err.code === "cancelled") throw err;
      if (!this.catalogAgents) this.catalogAgents = { at: Date.now(), agents: [] };
    }
  }

  /** A real session reports the account's full model catalog for free; reuse it for the pre-session pickers. */
  protected rememberModelCatalog(models: readonly { modelId: string; name: string }[], preferred?: string): void {
    if (models.length === 0) return;
    this.catalogModels = {
      at: Date.now(),
      families: this.acp ? groupAgyModelFamilies(models.map((m) => ({ modelId: m.modelId, displayName: m.name }))) : families(models, preferred),
    };
    this.persistCatalogCache();
  }

  /**
   * The catalog is stable for hours; a small file in the system temp dir keeps the first inspect
   * after a connector restart instant instead of paying a language-server start again.
   */
  private loadCatalogCache(): void {
    try {
      const raw = JSON.parse(readFileSync(this.catalogCacheFile, "utf8")) as {
        at?: unknown;
        families?: unknown;
        agentsAt?: unknown;
        agents?: unknown;
      };
      const fresh = (value: unknown) => {
        if (typeof value !== "string") return undefined;
        const at = Date.parse(value);
        // A week-old catalog may list models the account no longer has; let the probe rebuild it instead.
        return Number.isFinite(at) && Date.now() - at <= 7 * 24 * 60 * 60_000 ? at : undefined;
      };
      const modelsAt = fresh(raw.at);
      if (modelsAt !== undefined && Array.isArray(raw.families) && raw.families.length > 0 &&
          (this.acp || raw.families.some(f => typeof f?.defaultModelId === "string"))) {
        this.catalogModels = { at: modelsAt, families: raw.families as AgyModelFamily[] };
      }
      const agentsAt = fresh(raw.agentsAt);
      if (agentsAt !== undefined && Array.isArray(raw.agents)) {
        this.catalogAgents = { at: agentsAt, agents: raw.agents as AgyCustomAgentEntry[] };
      }
    } catch {
      // no cache yet (or unreadable): the probe will fill it
    }
  }

  private persistCatalogCache(): void {
    if (!this.catalogModels && !this.catalogAgents) return;
    try {
      writeFileSync(
        this.catalogCacheFile,
        JSON.stringify({
          ...(this.catalogModels && this.catalogModels.families.length > 0
            ? { at: new Date(this.catalogModels.at).toISOString(), families: this.catalogModels.families }
            : {}),
          ...(this.catalogAgents
            ? { agentsAt: new Date(this.catalogAgents.at).toISOString(), agents: this.catalogAgents.agents }
            : {}),
        }),
      );
    } catch {
      // best effort: a read-only temp dir must not break inspectContext
    }
  }

  /**
   * Starts a throwaway `agy acp` worker in {@link CATALOG_PROBE_APP_DATA_DIR}, opens one session to
   * read its model catalog, then kills the worker: a live one holds a full language server (~260MB),
   * too much to keep around for a model list. Concurrent callers share one probe.
   */
  private probeCatalogModels(): Promise<AgyModelFamily[] | undefined> {
    if (!this.catalogProbeInflight) {
      this.catalogProbeInflight = this.runCatalogProbe().finally(() => {
        this.catalogProbeInflight = null;
      });
    }
    return this.catalogProbeInflight;
  }

  private async runCatalogProbe(): Promise<AgyModelFamily[] | undefined> {
    if (!this.acp) {
      const worker = await this.pool.ensureWorker(this.createAppDataDirValue);
      if (worker.rpc instanceof NativeRuntime) {
        const catalog = await worker.rpc.catalog().catch(() => undefined);
        if (catalog?.availableModels?.length) return families(catalog.availableModels, catalog.currentModelId);
      }
      return undefined;
    }
    let worker: AgyWorkerInstance | null = null;
    try {
      worker = await this.pool.ensureWorker(CATALOG_PROBE_APP_DATA_DIR);
      const setup = await worker.rpc.request<AgySessionSetupResult>(
        "session/new",
        { cwd: this.defaultCwd, mcpServers: [] },
        AbortSignal.timeout(60_000),
      );
      const sessionId =
        typeof setup?.sessionId === "string" && setup.sessionId.trim() ? setup.sessionId.trim() : undefined;
      if (sessionId) {
        await worker.rpc.request("session/close", { sessionId }, AbortSignal.timeout(5_000)).catch(() => undefined);
      }
      const models = setup?.models?.availableModels ?? [];
      if (models.length === 0) return undefined;
      return groupAgyModelFamilies(models.map((m) => ({ modelId: m.modelId, displayName: m.name })));
    } catch {
      return undefined;
    } finally {
      await worker?.rpc.close().catch(() => undefined);
    }
  }

  protected cachedAgents(): AgyCustomAgentEntry[] {
    return this.catalogAgents?.agents ?? [];
  }

  /** RPC helper: maps agy JSON-RPC errors to AAP errors and notices auth loss. */
  protected async rpcRequest<T>(
    worker: AgyWorkerInstance,
    method: string,
    params: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    try {
      return await worker.rpc.request<T>(method, params, signal);
    } catch (err) {
      const mapped = agyErrorToAapError(err);
      if (mapped.code === "unauthenticated") {
        this.authenticated = false;
        this.syncAgentDescriptor();
      }
      throw mapped;
    }
  }
  protected buildSessionCapabilities(st: { sessionId?: ID; running: boolean; mimeTypes?: string[]; commands?: Command[]; supportsRevert?: boolean; transcriptFallback?: boolean }) {
    const prompt = this.init.agentCapabilities?.promptCapabilities;
    const result = buildAgyCapabilities({
      running: st.running,
      supportsImage: Boolean(prompt?.image) && (!st.mimeTypes?.length || st.mimeTypes.some(type => type.startsWith("image/"))),
      supportsAudio: Boolean(prompt?.audio) && (!st.mimeTypes?.length || st.mimeTypes.some(type => type.startsWith("audio/"))),
      supportsFork: this.init.agentCapabilities?.sessionCapabilities?.fork != null,
    });
    if (!this.acp && st.supportsRevert && !st.transcriptFallback) {
      const enoughTurns = st.sessionId && this.engine.hasSession(st.sessionId) && (this.engine.getSession(st.sessionId).turn_count ?? 0) >= 2;
      result.rewind = st.running ? cap(true, false, "turn_running")
        : enoughTurns ? cap(true) : cap(true, false, "requires_two_turns");
    }
    if (!this.acp && !st.commands?.length) {
      result.run_command = cap(false);
    }
    return result;
  }

  private liveSelections(st: ManagedSessionState) {
    const live = mapLiveSelections(st.configOptions, st.legacyModes, this.cachedAgents(), st.agentPersona, this.permissionPreset);
    if (this.acp) return live;
    const choices = live.filter(item => item.id === "model" || item.id === "thought_level");
    if (st.nativeMode && st.allowedModes?.length) choices.push(modeSelection(st.nativeMode, st.allowedModes));
    return choices;
  }

  protected buildSessionActions(st: ManagedSessionState) {
    if (!this.acp) return [{ id: "archive", kind: "button" as const, label: "Archive", disabled: st.running }];
    return buildAgySessionActions({
      running: st.running,
      isPrimaryCliDir: st.appDataDir === DEFAULT_PRIMARY_APP_DATA_DIR,
      hasPrecompactBackup: hasPrecompactBackupSync(this.geminiDir, st.appDataDir, st.sessionId),
    });
  }

  protected agentRef() {
    return {
      id: this.agentId,
      title: this.agentTitle,
      ...(this.init.agentInfo?.version ? { version: this.init.agentInfo.version } : {}),
    };
  }

  protected buildSessionObject(st: ManagedSessionState, updatedAt: string): Session {
    return {
      id: st.sessionId,
      agent: this.agentRef(),
      native_session_id: st.sessionId,
      title: st.title,
      cwd: st.cwd,
      status: st.running ? "running" : "idle",
      created_at: st.createdAt,
      updated_at: updatedAt,
      capabilities: this.buildSessionCapabilities(st),
      selections: this.liveSelections(st),
      commands: st.commands.length > 0 ? st.commands : (this.acp ? [...DEFAULT_AGY_COMMANDS] : []),
      actions: this.buildSessionActions(st),
      ext: {
        "agy/app_data_dir": st.appDataDir,
        ...(st.agentPersona ? { "agy/agent_persona": st.agentPersona } : {}),
        ...(st.transcriptFallback ? { "agy/hydrated_from": "transcript" } : {}),
      },
    };
  }

  /**
   * The title a listing pass should publish. The preview names an untitled conversation better than "Untitled
   * session", but the two passes (local summaries, then `session/list`) run one after the other and every pass would
   * otherwise fall back to the preview again — flipping the sidebar between the real title and the first message. So a
   * title already known for the session wins over the preview fallback; only a session with no title at all takes it.
   */
  private listTitleFor(sessionId: ID, explicit: string | undefined, preview: string | undefined): string | undefined {
    const named = explicit?.trim();
    if (named) return named;
    const current = this.managedSessions.get(sessionId)?.title?.trim();
    if (current && current !== "Untitled session") return current;
    return previewTitle(preview);
  }

  protected ensureManagedSession(sessionId: ID, meta: CreateSessionMeta): ManagedSessionState {
    const existing = this.managedSessions.get(sessionId);
    if (existing) {
      let changed = false;
      if (!existing.hydrated && meta.appDataDir && meta.appDataDir !== existing.appDataDir) {
        const diskDir = findConversationFileAppDataDir(this.geminiDir, sessionId, [meta.appDataDir, existing.appDataDir]);
        if (diskDir === meta.appDataDir) {
          existing.appDataDir = meta.appDataDir;
          changed = true;
        }
      }
      if (meta.title && meta.title.trim() && meta.title !== existing.title) {
        existing.title = meta.title;
        changed = true;
      }
      if (meta.updatedAt && this.engine.hasSession(sessionId)) {
        const current = this.engine.getSession(sessionId).updated_at;
        if (meta.updatedAt > current) changed = true;
      }
      if (changed) this.persistSessionHeader(existing, meta.updatedAt);
      return existing;
    }

    const now = new Date().toISOString();
    const st: ManagedSessionState = {
      sessionId,
      appDataDir: meta.appDataDir,
      ...(meta.agentPersona ? { agentPersona: meta.agentPersona } : {}),
      cwd: meta.cwd ? tryCanonicalizeCwd(meta.cwd) : this.defaultCwd,
      title: meta.title?.trim() ? meta.title.trim() : "Untitled session",
      createdAt: meta.createdAt ?? meta.updatedAt ?? now,
      hydrated: Boolean(meta.hydrated),
      resumed: Boolean(meta.hydrated),
      everHydratedOnce: Boolean(meta.hydrated),
      transcriptFallback: false,
      hydrating: null,
      replaying: false,
      hydratingUpdatedAt: null,
      running: false,
      activePrompts: new Set(),
      configOptions: [],
      legacyModes: null,
      commands: (this.acp ? [...DEFAULT_AGY_COMMANDS] : []),
      activeTurn: null,
      subagentTurns: new Map(),
      lazyBrainSlots: new Map(),
      hydratedBrainSlots: new Set(),
      slotWatchers: 0,
      slotWatchStop: null,
      transcriptTailPath: null,
      transcriptTailOffset: 0,
      seenLiveCheckpointSteps: new Set(),
      liveCompactionWatchStop: null,
      liveCompactionPollTimer: null,
      liveCompactionPollInFlight: false,
    };
    this.managedSessions.set(sessionId, st);
    this.engine.registerSession(this.buildSessionObject(st, meta.updatedAt ?? now), {
      epoch: `ep_${sessionId}_1`,
      load: st.hydrated ? { state: "ready" } : { state: "loading" },
    });
    return st;
  }

  /**
   * Re-publishes mutable session header fields (status, capabilities, selections, commands, actions).
   * Never call per streamed chunk: it clones the whole session.
   */
  protected persistSessionHeader(
    st: ManagedSessionState,
    updatedAt?: string,
    status?: "idle" | "running" | "error",
  ): void {
    if (!this.engine.hasSession(st.sessionId)) return;
    const now = new Date().toISOString();
    this.engine.updateSession(st.sessionId, (cur) => {
      const nextUpdatedAt = status
        ? (updatedAt ?? now)
        : updatedAt && updatedAt > cur.updated_at
          ? updatedAt
          : cur.updated_at;
      return {
        ...cur,
        title: st.title,
        status: status ?? cur.status,
        updated_at: nextUpdatedAt,
        capabilities: this.buildSessionCapabilities(st),
        selections: this.liveSelections(st),
        commands: st.commands.length > 0 || !this.acp ? st.commands : cur.commands,
        actions: this.buildSessionActions(st),
        ext: {
          ...(cur.ext ?? {}),
          "agy/app_data_dir": st.appDataDir,
          ...(st.agentPersona ? { "agy/agent_persona": st.agentPersona } : {}),
          ...(st.transcriptFallback ? { "agy/hydrated_from": "transcript" } : {}),
        },
      };
    });
  }

  // ── Local store index & session listing ───────────────────────────────────────────────────────

  protected appDataDirs(): string[] {
    const dirs = [this.primaryAppDataDir, ...this.secondaryAppDataDirs];
    if (!dirs.includes(this.createAppDataDirValue)) {
      dirs.push(this.createAppDataDirValue);
    }
    return dirs;
  }

  protected readIndex() {
    return readStoreIndex(this.geminiDir, this.appDataDirs());
  }

  async refreshSessionIndex(
    signal?: AbortSignal,
    options: { includeServerList?: boolean } = {},
  ): Promise<void> {
    const includeServerList = options.includeServerList !== false;
    if (this.refreshing && (!includeServerList || this.refreshingIncludesServer)) {
      return this.refreshing;
    }
    const prior = this.refreshing;
    const promise = (async () => {
      if (prior) await prior.catch(() => undefined);
      await this.doRefreshSessionIndex(signal, includeServerList);
    })().finally(() => {
      if (this.refreshing === promise) {
        this.refreshing = null;
        this.refreshingIncludesServer = false;
      }
    });
    this.refreshing = promise;
    this.refreshingIncludesServer = includeServerList;
    return promise;
  }

  protected async doRefreshSessionIndex(signal?: AbortSignal, includeServerList = true): Promise<void> {
    const index = this.readIndex();
    const seen = new Set<string>();

    for (const id of index.parentByChild.keys()) this.childIds.add(id);
    for (const [id, summary] of index.summaries) {
      if (summary.parentConversationId || summary.nestingDepth > 0) {
        this.childIds.add(id);
        continue;
      }
      seen.add(id);
      if (summary.archived) this.archivedIds.add(id);
      else this.archivedIds.delete(id);
      if (this.archivedIds.has(id) || this.deletedIds.has(id)) continue;
      // A summary with no turns, no title and nothing on disk is a placeholder Antigravity never used: it would be
      // listed as an "Untitled session" that cannot be loaded.
      if (
        summary.stepCount === 0 &&
        !summary.title?.trim() &&
        !summary.preview?.trim() &&
        !hasSessionContentSync(this.geminiDir, [summary.appDataDir, ...this.appDataDirs()], id)
      ) {
        this.listedIds.delete(id);
        continue;
      }
      // Antigravity often leaves a conversation untitled; its last preview ("看看 code 里有什么") names it better
      // than "Untitled session" — but only until a later listing finds a real title.
      const title = this.listTitleFor(id, summary.title, summary.preview);
      this.listedIds.add(id);
      this.ensureManagedSession(id, {
        appDataDir: summary.appDataDir,
        ...(summary.cwd ? { cwd: summary.cwd } : {}),
        ...(title ? { title } : {}),
        ...(summary.updatedAt ? { updatedAt: summary.updatedAt } : {}),
      });
    }

    // Merge server-side `session/list` (covers conversations not yet flushed into SQLite).
    // Skipped for local fs.watch callbacks because `session/list` itself touches `conversation_summaries.db`,
    // which would otherwise re-trigger the watcher in a tight 300ms feedback loop.
    if (includeServerList) {
      const serverListDirs =
        this.createAppDataDirValue !== this.primaryAppDataDir
          ? [this.primaryAppDataDir, this.createAppDataDirValue]
          : [this.primaryAppDataDir];
      for (const listDir of serverListDirs) {
        try {
          const worker = await this.pool.ensureWorker(listDir);
          let cursor: string | undefined;
          for (let page = 0; page < 10; page++) {
            const res = await worker.rpc.request<{ sessions?: AgySessionListEntry[]; nextCursor?: string }>(
              "session/list",
              cursor ? { cursor } : {},
              signal,
            );
            for (const entry of res?.sessions ?? []) {
              const id = entry.sessionId;
              if (!id) continue;
              seen.add(id);
              if (entry.archived === true) this.archivedIds.add(id);
              if (entry.archived === false) this.archivedIds.delete(id);
              if (entry.isChild) {
                this.childIds.add(id);
                continue;
              }
              if (this.childIds.has(id) || this.archivedIds.has(id) || this.deletedIds.has(id)) continue;
              const summary = index.summaries.get(id);
              const serverTitle = typeof entry.title === "string" ? entry.title : undefined;
              // The server lists the same empty 0-step placeholders the summary rows hold; drop them here too.
              const effectiveSteps = summary ? summary.stepCount : (entry.stepCount ?? 1);
              if (
                effectiveSteps === 0 &&
                !summary?.title?.trim() &&
                !summary?.preview?.trim() &&
                !serverTitle?.trim() &&
                !hasSessionContentSync(this.geminiDir, [summary?.appDataDir ?? listDir, ...this.appDataDirs()], id) &&
                !this.engine.hasSession(id)
              ) {
                continue;
              }
              const title = this.listTitleFor(id, (!this.acp && serverTitle) || summary?.title?.trim() || serverTitle, summary?.preview);
              const updatedAt = entry.updatedAt ?? summary?.updatedAt;
              const diskDir = findConversationFileAppDataDir(this.geminiDir, id, [listDir, ...this.appDataDirs()]);
              this.listedIds.add(id);
              const session = this.ensureManagedSession(id, {
                appDataDir: summary?.appDataDir ?? diskDir ?? listDir,
                ...(entry.cwd ?? summary?.cwd ? { cwd: entry.cwd ?? summary?.cwd } : {}),
                ...(title ? { title } : {}),
                ...(updatedAt ? { updatedAt } : {}),
              });
              this.syncNativeMode(session, entry.nativeMode);
            }
            if (!res?.nextCursor) break;
            cursor = res.nextCursor;
          }
        } catch (err) {
          if (err instanceof AapError && err.code === "cancelled") throw err;
          const mapped = agyErrorToAapError(err);
          if (mapped.code === "unauthenticated") {
            this.authenticated = false;
            this.syncAgentDescriptor();
          }
          // Listing must still work from the local index when the worker is unavailable or signed out.
        }
      }
    }

    if (signal?.aborted) return;
    for (const id of [...this.listedIds]) {
      const removedLocally = this.archivedIds.has(id) || this.deletedIds.has(id);
      if (!removedLocally && (!includeServerList || seen.has(id))) continue;
      const st = this.managedSessions.get(id);
      if (st?.running) continue;
      this.removeManagedSession(id);
    }
  }

  private syncNativeMode(st: ManagedSessionState, mode?: AgyPermissionPreset) {
    if (this.acp || !mode || st.nativeMode === mode) return;
    st.nativeMode = mode;
    if (st.allowedModes?.length) this.persistSessionHeader(st);
  }

  protected removeManagedSession(sessionId: ID): void {
    this.discardPendingDeltas(sessionId);
    const st = this.managedSessions.get(sessionId);
    if (st) {
      this.stopLiveCompactionWatcher(st);
      this.disposeSlotWatcher(st);
    }
    this.managedSessions.delete(sessionId);
    this.listedIds.delete(sessionId);
    if (this.engine.hasSession(sessionId)) this.engine.deleteSession(sessionId);
  }

  protected isListedAndVisible(sessionId: ID): boolean {
    return (
      this.listedIds.has(sessionId) &&
      !this.childIds.has(sessionId) &&
      !this.archivedIds.has(sessionId) &&
      !this.deletedIds.has(sessionId)
    );
  }

  // ── Brain slots (documents, task logs, subagent timelines) ────────────────────────────────────

  protected async attachBrainSlots(
    st: ManagedSessionState,
    signal?: AbortSignal,
    preloadedMetadata?: ParsedTranscriptMetadata | null,
    options?: { duringHydration?: boolean },
  ): Promise<void> {
    if (signal?.aborted || !this.engine.hasSession(st.sessionId)) return;
    const childIds = readChildConversationIdsSync(this.geminiDir, this.appDataDirs(), st.sessionId);
    const subagentMeta = new Map<string, DiscoveredSubagentRef>();
    const parentMetadata =
      preloadedMetadata !== undefined
        ? preloadedMetadata
        : await readTranscriptMetadata(this.geminiDir, st.appDataDir, st.sessionId, this.appDataDirs());
    if (parentMetadata) {
      for (const ref of parentMetadata.subagents) {
        subagentMeta.set(ref.childSessionId, ref);
        this.subagentParentMap.set(ref.childSessionId, st.sessionId);
      }
    }
    const summaries = await readBrainSlotSummaries(
      this.geminiDir,
      st.appDataDir,
      st.sessionId,
      childIds,
      subagentMeta,
    );
    if (signal?.aborted || !this.engine.hasSession(st.sessionId)) return;

    const existing = new Set(this.engine.getSnapshot(st.sessionId, 0).slots.map((s) => s.id));

    for (const doc of summaries.documents) {
      st.lazyBrainSlots.set(doc.summary.id, {
        kind: "document",
        filePath: doc.filePath,
        name: doc.summary.title,
      });
      if (st.hydratedBrainSlots.has(doc.summary.id)) {
        const full = await readBrainDocumentSlot(doc.filePath, doc.summary.title);
        if (full && !signal?.aborted && this.engine.hasSession(st.sessionId)) {
          this.engine.upsertDocumentSlot(st.sessionId, full.summary, full.mimeType, full.content);
        }
      } else {
        // Register summary immediately; document body is hydrated on demand in `getSlot`/`watchSlot`.
        this.engine.upsertDocumentSlot(st.sessionId, doc.summary, "text/markdown", "");
      }
    }
    for (const log of summaries.logs) {
      st.lazyBrainSlots.set(log.summary.id, {
        kind: "log",
        filePath: log.filePath,
        taskName: log.summary.title,
      });
      if (st.hydratedBrainSlots.has(log.summary.id)) {
        const full = await readBrainLogSlot(log.filePath, log.summary.title);
        if (full && !signal?.aborted && this.engine.hasSession(st.sessionId)) {
          this.engine.upsertLogSlot(st.sessionId, full.summary, full.text, { truncated: full.truncated });
        }
      } else {
        // Register summary immediately; log tail is hydrated on demand in `getSlot`/`watchSlot`.
        this.engine.upsertLogSlot(st.sessionId, log.summary, "");
      }
    }

    // Match each subagent invocation chronologically to its actual parent user turn so subagents
    // appear in the turn that spawned them instead of all piling onto the last turn.
    const allTurns = summaries.subagents.length && parentMetadata?.subagents.length
      ? this.engine.getTurns(st.sessionId) : [];
    const existingSlotRefs = new Set<ID>();
    const userTurns: Turn[] = [];
    for (const turn of allTurns) {
      let hasUser = false;
      for (const item of turn.items) {
        if (item.type === "user") hasUser = true;
        else if (item.type === "slot_ref") existingSlotRefs.add(item.slot_id);
      }
      if (hasUser) userTurns.push(turn);
    }

    const matchedTurnBySlotId = new Map<ID, Turn>();
    if (parentMetadata && parentMetadata.subagents.length > 0 && userTurns.length > 0) {
      let cursor = 0;
      for (const ref of parentMetadata.subagents) {
        const matchedIdx = matchTranscriptAnchorToUserTurn(userTurns, cursor, ref);
        if (matchedIdx < 0) continue;
        // Keep cursor at matchedIdx so multiple subagents launched in the same turn all match it.
        cursor = matchedIdx;
        const targetTurn = userTurns[matchedIdx];
        if (targetTurn) matchedTurnBySlotId.set(ref.slotId, targetTurn);
      }
    }

    const pendingRefsByTurnId = new Map<ID, Array<{ slotId: ID; title: string; role?: string }>>();
    for (const sub of summaries.subagents) {
      st.lazyBrainSlots.set(sub.summary.id, {
        kind: "timeline",
        childSessionId: sub.childSessionId,
        ...(sub.subagentRef ? { ref: sub.subagentRef } : {}),
      });
      // Replayed live subagent updates own the slot; re-importing transcript turns would duplicate seq.
      if (existing.has(sub.summary.id)) continue;
      const matchedTurn = matchedTurnBySlotId.get(sub.summary.id);
      this.engine.upsertTimelineSlot(st.sessionId, {
        ...sub.summary,
        ...(matchedTurn ? { parent_turn_id: matchedTurn.id } : {}),
      });
      // Only attach a `slot_ref` when the subagent matches a replayed turn and is not already referenced.
      // Unmatched/orphaned subagents stay accessible in the slot panel without polluting the last turn.
      if (matchedTurn && !existingSlotRefs.has(sub.summary.id)) {
        existingSlotRefs.add(sub.summary.id);
        let list = pendingRefsByTurnId.get(matchedTurn.id);
        if (!list) {
          list = [];
          pendingRefsByTurnId.set(matchedTurn.id, list);
        }
        list.push({
          slotId: sub.summary.id,
          title: sub.summary.title,
          ...(sub.summary.role ? { role: sub.summary.role } : {}),
        });
      }
    }

    for (const [turnId, refs] of pendingRefsByTurnId) {
      if (options?.duringHydration) {
        const turn = this.engine.getTurn(st.sessionId, turnId);
        if (!turn) continue;
        // Place subagent refs right before the turn's concluding assistant message (or before any
        // trailing compaction notice) so they render in the turn's step stream where they ran.
        let insertIdx = turn.items.length;
        for (let i = turn.items.length - 1; i >= 0; i--) {
          if (turn.items[i]!.type === "message") {
            insertIdx = i;
            break;
          }
        }
        if (insertIdx === turn.items.length) {
          while (insertIdx > 0) {
            const prev = turn.items[insertIdx - 1]!;
            if (prev.type === "notice" && prev.kind === "compaction") insertIdx -= 1;
            else break;
          }
        }
        const newItems = refs.map((ref) => ({
          id: `slotref_${ref.slotId}_${turn.id}`,
          seq: 0,
          type: "slot_ref" as const,
          slot_id: ref.slotId,
          title: ref.title,
          ...(ref.role ? { role: ref.role } : {}),
        }));
        const merged = [
          ...turn.items.slice(0, insertIdx),
          ...newItems,
          ...turn.items.slice(insertIdx),
        ].map((item, idx) => ({ ...item, seq: idx }));
        this.engine.upsertTurn(
          st.sessionId,
          { ...turn, items: merged },
          { preserveUpdatedAt: true, silent: true },
        );
      } else {
        for (const ref of refs) {
          this.ensureSlotRefOnTurn(st, turnId, ref.slotId, ref.title, ref.role);
        }
      }
    }
  }

  /** Lazily hydrates a single brain slot's body/turns from disk when a caller opens it. */
  protected async ensureBrainSlotHydrated(st: ManagedSessionState, slotId: ID): Promise<void> {
    if (st.hydratedBrainSlots.has(slotId)) return;
    const source = st.lazyBrainSlots.get(slotId);
    if (!source || !this.engine.hasSession(st.sessionId)) return;
    if (source.kind === "document") {
      const full = await readBrainDocumentSlot(source.filePath, source.name);
      if (full && this.engine.hasSession(st.sessionId)) {
        this.engine.upsertDocumentSlot(st.sessionId, full.summary, full.mimeType, full.content);
        st.hydratedBrainSlots.add(slotId);
      }
      return;
    }
    if (source.kind === "log") {
      const full = await readBrainLogSlot(source.filePath, source.taskName);
      if (full && this.engine.hasSession(st.sessionId)) {
        this.engine.upsertLogSlot(st.sessionId, full.summary, full.text, { truncated: full.truncated });
        st.hydratedBrainSlots.add(slotId);
      }
      return;
    }
    // Timeline slot (subagent child transcript)
    if (st.subagentTurns.has(slotId)) {
      // Live subagent updates already populate this slot.
      st.hydratedBrainSlots.add(slotId);
      return;
    }
    const existingSlot = this.engine.getSnapshot(st.sessionId, 0).slots.find((s) => s.id === slotId);
    const full = await readBrainSubagentSlot(this.geminiDir, st.appDataDir, source.childSessionId, source.ref);
    if (!this.engine.hasSession(st.sessionId)) return;
    this.engine.upsertTimelineSlot(st.sessionId, {
      ...full.summary,
      ...(existingSlot?.parent_turn_id ? { parent_turn_id: existingSlot.parent_turn_id } : {}),
      ...(existingSlot?.parent_item_id ? { parent_item_id: existingSlot.parent_item_id } : {}),
    });
    for (const turn of full.turns) {
      this.engine.upsertTurn(st.sessionId, turn, { slotId, silent: true });
    }
    st.hydratedBrainSlots.add(slotId);
  }

  /** Adds a `slot_ref` item to a specific parent turn if not already present. */
  protected ensureSlotRefOnTurn(
    st: ManagedSessionState,
    turnId: ID,
    slotId: ID,
    title: string,
    role?: string,
  ): void {
    const turn = this.engine.getTurn(st.sessionId, turnId);
    if (!turn) return;
    const refId = `slotref_${slotId}_${turn.id}`;
    if (turn.items.some((item) => item.id === refId || (item.type === "slot_ref" && item.slot_id === slotId))) return;
    const seq = this.engine.allocateItemSeq(st.sessionId, turn.id);
    this.engine.upsertItem(st.sessionId, turn.id, {
      id: refId,
      seq,
      type: "slot_ref",
      slot_id: slotId,
      title,
      ...(role ? { role } : {}),
    });
  }

  /** Adds a `slot_ref` item to the latest parent turn so live slot materialization is visible in the timeline. */
  protected ensureSlotRef(st: ManagedSessionState, slotId: ID, title: string, role?: string): void {
    const turns = this.engine.getTurns(st.sessionId);
    const last = turns[turns.length - 1];
    if (!last) return;
    this.ensureSlotRefOnTurn(st, last.id, slotId, title, role);
  }

  protected startSlotWatcher(st: ManagedSessionState): void {
    st.slotWatchers += 1;
    if (st.slotWatchStop) return;
    const base = path.join(this.geminiDir, st.appDataDir, "brain", st.sessionId);
    st.slotWatchStop = watchDirectoriesDebounced(
      [base, path.join(base, ".system_generated"), path.join(base, ".system_generated", "tasks")],
      () => {
        if (this.managedSessions.get(st.sessionId) === st) {
          void this.attachBrainSlots(st).catch(() => undefined);
        }
      },
    );
  }

  protected stopSlotWatcher(st: ManagedSessionState | undefined): void {
    if (!st) return;
    st.slotWatchers = Math.max(0, st.slotWatchers - 1);
    if (st.slotWatchers === 0) this.disposeSlotWatcher(st);
  }

  protected disposeSlotWatcher(st: ManagedSessionState): void {
    st.slotWatchers = 0;
    st.slotWatchStop?.();
    st.slotWatchStop = null;
  }

  protected startStoreWatcher(): () => void {
    const targets: string[] = [];
    for (const appDir of this.appDataDirs()) {
      const base = path.join(this.geminiDir, appDir);
      targets.push(path.join(base, "annotations"), path.join(base, "conversations"), path.join(base, "conversation_summaries.db"));
    }
    return watchDirectoriesDebounced(
      targets,
      () => {
        // Read-only disk refresh only: calling `session/list` here causes agy acp to touch the DB and re-trigger fs.watch forever.
        void this.refreshSessionIndex(undefined, { includeServerList: false }).catch(() => undefined);
      },
      500,
    );
  }
  // @@SECTION worker-notifications-and-reverse-requests
  // ── Inbound ACP updates → AAP turns/items/slots ──────────────────────────────────────────────

  protected applyUpdateToTarget(
    st: ManagedSessionState,
    update: AgySessionUpdatePayload,
    slotId?: ID,
  ): void {
    // `AgySessionUpdatePayload` has an open catch-all member, so TypeScript cannot narrow on the
    // discriminator; read through an untyped record and validate each field explicitly instead.
    const raw = update as unknown as Record<string, unknown>;
    const kind = typeof raw.sessionUpdate === "string" ? raw.sessionUpdate : "";
    if (!slotId && st.replayIndex) {
      const id = nativeMessageId(raw);
      const content = raw.content;
      if (kind === "user_message_chunk" && !id && isRecord(content) && content.type === "text" && typeof content.text === "string") {
        const user = st.replayIndex.consume(content.text);
        if (user) {
          const messageId = "step-" + user.idx;
          this.handleUserChunk(st, content as AgyContentBlock, { messageId });
          for (const part of user.media) this.upsertUserChunk(st, this.ensureTurnAccumulator(st), undefined, messageId, part);
          return;
        }
      }
      if (id && (kind === "agent_message_chunk" || kind === "agent_thought_chunk")) {
        const user = st.replayIndex.consume(undefined, id);
        if (user) {
          const messageId = "step-" + user.idx;
          if (st.activeTurn) this.splitTurnIfNeeded(st, st.activeTurn, messageId);
          for (const part of user.media) this.upsertUserChunk(st, this.ensureTurnAccumulator(st), undefined, messageId, part);
        }
        if (kind === "agent_message_chunk" && st.replayIndex.errors.has(id) && isRecord(content)) {
          this.applyUpdateToTarget(st, { sessionUpdate: "notice", messageId: id, kind: "error", title: "Error", detail: content.text });
          return;
        }
      }
    }
    switch (kind) {
      case "user_message": {
        const content = raw.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            this.handleUserChunk(st, block as AgyContentBlock, undefined, slotId);
          }
        }
        break;
      }
      case "user_message_chunk":
        this.handleUserChunk(st, raw.content as AgyContentBlock, raw, slotId);
        break;
      case "agent_message_chunk": {
        const part = agyBlockToAapPart(raw.content as AgyContentBlock);
        if (!part) break;
        const nativeId = nativeMessageId(raw);
        const acc = this.ensureTurnAccumulator(st, slotId);
        this.upsertMessageChunk(st, acc, slotId, nativeId, part, raw.replace === true);
        break;
      }
      case "agent_thought_chunk": {
        const content = raw.content as AgyContentBlock | undefined;
        if (!content || content.type !== "text") break;
        const nativeId = nativeMessageId(raw);
        const acc = this.ensureTurnAccumulator(st, slotId);
        this.upsertThinkingChunk(st, acc, slotId, nativeId, content.text, raw.replace === true);
        break;
      }
      case "tool_call":
      case "tool_call_update": {
        const acc = this.ensureTurnAccumulator(st, slotId);
        this.upsertToolCall(st, acc, slotId, raw as unknown as AgyToolCall);
        break;
      }
      case "plan": {
        this.flushPendingDeltas(st.sessionId, slotId);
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
          mapAgyPlanEntries(raw.entries as AgyPlanEntry[] | undefined),
        );
        if (!slotId && st.activeTurn) {
          this.ensureSlotRef(st, planSlotId, "Execution Plan", "plan");
        }
        break;
      }
      case "config_option_update": {
        const configOptions = raw.configOptions;
        if (Array.isArray(configOptions)) {
          st.configOptions = configOptions as AgySessionConfigOption[];
          this.persistSessionHeader(st);
        }
        break;
      }
      case "current_mode_update": {
        if (st.legacyModes && typeof raw.currentModeId === "string") {
          st.legacyModes = { ...st.legacyModes, currentModeId: raw.currentModeId };
          this.persistSessionHeader(st);
        }
        break;
      }
      case "available_commands_update": {
        const commands = Array.isArray(raw.availableCommands)
          ? (raw.availableCommands as AgyAvailableCommand[])
          : [];
        st.commands = !commands.length && !this.acp ? [] : mapAgyCommands(commands);
        this.persistSessionHeader(st);
        break;
      }
      case "usage_update": {
        const prevUsed = this.engine.getSession(st.sessionId).usage?.context_used_tokens;
        const nextUsed = typeof raw.used === "number" ? Math.max(0, Math.trunc(raw.used)) : undefined;
        this.applyUsageToSession(st.sessionId, {
          ...(typeof raw.input === "number" ? { input_tokens: raw.input } : {}),
          ...(typeof raw.output === "number" ? { output_tokens: raw.output } : {}),
          ...(nextUsed !== undefined ? { context_used_tokens: nextUsed } : {}),
          ...(typeof raw.size === "number" && raw.size > 0
            ? { context_limit_tokens: Math.trunc(raw.size) }
            : {}),
        });
        if (!slotId && nextUsed !== undefined) {
          const acc = st.activeTurn;
          if (acc?.lastCompletedCompactionNotice) {
            this.patchCompactionNoticeTokensAfter(st, acc.turnId, acc.lastCompletedCompactionNotice, nextUsed);
          }
          if (st.running && prevUsed !== undefined && nextUsed < prevUsed) {
            // Preserve the pre-drop context token count until the async transcript tail read finishes.
            st.pendingDropTokensBefore = Math.max(st.pendingDropTokensBefore ?? 0, prevUsed);
            void this.pollLiveTranscriptCheckpoints(st);
          } else if (prevUsed !== undefined && nextUsed >= prevUsed) {
            st.pendingDropTokensBefore = undefined;
          }
          st.lastContextUsedTokens = nextUsed;
        }
        break;
      }
      case "session_info_update": {
        if (typeof raw.title === "string" && raw.title.trim()) {
          st.title = raw.title.trim();
          this.persistSessionHeader(st);
        }
        break;
      }
      case "subagent_update":
      case "subagent_started":
      case "subagent_completed": {
        this.handleSubagentUpdate(st, raw, kind);
        break;
      }
      case "notice": {
        const id = nativeMessageId(raw);
        if (!id || !raw.title || typeof raw.title !== "string" || typeof raw.kind !== "string" || !raw.kind) break;
        const acc = this.ensureTurnAccumulator(st, slotId);
        const existing = this.getTurnItem(st.sessionId, acc.turnId, id, slotId);
        if (existing && existing.type !== "notice") break;
        if (!existing) acc.itemCount++;
        acc.hasNonUser = true;
        this.engine.upsertItem(st.sessionId, acc.turnId, {
          type: "notice", id, stable_id: id, kind: raw.kind, title: raw.title,
          seq: existing?.seq ?? this.engine.allocateItemSeq(st.sessionId, acc.turnId, slotId),
          ...(typeof raw.detail === "string" && raw.detail ? { detail: raw.detail } : {}),
        }, { slotId, silent: st.replaying });
        break;
      }
      case "compaction":
      case "context_compaction":
      case "checkpoint": {
        this.flushPendingDeltas(st.sessionId, slotId);
        const acc = this.ensureTurnAccumulator(st, slotId);
        const status = parseAgyCompactionStatus(raw.status ?? raw.state);
        const trigger = parseAgyCompactionTrigger(raw.trigger ?? raw.compactionTrigger);
        const tokensBefore =
          positiveIntOrUndefined(raw.tokensBefore ?? raw.tokens_before ?? raw.pre_tokens) ??
          acc.tokensBeforeCompact ??
          st.lastContextUsedTokens;
        const tokensAfter = positiveIntOrUndefined(raw.tokensAfter ?? raw.tokens_after ?? raw.post_tokens);
        const summary = extractAgyCompactionSummary(raw.summary ?? raw.detail ?? raw.content);

        // Reuse an active in-progress notice when updating it, but allocate a fresh id if the previous one settled.
        const checkpoint = nativeMessageId(raw);
        let noticeId = checkpoint ? acc.checkpointIds?.get(checkpoint) : acc.compactionNoticeId;
        if (checkpoint && !noticeId && !acc.checkpointIds?.size) {
          noticeId = acc.isCompactTurn ? `cmp_${acc.turnId}` : acc.compactionNoticeId;
        }
        if (!noticeId) {
          const existingBase = this.engine.getItem(st.sessionId, acc.turnId, `cmp_${acc.turnId}`, slotId);
          noticeId = existingBase ? `cmp_${acc.turnId}_${this.engine.allocateItemSeq(st.sessionId, acc.turnId, slotId)}` : `cmp_${acc.turnId}`;
        }
        if (checkpoint) (acc.checkpointIds ??= new Map()).set(checkpoint, noticeId);
        const existing = this.engine.getItem(st.sessionId, acc.turnId, noticeId, slotId);
        const seq = existing?.seq ?? this.engine.allocateItemSeq(st.sessionId, acc.turnId, slotId);
        const title = compactionTitleForStatus(status, raw.title);
        const nextExt: Record<string, unknown> = {
          ...(existing?.ext ?? {}),
          "aap/status": status,
          ...(trigger ?? acc.compactionTrigger ? { "aap/compaction_trigger": trigger ?? acc.compactionTrigger } : {}),
          ...(tokensBefore !== undefined ? { "aap/tokens_before": tokensBefore } : {}),
          ...(tokensAfter !== undefined ? { "aap/tokens_after": tokensAfter } : {}),
          ...(tokensBefore !== undefined && tokensAfter !== undefined
            ? { "aa/compaction": { tokens_before: tokensBefore, tokens_after: tokensAfter } }
            : {}),
        };
        if (!existing) acc.itemCount += 1;
        acc.hasNonUser = true;
        this.engine.upsertItem(
          st.sessionId,
          acc.turnId,
          {
            id: noticeId,
            seq,
            type: "notice",
            kind: "compaction",
            title,
            ...(summary ? { detail: summary } : existing?.type === "notice" && existing.detail ? { detail: existing.detail } : {}),
            ext: nextExt,
          },
          { slotId, ...(st.replaying ? { silent: true } : {}) },
        );
        if (status === "running") {
          acc.compactionNoticeId = noticeId;
          if (trigger) acc.compactionTrigger = trigger;
          if (tokensBefore !== undefined) acc.tokensBeforeCompact = tokensBefore;
        } else {
          if (acc.compactionNoticeId === noticeId) acc.compactionNoticeId = undefined;
          if (status === "completed") {
            acc.lastCompletedCompactionNotice = {
              id: noticeId,
              seq,
              ...(tokensBefore !== undefined ? { tokensBefore } : {}),
              ...(trigger ? { trigger } : {}),
            };
          }
        }
        break;
      }
      default:
        break;
    }
  }

  protected handleUserChunk(
    st: ManagedSessionState,
    block: AgyContentBlock,
    raw: unknown,
    slotId?: ID,
  ): void {
    const part = agyBlockToAapPart(block);
    if (!part) return;
    const nativeId = nativeMessageId(raw);
    const client = isRecord(raw) && typeof raw.clientMessageId === "string" ? raw.clientMessageId : undefined;
    if (slotId && st.subagentTurns.get(slotId)?.pendingLiveUserEchoItemIds.shift()) return;
    if (!slotId) {
      if (this.swallowLiveEcho(st, nativeId, client)) return;
      const current = st.activeTurn;
      if (current) this.splitTurnIfNeeded(st, current, nativeId);
    }
    const acc = this.ensureTurnAccumulator(st, slotId);
    this.upsertUserChunk(st, acc, slotId, nativeId, part, client);
  }

  /** Live sends already laid down the user bubble; drop the echoed `user_message_chunk`. */
  protected swallowLiveEcho(st: ManagedSessionState, nativeId: string | undefined, client?: string): boolean {
    const acc = st.activeTurn;
    if (!acc || st.replaying) return false;
    if (nativeId && acc.echoedUserMessageIds.has(nativeId)) return true;
    if (acc.pendingLiveUserEchoItemIds.length === 0) return false;
    const index = client ? acc.pendingLiveUserEchoItemIds.findIndex(id => {
      const item = this.getTurnItem(st.sessionId, acc.turnId, id);
      return item?.type === "user" && item.client_msg_id === client;
    }) : 0;
    if (index < 0) return false;
    const echoId = acc.pendingLiveUserEchoItemIds[index]!;
    const item = this.getTurnItem(st.sessionId, acc.turnId, echoId);
    if (!item || item.type !== "user") return false;
    if (nativeId) {
      acc.pendingLiveUserEchoItemIds.splice(index, 1);
      acc.echoedUserMessageIds.add(nativeId);
      if (!item.stable_id) {
        this.pendingDeltas.delete(this.deltaKey(st.sessionId, acc.turnId, echoId));
        this.engine.upsertItem(st.sessionId, acc.turnId, { ...item, stable_id: nativeId });
        if (!this.acp && st.lastNativeTurn !== acc.turnId) {
          if (st.lastNativeTurn) (st.nativeBoundaries ??= new Map()).set(nativeId, st.lastNativeTurn);
          st.lastNativeTurn = acc.turnId;
        }
      }
    }
    return true;
  }

  /** A user message after assistant output starts a new turn (replay history or another client typed). */
  protected splitTurnIfNeeded(
    st: ManagedSessionState,
    acc: ManagedTurnAccumulator,
    nativeId: string | undefined,
  ): void {
    if (st.activeTurn !== acc) return;
    const distinct = Boolean(nativeId && acc.activeUserItemId && nativeId !== acc.activeUserItemId);
    // `agy acp`'s `session/load` omits CHECKPOINT steps and replays `/compact` as a bare
    // `user_message_chunk` with no messageId followed directly by the next user turn's chunk.
    // Split immediately after a replayed `/compact` user item so the next prompt is not fused into it.
    const isReplayAfterCompact = st.replaying && acc.itemCount === 1 && acc.firstUserIsCompact;
    if (!acc.hasNonUser && !distinct && !isReplayAfterCompact) return;
    this.flushPendingDeltas(st.sessionId);
    const turn = this.engine.getTurn(st.sessionId, acc.turnId);
    if (!turn) return;
    const endedAt = new Date().toISOString();
    if (turn.status === "running") {
      this.engine.upsertTurn(
        st.sessionId,
        { ...turn, status: "completed", ended_at: endedAt },
        st.replaying ? { preserveUpdatedAt: true, silent: true } : undefined,
      );
    }
    st.activeTurn = null;
  }

  protected upsertUserChunk(
    st: ManagedSessionState,
    acc: ManagedTurnAccumulator,
    slotId: ID | undefined,
    nativeId: string | undefined,
    part: ContentPart,
    client?: string,
  ): void {
    if (!this.acp && !slotId && nativeId && st.lastNativeTurn !== acc.turnId) {
      if (st.lastNativeTurn) (st.nativeBoundaries ??= new Map()).set(nativeId, st.lastNativeTurn);
      st.lastNativeTurn = acc.turnId;
    }
    const targetId = nativeId ?? acc.activeUserItemId ?? `usr_${acc.turnId}`;
    const existing = this.getTurnItem(st.sessionId, acc.turnId, targetId, slotId);
    if (existing && existing.type === "user") {
      acc.activeUserItemId = targetId;
      const updated = {
        ...existing,
        ...(nativeId ? { stable_id: nativeId } : {}),
        parts: this.mergeParts(existing.parts, part),
      };
      if (acc.itemCount === 1) acc.firstUserIsCompact = isCompactUserItem(updated);
      this.queueDeltaItem(st.sessionId, acc.turnId, updated, {
        slotId,
        ...(st.replaying ? { silent: true } : {}),
      });
      return;
    }
    const seq = this.engine.allocateItemSeq(st.sessionId, acc.turnId, slotId);
    const itemId = pickUniqueTurnItemId(
      (id) => this.hasTurnItem(st.sessionId, acc.turnId, id, slotId),
      targetId,
      `usr_${acc.turnId}`,
      seq,
    );
    acc.activeUserItemId = itemId;
    const created = {
      id: itemId,
      ...(nativeId ? { stable_id: nativeId } : {}),
      seq,
      type: "user" as const,
      ...(client ? { client_msg_id: client } : {}),
      parts: [part],
    };
    acc.itemCount += 1;
    if (acc.itemCount === 1) acc.firstUserIsCompact = isCompactUserItem(created);
    this.queueDeltaItem(st.sessionId, acc.turnId, created, {
      slotId,
      ...(st.replaying ? { silent: true } : {}),
    });
  }

  protected upsertMessageChunk(
    st: ManagedSessionState,
    acc: ManagedTurnAccumulator,
    slotId: ID | undefined,
    nativeId: string | undefined,
    part: ContentPart,
    replace = false,
  ): void {
    let itemId = nativeId ? acc.activeMessageByNativeId.get(nativeId) : acc.activeMessageItemId;
    const existing = itemId ? this.getTurnItem(st.sessionId, acc.turnId, itemId, slotId) : undefined;
    if (existing && existing.type === "message") {
      this.queueDeltaItem(
        st.sessionId,
        acc.turnId,
        {
          ...existing,
          ...(nativeId ? { stable_id: nativeId } : {}),
          parts: replace ? [part] : this.mergeParts(existing.parts, part),
        },
        { slotId, ...(st.replaying ? { silent: true } : {}) },
      );
      return;
    }
    const seq = this.engine.allocateItemSeq(st.sessionId, acc.turnId, slotId);
    itemId = pickUniqueTurnItemId(
      (id) => this.hasTurnItem(st.sessionId, acc.turnId, id, slotId),
      nativeId,
      `msg_${acc.turnId}`,
      seq,
    );
    if (nativeId) acc.activeMessageByNativeId.set(nativeId, itemId);
    acc.activeMessageItemId = itemId;
    acc.itemCount += 1;
    acc.hasNonUser = true;
    this.queueDeltaItem(
      st.sessionId,
      acc.turnId,
      {
        id: itemId,
        ...(nativeId ? { stable_id: nativeId } : {}),
        seq,
        type: "message",
        parts: [part],
      },
      { slotId, ...(st.replaying ? { silent: true } : {}) },
    );
  }

  protected upsertThinkingChunk(
    st: ManagedSessionState,
    acc: ManagedTurnAccumulator,
    slotId: ID | undefined,
    nativeId: string | undefined,
    text: string,
    replace = false,
  ): void {
    let itemId = nativeId ? acc.activeThoughtByNativeId.get(nativeId) : acc.activeThoughtItemId;
    const existing = itemId ? this.getTurnItem(st.sessionId, acc.turnId, itemId, slotId) : undefined;
    if (existing && existing.type === "thinking") {
      this.queueDeltaItem(
        st.sessionId,
        acc.turnId,
        {
          ...existing,
          ...(nativeId ? { stable_id: nativeId } : {}),
          text: replace ? text : existing.text + text,
        },
        { slotId, ...(st.replaying ? { silent: true } : {}) },
      );
      return;
    }
    const seq = this.engine.allocateItemSeq(st.sessionId, acc.turnId, slotId);
    itemId = pickUniqueTurnItemId(
      (id) => this.hasTurnItem(st.sessionId, acc.turnId, id, slotId),
      nativeId,
      `thk_${acc.turnId}`,
      seq,
    );
    if (nativeId) acc.activeThoughtByNativeId.set(nativeId, itemId);
    acc.activeThoughtItemId = itemId;
    acc.itemCount += 1;
    acc.hasNonUser = true;
    this.queueDeltaItem(
      st.sessionId,
      acc.turnId,
      {
        id: itemId,
        ...(nativeId ? { stable_id: nativeId } : {}),
        seq,
        type: "thinking",
        text,
      },
      { slotId, ...(st.replaying ? { silent: true } : {}) },
    );
  }

  protected upsertToolCall(
    st: ManagedSessionState,
    acc: ManagedTurnAccumulator,
    slotId: ID | undefined,
    patch: AgyToolCall,
  ): void {
    if (!patch || typeof patch.toolCallId !== "string" || patch.toolCallId.length === 0) return;
    acc.activeMessageItemId = undefined;
    acc.activeThoughtItemId = undefined;
    const mappedId = acc.activeToolByToolCallId.get(patch.toolCallId) ?? patch.toolCallId;
    const existing = this.getTurnItem(st.sessionId, acc.turnId, mappedId, slotId);
    const existingTool = existing?.type === "tool" ? existing : undefined;
    let seq: number;
    let itemId = mappedId;
    if (existingTool) {
      seq = existingTool.seq;
    } else {
      seq = this.engine.allocateItemSeq(st.sessionId, acc.turnId, slotId);
      itemId = pickUniqueTurnItemId(
        (id) => this.hasTurnItem(st.sessionId, acc.turnId, id, slotId),
        patch.toolCallId,
        `tool_${acc.turnId}`,
        seq,
      );
      acc.activeToolByToolCallId.set(patch.toolCallId, itemId);
      acc.itemCount += 1;
      acc.hasNonUser = true;
    }
    if (!this.acp && !slotId && (patch.kind === "edit" || patch.kind === "write")) {
      (st.nativeTools ??= new Map()).set(patch.toolCallId, acc.turnId);
    }
    const item = mergeAgyToolCallIntoItem(existingTool, patch, seq);
    const isTodoTool = !slotId && (isAgyUpdateStepsTool(patch.name) || isAgyUpdateStepsTool(item.title));
    const isIncrementalToolProgress =
      !isTodoTool &&
      existingTool !== undefined &&
      item.status === existingTool.status &&
      (item.status === "pending" || item.status === "in_progress");
    if (isIncrementalToolProgress) {
      this.queueDeltaItem(
        st.sessionId,
        acc.turnId,
        { ...item, id: itemId },
        { slotId, ...(st.replaying ? { silent: true } : {}) },
      );
    } else {
      this.pendingDeltas.delete(this.deltaKey(st.sessionId, acc.turnId, itemId, slotId));
      this.flushPendingDeltas(st.sessionId, slotId);
      this.engine.upsertItem(
        st.sessionId,
        acc.turnId,
        { ...item, id: itemId },
        { slotId, ...(st.replaying ? { silent: true } : {}) },
      );
    }
    if (isTodoTool) {
      const entries = parseAgyUpdateStepsInput(item.input);
      if (entries !== null) {
        this.upsertTodosChecklist(st, entries, { silent: st.replaying });
      }
    }
  }

  protected upsertTodosChecklist(
    st: ManagedSessionState,
    entries: ChecklistEntry[],
    options?: { silent?: boolean },
  ): void {
    const hasOpen = entries.some((e) => e.status === "in_progress" || e.status === "pending");
    const hasFailed = entries.some((e) => e.status === "failed");
    this.engine.upsertChecklistSlot(
      st.sessionId,
      {
        id: "todos",
        kind: "checklist",
        role: "plan",
        title: "Todos",
        status: hasOpen ? "running" : hasFailed ? "failed" : "completed",
        updated_at: st.hydratingUpdatedAt ?? new Date().toISOString(),
      },
      entries,
      options,
    );
  }

  protected handleSubagentUpdate(
    st: ManagedSessionState,
    raw: Record<string, unknown>,
    kind: string,
  ): void {
    const subId =
      (typeof raw.subagentId === "string" ? raw.subagentId : undefined) ??
      (typeof raw.sessionId === "string" && raw.sessionId !== st.sessionId ? raw.sessionId : undefined) ??
      (typeof raw.childSessionId === "string" ? raw.childSessionId : undefined);
    if (!subId || subId === st.sessionId) return;

    this.subagentParentMap.set(subId, st.sessionId);
    this.childIds.add(subId);
    const stateObj = isRecord(raw.state) ? raw.state : undefined;
    const stateStatus = stateObj && typeof stateObj.status === "string" ? stateObj.status : undefined;
    const explicitStatus = typeof raw.status === "string" ? raw.status : undefined;
    const summary =
      typeof raw.summary === "string"
        ? raw.summary
        : stateObj && typeof stateObj.summary === "string"
          ? stateObj.summary
          : undefined;

    let status: "running" | "completed" | "failed" | "cancelled" = "running";
    if (kind === "subagent_completed" || explicitStatus === "completed" || stateStatus === "completed" || stateStatus === "idle") {
      status = "completed";
    } else if (explicitStatus === "failed" || stateStatus === "failed" || stateStatus === "error") {
      status = "failed";
    } else if (explicitStatus === "cancelled" || stateStatus === "cancelled") {
      status = "cancelled";
    }

    const slotId = this.slotIdForChild(subId);
    const existing = this.engine.getSnapshot(st.sessionId, 0).slots.find((s) => s.id === slotId);
    if (raw.controllable) st.hydratedBrainSlots.add(slotId);
    const title =
      typeof raw.title === "string" && raw.title.trim()
        ? raw.title.trim()
        : existing?.title ?? `Subagent ${subId.slice(0, 8)}`;
    const parentTurnId = existing?.parent_turn_id ?? st.activeTurn?.turnId;
    const parentItemId = typeof raw.toolCallId === "string" ? raw.toolCallId : existing?.parent_item_id;

    this.engine.upsertTimelineSlot(st.sessionId, {
      id: slotId,
      kind: "timeline",
      role: typeof raw.role === "string" && raw.role ? raw.role : (existing?.role ?? "subagent"),
      title,
      status,
      ...(summary ? { summary } : {}),
      ...(parentTurnId ? { parent_turn_id: parentTurnId } : {}),
      ...(parentItemId ? { parent_item_id: parentItemId } : {}),
      ...(raw.controllable ? { capabilities: { send: cap(true, status !== "running"), interrupt: cap(true, status === "running") } } : {}),
      updated_at: new Date().toISOString(),
    });
    if (parentTurnId) this.ensureSlotRefOnTurn(st, parentTurnId, slotId, title, "subagent");
    else this.ensureSlotRef(st, slotId, title, "subagent");

    if (status !== "running") {
      this.flushPendingDeltas(st.sessionId, slotId);
      const subAcc = st.subagentTurns.get(slotId);
      if (subAcc) {
        const subTurn = this.engine.getTurn(st.sessionId, subAcc.turnId, slotId);
        if (subTurn && subTurn.status === "running") {
          this.engine.upsertTurn(
            st.sessionId,
            {
              ...subTurn,
              status: status === "completed" ? "completed" : status === "cancelled" ? "interrupted" : "error",
              ended_at: new Date().toISOString(),
            },
            { slotId },
          );
        }
        st.subagentTurns.delete(slotId);
      }
    }
  }

  protected ensureTurnAccumulator(st: ManagedSessionState, slotId?: ID): ManagedTurnAccumulator {
    if (slotId) {
      let acc = st.subagentTurns.get(slotId);
      if (!acc) {
        const nowIso = new Date().toISOString();
        if (!this.engine.getSnapshot(st.sessionId, 0).slots.some((s) => s.id === slotId)) {
          this.engine.upsertTimelineSlot(st.sessionId, {
            id: slotId,
            kind: "timeline",
            role: "subagent",
            title: `Subagent ${String(slotId).replace(/^subagent:/u, "").slice(0, 8)}`,
            status: "running",
            updated_at: nowIso,
          });
        }
        const seq = this.engine.allocateTurnSeq(st.sessionId, slotId);
        const turnId = `turn_${seq}`;
        this.engine.upsertTurn(
          st.sessionId,
          {
            id: turnId,
            seq,
            status: st.replaying ? "completed" : "running",
            started_at: nowIso,
            items: [],
          },
          { slotId, ...(st.replaying ? { preserveUpdatedAt: true, silent: true } : {}) },
        );
        acc = this.newAccumulator(turnId, slotId);
        st.subagentTurns.set(slotId, acc);
      }
      return acc;
    }

    if (!st.activeTurn) {
      const next = this.engine.allocateTurnSeq(st.sessionId);
      // Leave room for older pages. Their cursors are one-based user step indices.
      const seq = next === 1 && st.historyWindow ? st.historyWindow.start + 1 : next;
      const turnId = `turn_${seq}`;
      const startedAt = st.replaying
        ? (st.hydratingUpdatedAt ?? new Date().toISOString())
        : new Date().toISOString();
      this.engine.upsertTurn(
        st.sessionId,
        {
          id: turnId,
          seq,
          status: st.replaying ? "completed" : "running",
          started_at: startedAt,
          items: [],
        },
        st.replaying ? { preserveUpdatedAt: true, silent: true } : undefined,
      );
      st.activeTurn = this.newAccumulator(turnId);
    }
    return st.activeTurn;
  }

  protected newAccumulator(turnId: ID, slotId?: ID): ManagedTurnAccumulator {
    return {
      turnId,
      ...(slotId ? { slotId } : {}),
      pendingLiveUserEchoItemIds: [],
      echoedUserMessageIds: new Set(),
      activeMessageByNativeId: new Map(),
      activeThoughtByNativeId: new Map(),
      activeToolByToolCallId: new Map(),
      itemCount: 0,
      hasNonUser: false,
      firstUserIsCompact: false,
    };
  }

  protected requireTurn(
    st: ManagedSessionState,
    acc: ManagedTurnAccumulator,
    slotId: ID | undefined,
  ): Turn {
    const turn = this.engine.getTurn(st.sessionId, acc.turnId, slotId);
    if (!turn) {
      throw new AapError("internal", `Turn ${acc.turnId} is missing from session ${st.sessionId}`);
    }
    return turn;
  }

  protected mergeParts(existing: ContentPart[], part: ContentPart): ContentPart[] {
    const merged = [...existing];
    const last = merged[merged.length - 1];
    if (last?.type === "text" && part.type === "text") {
      merged[merged.length - 1] = { type: "text", text: last.text + part.text };
    } else {
      merged.push(part);
    }
    return merged;
  }

  protected applyUsageToSession(sessionId: ID, patch: Partial<UsageSummary>): void {
    if (Object.keys(patch).length === 0 || !this.engine.hasSession(sessionId)) return;
    this.engine.updateSession(sessionId, (cur) => ({
      ...cur,
      usage: { ...(cur.usage ?? {}), ...patch },
    }));
  }

  protected applyPromptUsage(sessionId: ID, usage: AgyPromptUsage | undefined): void {
    if (!usage) return;
    const patch: Partial<UsageSummary> = {};
    if (typeof usage.inputTokens === "number" && usage.inputTokens >= 0) {
      patch.input_tokens = Math.trunc(usage.inputTokens);
    }
    if (typeof usage.outputTokens === "number" && usage.outputTokens >= 0) {
      patch.output_tokens = Math.trunc(usage.outputTokens);
    }
    this.applyUsageToSession(sessionId, patch);
  }

  protected cancelPendingInteractions(sessionId: ID): void {
    for (const pending of [...this.pendingInteractions.values()]) {
      if (pending.sessionId !== sessionId) continue;
      pending.resolveRpc(
        pending.kind === "permission" ? { outcome: { outcome: "cancelled" } } : { action: "cancel" },
      );
    }
  }
  // ── Hydration (session/load replay with transcript fallback) ──────────────────────────────────

  protected async ensureHydrated(sessionId: ID, signal?: AbortSignal): Promise<ManagedSessionState> {
    if (this.deletedIds.has(sessionId)) {
      throw new AapError("not_found", `Session not found: ${sessionId}`);
    }
    let st = this.managedSessions.get(sessionId);
    if (!st) {
      const index = this.readIndex();
      const summary = index.summaries.get(sessionId);
      const inferred =
        summary?.appDataDir ?? inferSessionAppDataDir(this.geminiDir, sessionId, this.appDataDirs());
      if (!summary && !inferred) throw new AapError("not_found", `Session not found: ${sessionId}`);
      st = this.ensureManagedSession(sessionId, {
        appDataDir: summary?.appDataDir ?? inferred!,
        ...(summary?.cwd ? { cwd: summary.cwd } : {}),
        ...(summary?.title?.trim() ? { title: summary.title } : {}),
        ...(summary?.updatedAt ? { updatedAt: summary.updatedAt } : {}),
      });
    }
    const target = st;
    if (target.hydrated) return target;
    if (!target.hydrating) {
      const task = this.performHydration(target).finally(() => {
        target.hydrating = null;
      });
      target.hydrating = task;
    }
    await awaitWithAbort(target.hydrating, signal);
    return target;
  }

  protected async performHydration(st: ManagedSessionState): Promise<void> {
    const sessionId = st.sessionId;
    const preservedUpdatedAt = this.engine.getSession(sessionId).updated_at;
    st.historyWindow = undefined;
    st.nativeTools?.clear();
    st.nativeBoundaries?.clear();
    st.lastNativeTurn = undefined;
    st.replaying = true;
    st.hydratingUpdatedAt = preservedUpdatedAt;
    this.engine.setLoadState(sessionId, { state: "loading" });
    this.discardPendingDeltas(sessionId);
    this.engine.resetTimelineEpoch(sessionId, []);
    this.engine.deleteSlot(sessionId, "todos");
    st.activeTurn = null;
    st.subagentTurns.clear();

    try {
      const loaded = await this.loadNative(st);
      if ((loaded as { active?: boolean }).active) {
        st.running = true;
        const current = st.activeTurn as ManagedTurnAccumulator | null;
        const turn = current && this.engine.getTurn(st.sessionId, current.turnId);
        if (turn) this.engine.upsertTurn(st.sessionId, { ...turn, status: "running" });
      }
      else {
        this.finalizeReplayTurn(st, preservedUpdatedAt);
        if ((loaded as { stopReason?: string }).stopReason === "cancelled") {
          const last = this.engine.getTurns(st.sessionId).at(-1);
          if (last) this.engine.upsertTurn(st.sessionId, { ...last, status: "interrupted" }, { silent: true, preserveUpdatedAt: true });
        }
      }
      this.applySetup(st, loaded);
      const transcriptMeta = this.acp ? await this.readTranscriptMetadataFallback(st).catch(() => null) : null;
      if (this.acp) {
        this.reconcileCompactionsFromTranscript(st, transcriptMeta, preservedUpdatedAt);
        await this.restoreModelFromTranscript(st, transcriptMeta?.lastModel);
      }
      this.engine.updateSession(sessionId, (cur) => ({
        ...cur,
        updated_at: cur.updated_at > preservedUpdatedAt ? cur.updated_at : preservedUpdatedAt,
      }));
      st.hydrated = true;
      st.resumed = true;
      st.everHydratedOnce = true;
      st.transcriptFallback = false;
      this.engine.setLoadState(sessionId, { state: "ready" });
      await this.attachBrainSlots(st, undefined, transcriptMeta, { duringHydration: true }).catch(() => undefined);
      this.persistSessionHeader(st);
      this.engine.pushSnapshotToWatchers(sessionId);
    } catch (err) {
      const mapped = agyErrorToAapError(err);
      if (mapped.code === "unauthenticated") {
        this.authenticated = false;
        this.syncAgentDescriptor();
      }
      const parsed = await this.readTranscriptFallback(st);
      if (!parsed) {
        st.hydrated = false;
        this.engine.setLoadState(sessionId, { state: "failed", error: classifyAgyDomainError(err) });
        throw mapped;
      }
      // Antigravity is holding the conversation (Desktop/IDE) or offline: render the on-disk transcript.
      st.historyWindow = undefined;
      st.transcriptFallback = true;
      st.hydrated = true;
      st.resumed = false;
      st.everHydratedOnce = true;
      if (st.configOptions.length === 0 && this.catalogModels?.families.length) {
        st.configOptions = buildFallbackConfigOptions(this.catalogModels.families, parsed.lastModel);
      }
      for (const ref of parsed.subagents) {
        this.subagentParentMap.set(ref.childSessionId, sessionId);
      }
      this.engine.resetTimelineEpoch(sessionId, parsed.turns);
      let latestTodoEntries: ChecklistEntry[] | null = null;
      for (const turn of parsed.turns) {
        for (const item of turn.items) {
          if (item.type === "tool" && isAgyUpdateStepsTool(item.title)) {
            const parsedEntries = parseAgyUpdateStepsInput(item.input);
            if (parsedEntries !== null) latestTodoEntries = parsedEntries;
          }
        }
      }
      if (latestTodoEntries !== null) {
        this.upsertTodosChecklist(st, latestTodoEntries, { silent: true });
      }
      this.engine.setLoadState(sessionId, { state: "ready" });
      await this.attachBrainSlots(st, undefined, parsed, { duringHydration: true }).catch(() => undefined);
      this.persistSessionHeader(st);
      this.engine.pushSnapshotToWatchers(sessionId);
    } finally {
      st.replayIndex = undefined;
      st.replaying = false;
      st.hydratingUpdatedAt = null;
    }
  }

  protected finalizeReplayTurn(st: ManagedSessionState, preservedUpdatedAt: string): void {
    this.flushPendingDeltas(st.sessionId);
    const acc = st.activeTurn;
    if (!acc) return;
    const turn = this.engine.getTurn(st.sessionId, acc.turnId);
    if (turn && turn.status === "running") {
      this.engine.upsertTurn(
        st.sessionId,
        { ...turn, status: "completed", ended_at: preservedUpdatedAt },
        { preserveUpdatedAt: true, silent: true },
      );
    }
    st.activeTurn = null;
  }

  protected async loadNative(st: ManagedSessionState): Promise<AgySessionSetupResult> {
    // Verify the owning app data dir from real trajectory files on disk before issuing `session/load`.
    // Sending `session/load` to the wrong `agy acp` worker stalls ~5s in `StreamAgentStateUpdates`
    // before failing with `not_found`.
    const diskDir = findConversationFileAppDataDir(this.geminiDir, st.sessionId, [
      st.appDataDir,
      ...this.appDataDirs(),
    ]);
    if (diskDir && diskDir !== st.appDataDir) {
      st.appDataDir = diskDir;
    } else if (
      !diskDir &&
      hasAnyConversationFilesOnDiskSync(this.geminiDir, this.appDataDirs()) &&
      hasTranscriptFileSync(this.geminiDir, st.appDataDir, st.sessionId, this.appDataDirs())
    ) {
      throw new AapError(
        "not_found",
        `Conversation trajectory file not found on disk for ${st.sessionId}; falling back to transcript`,
      );
    }

    const params = { sessionId: st.sessionId, cwd: st.cwd, mcpServers: [] };
    const worker = await this.pool.ensureWorker(st.appDataDir, st.agentPersona);
    if (this.acp && diskDir) st.replayIndex = acpReplayIndex(this.geminiDir, diskDir, st.sessionId);
    try {
      const loaded = await worker.rpc.request<AgySessionSetupResult>(
        "session/load",
        params,
        AbortSignal.timeout(180_000),
      );
      worker.openSessions.add(st.sessionId);
      return loaded ?? {};
    } catch (err) {
      const other =
        extractBelongsToAppDataDir(err) ??
        inferSessionAppDataDir(this.geminiDir, st.sessionId, this.appDataDirs());
      if (!other || other === st.appDataDir) throw err;
      st.appDataDir = other;
      st.replayIndex = undefined;
      const moved = await this.pool.ensureWorker(other, st.agentPersona);
      const loaded = await moved.rpc.request<AgySessionSetupResult>(
        "session/load",
        params,
        AbortSignal.timeout(180_000),
      );
      moved.openSessions.add(st.sessionId);
      return loaded ?? {};
    }
  }

  protected applySetup(st: ManagedSessionState, res: AgySessionSetupResult): void {
    st.supportsRevert = res.supportsRevert;
    st.mimeTypes = res.mimeTypes;
    if (res.nativeMode) st.nativeMode = res.nativeMode;
    st.allowedModes = res.allowedModes;
    if (typeof res.cwd === "string" && res.cwd.trim()) st.cwd = tryCanonicalizeCwd(res.cwd);

    const annotation = readAnnotationSync(this.geminiDir, st.appDataDir, st.sessionId);
    if (annotation?.title?.trim()) st.title = annotation.title.trim();
    else if (typeof res.title === "string" && res.title.trim() && st.title === "Untitled session") {
      st.title = res.title.trim();
    }

    if (res.configOptions && res.configOptions.length > 0) st.configOptions = [...res.configOptions];
    if (res.modes) st.legacyModes = res.modes;
    if (res.availableCommands && res.availableCommands.length > 0) {
      st.commands = mapAgyCommands(res.availableCommands);
    } else if (!this.acp) st.commands = [];

    // Older builds expose `models` without `configOptions`; synthesize the model picker.
    const hasModelOption = st.configOptions.some((opt) => (opt.configId ?? opt.id) === "model");
    const models = res.models?.availableModels ?? [];
    this.rememberModelCatalog(models, res.models?.defaultModelId ?? res.models?.currentModelId);
    if (!hasModelOption && models.length > 0) {
      st.configOptions = [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          ...(res.models?.currentModelId ? { currentValue: res.models.currentModelId } : {}),
          options: models.map((m) => ({ value: m.modelId, name: m.name })),
        },
        ...st.configOptions,
      ];
    }

    const tier = res._meta?.antigravity?.tier;
    if (tier?.name?.trim()) {
      this.accountLabel = tier.name.trim();
      this.syncAgentDescriptor();
    }

    this.persistSessionHeader(st);
  }

  protected async readTranscriptMetadataFallback(st: ManagedSessionState) {
    let parsed = await readTranscriptMetadata(this.geminiDir, st.appDataDir, st.sessionId, this.appDataDirs());
    if (!parsed) {
      const inferred = inferSessionAppDataDir(this.geminiDir, st.sessionId, this.appDataDirs());
      if (inferred && inferred !== st.appDataDir) {
        st.appDataDir = inferred;
        parsed = await readTranscriptMetadata(this.geminiDir, st.appDataDir, st.sessionId, this.appDataDirs());
      }
    }
    return parsed;
  }

  protected async readTranscriptFallback(st: ManagedSessionState) {
    let parsed = await readTranscriptFile(this.geminiDir, st.appDataDir, st.sessionId, this.appDataDirs());
    if (!parsed) {
      const inferred = inferSessionAppDataDir(this.geminiDir, st.sessionId, this.appDataDirs());
      if (inferred && inferred !== st.appDataDir) {
        st.appDataDir = inferred;
        parsed = await readTranscriptFile(this.geminiDir, st.appDataDir, st.sessionId, this.appDataDirs());
      }
    }
    return parsed;
  }

  /**
   * Restores a loaded session's real model & thinking level from `transcript.jsonl`.
   * `agy acp`'s `session/load` always reports the worker's default (`gemini-4-neon-high`) instead of
   * the model stored in the conversation, so we reconcile both the live ACP session and `st.configOptions`.
   */
  /**
   * Re-attaches compaction notices that `agy acp`'s `session/load` omits from its replay stream.
   * Matches `CHECKPOINT` steps in `transcript.jsonl` to both explicit `/compact` turns and
   * automatic mid-session compactions, and still synthesizes a compaction notice for `/compact`
   * turns even when no local transcript file is available.
   */
  protected reconcileCompactionsFromTranscript(
    st: ManagedSessionState,
    transcript: Pick<ParsedTranscriptMetadata, "checkpoints"> | null,
    _preservedUpdatedAt: string,
  ): void {
    const turns = this.engine.getTurns(st.sessionId);
    if (turns.length === 0) return;

    const checkpoints: TranscriptCheckpoint[] = transcript?.checkpoints ?? [];
    for (const cp of checkpoints) {
      st.seenLiveCheckpointSteps.add(cp.stepIndex);
    }
    this.syncTranscriptTailBaseline(st);
    const usedCheckpoints = new Set<number>();

    // Index turns that contain a user message. `transcript.jsonl` is append-only (it retains
    // rewound attempts and separates steered prompts), whereas `session/load` replays only the
    // active branch and may merge steered messages into a single turn. Match checkpoints by
    // chronological user text rather than raw array index so unmatched checkpoints never pile up
    // on the final turn.
    const userTurns: Turn[] = turns.filter((turn) => turn.items.some((it) => it.type === "user"));

    const attachNotice = (turn: Turn, cp?: TranscriptCheckpoint): void => {
      const noticeId = cp ? `cp_${cp.stepIndex}` : `cmp_${turn.id}`;
      const existingById = turn.items.find((it) => it.id === noticeId);
      if (existingById) return;
      const existing = cp
        ? undefined
        : turn.items.find((it) => it.type === "notice" && it.kind === "compaction");
      if (existing) return;
      if (cp) {
        const bareExisting = turn.items.find(
          (it) => it.type === "notice" && it.kind === "compaction" && !it.detail && it.id.startsWith("cmp_"),
        );
        if (bareExisting && bareExisting.type === "notice") {
          this.engine.upsertItem(
            st.sessionId,
            turn.id,
            { ...bareExisting, ...(cp.summary ? { detail: cp.summary } : {}) },
            { silent: true },
          );
          return;
        }
      }
      const seq = this.engine.allocateItemSeq(st.sessionId, turn.id);
      this.engine.upsertItem(
        st.sessionId,
        turn.id,
        {
          id: noticeId,
          seq,
          type: "notice",
          kind: "compaction",
          title: "Conversation compacted",
          ...(cp?.summary ? { detail: cp.summary } : {}),
        },
        { silent: true },
      );
    };

    // 1. Every replayed `/compact` turn must display a compaction notice, matched chronologically
    // to `/compact` checkpoints when `transcript.jsonl` is available.
    for (let uIdx = 0; uIdx < userTurns.length; uIdx++) {
      const turn = userTurns[uIdx]!;
      const firstUser = turn.items.find((it) => it.type === "user");
      if (!isCompactUserItem(firstUser)) continue;

      const matchedIdx = checkpoints.findIndex(
        (cp, idx) =>
          !usedCheckpoints.has(idx) &&
          cp.precedingUserText !== undefined &&
          isCompactUserText(cp.precedingUserText),
      );
      if (matchedIdx >= 0) {
        usedCheckpoints.add(matchedIdx);
        attachNotice(turn, checkpoints[matchedIdx]);
      } else {
        attachNotice(turn);
      }
    }

    // 2. Remaining checkpoints (auto-compactions during normal turns) attach ONLY to their
    // matched replayed user turn, moving monotonically forward. Never fall back to the last turn.
    let cursor = 0;
    for (let idx = 0; idx < checkpoints.length; idx++) {
      if (usedCheckpoints.has(idx)) continue;
      const cp = checkpoints[idx]!;
      if (cp.precedingUserText !== undefined && isCompactUserText(cp.precedingUserText)) {
        // Explicit `/compact` not present in the replayed branch — do not attach to another turn.
        continue;
      }

      const matchedTurnIdx = matchTranscriptAnchorToUserTurn(userTurns, cursor, cp);
      if (matchedTurnIdx < 0) continue;
      // Keep cursor at matchedTurnIdx (not +1) so multiple compactions inside one long turn
      // can still attach to that turn without jumping backward.
      cursor = matchedTurnIdx;
      const targetTurn = userTurns[matchedTurnIdx];
      if (!targetTurn) continue;
      attachNotice(targetTurn, cp);
    }
  }

  protected async restoreModelFromTranscript(st: ManagedSessionState, preloadedLastModel?: string): Promise<void> {
    if (st.configOptions.length === 0) return;
    const lastModel =
      preloadedLastModel ??
      (await readTranscriptLastModel(this.geminiDir, st.appDataDir, st.sessionId, this.appDataDirs()));
    if (!lastModel) return;
    const parsed = parseAgyModelSlugForConfig(lastModel, st.configOptions);
    if (!parsed.model) return;

    const currentOpt = (id: string) => st.configOptions.find((opt) => (opt.configId ?? opt.id) === id);
    const currentValueOf = (id: string): string | undefined => {
      const opt = currentOpt(id);
      if (!opt) return undefined;
      const val = opt.currentValue !== undefined ? opt.currentValue : opt.value;
      return typeof val === "string" ? val : undefined;
    };

    const currentModel = currentValueOf("model");
    const currentThought = currentValueOf("thought_level");
    const needsModelChange = parsed.model !== currentModel;
    const needsThoughtChange = Boolean(parsed.thought_level && parsed.thought_level !== currentThought);
    if (!needsModelChange && !needsThoughtChange) return;

    try {
      const worker = await this.pool.ensureWorker(st.appDataDir, st.agentPersona);
      if (needsModelChange) {
        await this.setConfigOption(worker, st, "model", parsed.model, undefined);
      }
      if (parsed.thought_level) {
        const refreshedThought = currentOpt("thought_level");
        const allowedLevels = refreshedThought ? flattenConfigOptionValues(refreshedThought) : [];
        const refreshedValue = currentValueOf("thought_level");
        if (
          refreshedThought &&
          (allowedLevels.length === 0 || allowedLevels.includes(parsed.thought_level)) &&
          parsed.thought_level !== refreshedValue
        ) {
          await this.setConfigOption(worker, st, "thought_level", parsed.thought_level, undefined);
        }
      }
    } catch {
      // Best-effort: retired models or restricted accounts must never fail session hydration.
    }
  }

  /** Drops the in-memory/worker copy so the next read reloads from disk (after `conversations compact --undo` or `reload`). */
  protected async resetSessionRuntime(st: ManagedSessionState): Promise<void> {
    await this.pool.closeSessionOnAllWorkers(st.sessionId);
    for (const slot of this.engine.getSnapshot(st.sessionId, 0).slots) {
      this.engine.deleteSlot(st.sessionId, slot.id);
    }
    st.hydrated = false;
    st.resumed = false;
    st.everHydratedOnce = false;
    st.transcriptFallback = false;
    st.activeTurn = null;
    st.subagentTurns.clear();
    st.lazyBrainSlots.clear();
    st.hydratedBrainSlots.clear();
    st.running = false;
    st.pendingDropTokensBefore = undefined;
    st.activePrompts.clear();
    this.discardPendingDeltas(st.sessionId);
    this.engine.resetTimelineEpoch(st.sessionId, []);
    this.engine.setLoadState(st.sessionId, { state: "loading" });
    this.persistSessionHeader(st, undefined, "idle");
  }
  // ── AapHandler: agents ───────────────────────────────────────────────────────────────────────

  async getAgents(_params: Record<string, never>, _ctx: CallOptions): Promise<{ agents: AgentDescriptor[] }> {
    await this.checkDesktop();
    await this.checkAuth(_ctx.signal);
    return { agents: this.engine.getAgents() };
  }

  async *watchAgents(_params: Record<string, never>, ctx: CallOptions): AsyncIterable<AgentsWatchEvent> {
    await this.checkDesktop();
    await this.checkAuth(ctx.signal);
    yield* this.engine.watchAgents(ctx.signal);
  }

  async authenticate(
    params: { agent?: string; method_id: string; input?: Record<string, string> },
    ctx: CallOptions,
  ): Promise<AuthenticateResult> {
    if (!this.acp) {
      await this.checkDesktop();
      const auth = await this.checkAuth(ctx.signal, true);
      if (auth?.authenticated) return { status: "authenticated", ...(auth.label ? { account_label: auth.label } : {}) };
      return { status: "pending_external", instructions: "Sign in with Antigravity Desktop or run agy login for CLI sessions." };
    }
    const methodId = params.method_id.trim();
    if (!methodId) throw new AapError("invalid_argument", "method_id is required");
    const methods = this.init.authMethods ?? [];
    const method = methods.find((m) => (m.methodId ?? m.id) === methodId);
    if (!method && methodId !== "logout") {
      throw new AapError("not_found", `Unknown auth method: ${methodId}`);
    }
    const worker = await this.pool.ensureWorker();

    if (methodId === "logout") {
      if (this.init.agentCapabilities?.auth?.logout == null) {
        throw new AapError("unsupported_capability", "This Antigravity build does not support sign-out");
      }
      await this.rpcRequest(worker, "auth/logout", {}, ctx.signal);
      this.authenticated = false;
      this.syncAgentDescriptor();
      return { status: "pending_external", instructions: "Signed out of Antigravity." };
    }

    if (method!.type === "terminal" || methodId === "terminal-login") {
      const hint = "agy login";
      return { status: "pending_external", instructions: `Run \`${hint}\` in a terminal, then retry.` };
    }

    const payload: Record<string, unknown> = { methodId };
    if (methodId === "gemini-api-key") {
      const key = params.input?.api_key ?? params.input?.key;
      if (!key?.trim()) throw new AapError("invalid_argument", "api_key is required for gemini-api-key");
      payload.apiKey = key.trim();
    }

    let result: unknown;
    try {
      result = await worker.rpc.request<unknown>("authenticate", payload, ctx.signal);
    } catch (err) {
      if (isUnsupportedMethod(err)) {
        throw new AapError("unsupported_capability", `Antigravity does not accept auth method ${methodId}`, {
          cause: err,
        });
      }
      throw agyErrorToAapError(err);
    }

    if (isRecord(result)) {
      if (typeof result.url === "string") return { status: "pending_external", url: result.url };
      const userCode =
        typeof result.userCode === "string"
          ? result.userCode
          : typeof result.user_code === "string"
            ? result.user_code
            : undefined;
      if (userCode) {
        return {
          status: "pending_external",
          user_code: userCode,
          ...(typeof result.verificationUri === "string" ? { url: result.verificationUri } : {}),
        };
      }
      if (result.authenticated === false) {
        return {
          status: "pending_external",
          instructions: "Antigravity did not confirm these credentials; check them and retry.",
        };
      }
    }

    this.authenticated = true;
    this.syncAgentDescriptor();
    return {
      status: "authenticated",
      ...(this.accountLabel ? { account_label: this.accountLabel } : {}),
    };
  }

  async inspectContext(params: InspectContextRequest, ctx: CallOptions): Promise<InspectContextResponse> {
    await this.checkDesktop();
    const capabilities = this.buildSessionCapabilities({ running: false });
    if (this.desktopBlocked) capabilities.send = cap(true, false, "desktop_unavailable");
    const catalog = await this.loadCatalog(ctx.signal);
    const cwd = tryCanonicalizeCwd(params.cwd ?? this.defaultCwd);
    const defaultPreset = this.currentPermissionPreset(true);
    const draft = params.draft_selections ?? {};
    const selections = buildPreSessionSelections(catalog.families, catalog.agents, draft, defaultPreset)
      .filter(item => this.acp || item.id === "model" || item.id === "thought_level");
    if (!this.acp) {
      const { rpc } = await this.pool.ensureWorker(this.createAppDataDirValue);
      const allowed = rpc instanceof NativeRuntime ? await rpc.permissionOptions(ctx.signal) : [];
      const fallbackMode = allowed.includes(defaultPreset) ? defaultPreset : "default";
      if (allowed.length) selections.push(modeSelection(
        isAgyPermissionPreset(draft.mode) && allowed.includes(draft.mode) ? draft.mode : fallbackMode, allowed));
    }
    return {
      agent: this.agentRef(),
      cwd,
      capabilities,
      selections,
      commands: (this.acp ? [...DEFAULT_AGY_COMMANDS] : []),
    };
  }

  protected currentPermissionPreset(refreshFromDisk = false): AgyPermissionPreset {
    if (refreshFromDisk) {
      const dirs = this.createAppDataDirValue !== this.primaryAppDataDir
        ? [this.createAppDataDirValue, this.primaryAppDataDir]
        : [this.primaryAppDataDir];
      const existingDir = dirs.find((dir) => existsSync(agySettingsPath(this.geminiDir, dir)));
      if (existingDir) {
        this.permissionPreset = readAgySettingsPresetSync(this.geminiDir, existingDir, this.options.acpArgs);
      }
    }
    return this.permissionPreset;
  }

  // ── AapHandler: session listing & lifecycle ──────────────────────────────────────────────────

  async getSessions(
    params: { agent?: string; cwd?: string; cursor?: string; limit?: number; summary_only?: boolean },
    ctx: CallOptions,
  ): Promise<{ sessions: Session[]; next_cursor?: string }> {
    if (params.agent && params.agent !== this.agentId) return { sessions: [] };
    await this.refreshSessionIndex(ctx.signal);
    let sessions = this.engine
      .listSessions({
        ...(params.agent ? { agent: params.agent } : {}),
        ...(params.summary_only !== undefined ? { summaryOnly: params.summary_only } : {}),
      })
      .filter((session) => this.isListedAndVisible(session.id));
    if (params.cwd) {
      const cwd = tryCanonicalizeCwd(params.cwd);
      sessions = sessions.filter((session) => session.cwd === cwd);
    }
    const limit = Math.min(Math.max(params.limit ?? 100, 1), 500);
    const offset = decodeSessionsCursor(params.cursor);
    const page = sessions.slice(offset, offset + limit);
    const nextOffset = offset + limit;
    return {
      sessions: page,
      ...(nextOffset < sessions.length ? { next_cursor: encodeSessionsCursor(nextOffset) } : {}),
    };
  }

  async *watchSessions(
    params: { agent?: string; cwd?: string; summary_only?: boolean },
    ctx: CallOptions,
  ): AsyncIterable<SessionsWatchEvent> {
    await this.refreshSessionIndex(ctx.signal).catch((err: unknown) => {
      if (err instanceof AapError && err.code === "cancelled") throw err;
    });
    const rpc = !this.acp ? (await this.pool.ensureWorker(DEFAULT_SECONDARY_APP_DATA_DIR)).rpc : undefined;
    const stopSummaries = rpc instanceof NativeRuntime ? rpc.watchSummaries() : undefined;
    const stop = this.startStoreWatcher();
    try {
      for await (const ev of this.engine.watchSessions(
        {
          ...(params.agent ? { agent: params.agent } : {}),
          ...(params.summary_only !== undefined ? { summaryOnly: params.summary_only } : {}),
        },
        ctx.signal,
      )) {
        if (ev.type === "sessions_snapshot") {
          yield { ...ev, sessions: ev.sessions.filter((session) => this.isListedAndVisible(session.id)) };
        } else {
          yield ev;
        }
      }
    } finally {
      stopSummaries?.();
      stop();
    }
  }

  async getSession(params: { session_id: ID }, ctx: CallOptions): Promise<{ session: Session }> {
    const st = await this.ensureHydrated(params.session_id, ctx.signal);
    return { session: this.engine.getSession(st.sessionId) };
  }

  async createSession(params: CreateSessionRequest, ctx: CallOptions): Promise<CreateSessionResponse> {
    if (params.agent && params.agent !== this.agentId) {
      throw new AapError("invalid_argument", `Unknown agent: ${params.agent}`);
    }
    const requestId = params.client_request_id?.trim();
    if (requestId) {
      const cached = this.createRequestCache.get(requestId);
      if (cached) return cached;
    }

    const cwd = tryCanonicalizeCwd(params.cwd ?? this.defaultCwd);
    if (!existsSync(cwd)) {
      throw new AapError("invalid_argument", `Working directory does not exist: ${cwd}`);
    }
    const selections = params.selections ?? {};
    const agentPersona =
      typeof selections.agent === "string" && selections.agent.trim() ? selections.agent.trim() : undefined;
    if (!this.acp && agentPersona) {
      throw new AapError("unsupported_capability", "Configure agents in the Antigravity host");
    }
    const appDataDir = this.createAppDataDirValue;

    this.currentPermissionPreset(true);
    let requestedModePreset: AgyPermissionPreset | undefined;
    if (selections.mode !== undefined && this.acp) {
      if (!isAgyPermissionPreset(selections.mode)) {
        throw new AapError(
          "invalid_argument",
          `Unknown value for selection "mode": ${JSON.stringify(selections.mode)}. Available: request-review, default, auto, turbo`,
        );
      }
      requestedModePreset = selections.mode;
      await this.applyPermissionPreset(requestedModePreset, null, ctx.signal);
    }

    const worker = await this.pool.ensureWorker(appDataDir, agentPersona);
    const setup = await this.rpcRequest<AgySessionSetupResult>(
      worker,
      "session/new",
      { cwd, mcpServers: [], ...(!this.acp ? { selections } : {}) },
      ctx.signal,
    );
    const sessionId = typeof setup?.sessionId === "string" && setup.sessionId.trim() ? setup.sessionId.trim() : undefined;
    if (!sessionId) throw new AapError("internal", "Antigravity session/new returned no sessionId");
    worker.openSessions.add(sessionId);

    this.deletedIds.delete(sessionId);
    this.listedIds.add(sessionId);
    const st = this.ensureManagedSession(sessionId, {
      appDataDir,
      cwd,
      ...(params.title?.trim() ? { title: params.title.trim() } : {}),
      ...(agentPersona ? { agentPersona } : {}),
      hydrated: true,
    });
    this.applySetup(st, setup);

    if (this.acp && (requestedModePreset !== undefined || this.permissionPreset !== "default")) {
      await this.syncAcpMode(st, worker, this.permissionPreset, ctx.signal);
    }

    const selectionValues: Record<string, SelectionValue> = {};
    for (const [id, value] of Object.entries(selections)) {
      if (id === "agent" || (id === "mode" && (this.acp || value === "default"))) continue;
      // The native backend already started on the validated concrete variant.
      if (!this.acp && (id === "model" || id === "thought_level")) continue;
      selectionValues[id] = value;
    }
    try {
      if (Object.keys(selectionValues).length > 0) await this.applySelectionMap(st, selectionValues, ctx.signal);
      if (params.title?.trim()) {
        if (worker.rpc instanceof NativeRuntime) await worker.rpc.annotate(sessionId, { title: params.title.trim() });
        else await writeAnnotationPatch(this.geminiDir, appDataDir, sessionId, { title: params.title.trim() });
      }
    } catch (error) {
      if (worker.rpc instanceof NativeRuntime) {
        // Never remove a conversation another client has already used. An
        // aborted creation request must not cancel the cleanup itself.
        try {
          await worker.rpc.remove(sessionId, AbortSignal.timeout(5000), true);
          this.deletedIds.add(sessionId);
        } catch (cleanup) {
          this.options.onStderr?.("Could not remove empty Antigravity conversation: " + String(cleanup));
        }
        worker.openSessions.delete(sessionId);
        this.removeManagedSession(sessionId);
      }
      throw error;
    }
    this.persistSessionHeader(st);

    let sendResult: SendResult | undefined;
    if (params.initial_send) {
      sendResult = await this.send(
        {
          session_id: sessionId,
          client_msg_id: params.initial_send.client_msg_id,
          parts: params.initial_send.parts,
          ...(params.initial_send.command ? { command: params.initial_send.command } : {}),
          ...(params.initial_send.delivery ? { delivery: params.initial_send.delivery } : {}),
        },
        ctx,
      );
    }

    const response: CreateSessionResponse = {
      session: this.engine.getSession(sessionId),
      ...(sendResult ? { send_result: sendResult } : {}),
    };
    if (requestId) {
      this.createRequestCache.set(requestId, response);
      if (this.createRequestCache.size > 128) {
        const oldest = this.createRequestCache.keys().next().value;
        if (oldest !== undefined) this.createRequestCache.delete(oldest);
      }
    }
    return response;
  }

  async renameSession(
    params: { session_id: ID; title: string },
    _ctx: CallOptions,
  ): Promise<{ session: Session }> {
    const title = params.title.trim();
    if (!title) throw new AapError("invalid_argument", "title must not be empty");
    const st = await this.stateFromIndex(params.session_id);
    const worker = await this.pool.ensureWorker(st.appDataDir, st.agentPersona);
    if (worker.rpc instanceof NativeRuntime) await worker.rpc.annotate(st.sessionId, { title });
    else await writeAnnotationPatch(this.geminiDir, st.appDataDir, st.sessionId, { title });
    st.title = title;
    this.persistSessionHeader(st, new Date().toISOString());
    return { session: this.engine.getSession(st.sessionId) };
  }

  async deleteSession(params: { session_id: ID }, ctx: CallOptions): Promise<{ ok: true }> {
    const st = await this.stateFromIndex(params.session_id);
    if (st.running) throw new AapError("busy", "Session has a running turn; interrupt it first");

    const index = this.readIndex();
    const childIds = [...(index.childrenByParent.get(st.sessionId) ?? [])];
    const worker = await this.pool.ensureWorker(st.appDataDir, st.agentPersona);
    if (worker.rpc instanceof NativeRuntime) await worker.rpc.remove(st.sessionId, ctx.signal);
    for (const id of [st.sessionId, ...childIds]) {
      await this.pool.closeSessionOnAllWorkers(id).catch(() => undefined);
    }

    if (!(worker.rpc instanceof NativeRuntime)) try {
      await this.cli.cleanConversation(st.sessionId, ctx.signal);
    } catch (err) {
      if (err instanceof AapError && err.code === "not_found") {
        // Some Antigravity builds only expose on-disk files to third parties; delete them directly.
        await deleteIdleConversationFiles(this.geminiDir, st.appDataDir, st.sessionId, childIds);
      } else {
        throw err;
      }
    }

    this.deletedIds.add(st.sessionId);
    for (const childId of childIds) {
      this.deletedIds.add(childId);
      this.removeManagedSession(childId);
    }
    this.removeManagedSession(st.sessionId);
    return { ok: true };
  }

  async forkSession(
    params: { session_id: ID; upto_turn_id?: ID; title?: string },
    ctx: CallOptions,
  ): Promise<{ session: Session }> {
    if (params.upto_turn_id && this.acp) {
      throw new AapError(
        "unsupported_capability",
        "Antigravity can only fork a conversation at the latest turn, not at an arbitrary turn",
      );
    }
    const st = await this.ensureHydrated(params.session_id, ctx.signal);
    if (st.running) throw new AapError("busy", "Cannot fork while a turn is running");
    const worker = await this.pool.ensureWorker(st.appDataDir, st.agentPersona);
    const res = await this.rpcRequest<{ sessionId?: string }>(
      worker,
      "session/fork",
      { sessionId: st.sessionId, cwd: st.cwd, ...(params.upto_turn_id ? {
        target: { id: params.upto_turn_id, turns: this.engine.getTurns(st.sessionId) },
      } : {}) },
      ctx.signal,
    );
    const newId = typeof res?.sessionId === "string" ? res.sessionId.trim() : "";
    if (!newId) throw new AapError("internal", "Antigravity session/fork returned no sessionId");
    worker.openSessions.add(newId);

    const title = params.title?.trim() || `${st.title} (fork)`;
    if (worker.rpc instanceof NativeRuntime) await worker.rpc.annotate(newId, { title });
    else await writeAnnotationPatch(this.geminiDir, st.appDataDir, newId, { title });
    this.deletedIds.delete(newId);
    this.ensureManagedSession(newId, {
      appDataDir: st.appDataDir,
      cwd: st.cwd,
      title,
      ...(st.agentPersona ? { agentPersona: st.agentPersona } : {}),
    });
    this.listedIds.add(newId);
    const forked = await this.ensureHydrated(newId, ctx.signal);
    return { session: this.engine.getSession(forked.sessionId) };
  }

  async rewindSession(
    _params: { session_id: ID; after_turn_id: ID | null; mode?: "conversation" | "files" | "both" },
    _ctx: CallOptions,
  ): Promise<{ epoch: string }> {
    if (this.acp || !_params.after_turn_id || _params.mode === "files") {
      throw new AapError("unsupported_capability", "Antigravity requires a retained turn and cannot rewind only files");
    }
    const st = await this.ensureHydrated(_params.session_id, _ctx.signal);
    if (st.running || this.engine.getQueued(st.sessionId).length) throw new AapError("busy", "Finish pending tasks first");
    const worker = await this.pool.ensureWorker(st.appDataDir, st.agentPersona);
    if (!(worker.rpc instanceof NativeRuntime)) throw new AapError("unsupported_capability", "Native rewind unavailable");
    await worker.rpc.rewind(st.sessionId, this.engine.getTurns(st.sessionId), _params.after_turn_id, _params.mode === "both", _ctx.signal);
    st.hydrated = false;
    st.lastContextUsedTokens = undefined;
    st.hydratedBrainSlots.clear();
    st.lazyBrainSlots.clear();
    this.engine.updateSession(st.sessionId, session => ({ ...session, usage: undefined }));
    for (const slot of this.engine.getSlots(st.sessionId)) this.engine.deleteSlot(st.sessionId, slot.id);
    await this.ensureHydrated(st.sessionId, _ctx.signal);
    return { epoch: this.engine.getSnapshot(st.sessionId).epoch };
  }

  async runSessionAction(
    params: { session_id: ID; action_id: string; input?: string },
    ctx: CallOptions,
  ): Promise<RunSessionActionResponse> {
    if (!this.acp && (params.action_id === "archive" || params.action_id === "unarchive")) {
      const st = await this.stateFromIndex(params.session_id);
      if (st.running) throw new AapError("busy", "Wait for the running turn to finish");
      const { rpc } = await this.pool.ensureWorker(st.appDataDir);
      if (!(rpc instanceof NativeRuntime)) throw new AapError("busy", "Reconnect to Antigravity");
      const archived = params.action_id === "archive";
      await rpc.annotate(st.sessionId, { archived });
      if (archived) {
        this.archivedIds.add(st.sessionId);
        if (this.engine.hasSession(st.sessionId)) this.removeManagedSession(st.sessionId);
        return { deleted: true, notice: "Conversation archived" };
      }
      this.archivedIds.delete(st.sessionId);
      await this.refreshSessionIndex(ctx.signal);
      return { notice: "Conversation restored" };
    }
    if (params.action_id === "reload") {
      const st = await this.stateFromIndex(params.session_id);
      const assertIdle = () => {
        const cur = this.engine.getSession(st.sessionId);
        if (
          st.running ||
          st.activePrompts.size > 0 ||
          cur.status === "running" ||
          cur.status === "waiting_interaction"
        ) {
          throw new AapError("busy", "Wait for the running turn to finish before reloading");
        }
      };
      assertIdle();
      if (st.hydrating) {
        await awaitWithAbort(st.hydrating, ctx.signal).catch(() => undefined);
        assertIdle();
      }
      const latest = this.readIndex().summaries.get(st.sessionId);
      if (latest) {
        if (latest.cwd) st.cwd = latest.cwd;
        if (latest.title?.trim()) st.title = latest.title.trim();
        st.appDataDir = latest.appDataDir;
        if (latest.updatedAt) {
          this.engine.updateSession(st.sessionId, (cur) => ({
            ...cur,
            updated_at: latest.updatedAt!,
          }));
        }
      }
      await this.resetSessionRuntime(st);
      await this.ensureHydrated(st.sessionId, ctx.signal);
      return { session: this.engine.getSession(st.sessionId) };
    }
    const st = await this.ensureHydrated(params.session_id, ctx.signal);
    switch (params.action_id) {
      case "compact_context": {
        if (st.running) throw new AapError("busy", "Wait for the running turn to finish before compacting");
        await this.startTurn(
          st,
          {
            session_id: st.sessionId,
            client_msg_id: `act_${randomUUID()}`,
            parts: [],
            command: {
              id: "compact",
              name: "compact",
              ...(params.input?.trim() ? { args: params.input.trim() } : {}),
            },
          },
          ctx.signal,
        );
        return {};
      }
      case "compact_db": {
        if (st.running) throw new AapError("busy", "Wait for the running turn to finish");
        this.assertPrimaryAppDataDir(st, "Database compaction");
        const { notice } = await this.cli.compactConversationDb(st.sessionId, "compact", ctx.signal);
        this.persistSessionHeader(st);
        return { notice };
      }
      case "undo_compact_db": {
        if (st.running) throw new AapError("busy", "Wait for the running turn to finish");
        this.assertPrimaryAppDataDir(st, "Restoring a pre-compact backup");
        const { notice } = await this.cli.compactConversationDb(st.sessionId, "undo", ctx.signal);
        await this.resetSessionRuntime(st);
        return { notice, session: this.engine.getSession(st.sessionId) };
      }
      case "delete_compact_backup": {
        if (st.running) throw new AapError("busy", "Wait for the running turn to finish");
        this.assertPrimaryAppDataDir(st, "Deleting a pre-compact backup");
        const { notice } = await this.cli.compactConversationDb(st.sessionId, "delete-backups", ctx.signal);
        this.persistSessionHeader(st);
        return { notice };
      }
      case "archive": {
        await writeAnnotationPatch(this.geminiDir, st.appDataDir, st.sessionId, { archived: true });
        this.archivedIds.add(st.sessionId);
        this.removeManagedSession(st.sessionId);
        return { deleted: true, notice: "Conversation archived" };
      }
      default:
        throw new AapError("invalid_argument", `Unknown session action: ${params.action_id}`);
    }
  }

  protected async stateFromIndex(sessionId: ID): Promise<ManagedSessionState> {
    if (this.deletedIds.has(sessionId)) {
      throw new AapError("not_found", `Session not found: ${sessionId}`);
    }
    const existing = this.managedSessions.get(sessionId);
    if (existing) return existing;
    const index = this.readIndex();
    const summary = index.summaries.get(sessionId);
    const inferred = summary?.appDataDir ?? inferSessionAppDataDir(this.geminiDir, sessionId, this.appDataDirs());
    if (!summary && !inferred) throw new AapError("not_found", `Session not found: ${sessionId}`);
    return this.ensureManagedSession(sessionId, {
      appDataDir: summary?.appDataDir ?? inferred!,
      ...(summary?.cwd ? { cwd: summary.cwd } : {}),
      ...(summary?.title?.trim() ? { title: summary.title } : {}),
      ...(summary?.updatedAt ? { updatedAt: summary.updatedAt } : {}),
    });
  }

  protected assertPrimaryAppDataDir(st: ManagedSessionState, operation: string): void {
    if (st.appDataDir !== DEFAULT_PRIMARY_APP_DATA_DIR) {
      throw new AapError(
        "invalid_argument",
        `${operation} is only available for conversations in the CLI app data directory (${DEFAULT_PRIMARY_APP_DATA_DIR})`,
      );
    }
  }

  // ── Selections ───────────────────────────────────────────────────────────────────────────────

  protected async applySelectionMap(
    st: ManagedSessionState,
    values: Record<string, SelectionValue>,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const entries = Object.entries(values).sort(([a], [b]) =>
      a === "mode" ? -1 : b === "mode" ? 1 : a === "model" ? -1 : b === "model" ? 1 : 0,
    );
    for (const [id, value] of entries) {
      if (id === "agent") {
        throw new AapError("invalid_argument", "Agent persona can only be chosen when creating a session");
      }
      // Re-derive valid selections on each step because changing `model` refreshes model-dependent `thought_level` options.
      const live = this.liveSelections(st);
      const known = new Map(live.map((selection) => [selection.id, selection]));
      if (!known.has(id)) {
        throw new AapError(
          "invalid_argument",
          `Unknown selection "${id}". Available: ${[...known.keys()].join(", ") || "(none)"}`,
        );
      }
      if (Array.isArray(value)) {
        throw new AapError("invalid_argument", `Selection "${id}" accepts a single value`);
      }
      const selection = known.get(id)!;
      const optionValues = selection.options?.map((option) => option.value) ?? [];
      if (
        selection.kind === "single" &&
        (this.acp || id !== "model") &&
        optionValues.length > 0 &&
        (typeof value !== "string" || !optionValues.includes(value))
      ) {
        throw new AapError(
          "invalid_argument",
          `Unknown value for selection "${id}": ${JSON.stringify(value)}. Available: ${optionValues.join(", ")}`,
        );
      }
      if (id === "mode" && isAgyPermissionPreset(value)) {
        if (this.acp) await this.applyPermissionPreset(value, st, signal);
        else {
          if (st.running) throw new AapError("busy", "Wait until the conversation is idle");
          const { rpc } = await this.pool.ensureWorker(st.appDataDir);
          if (!(rpc instanceof NativeRuntime)) throw new AapError("unsupported_capability", "Native permission control unavailable");
          st.allowedModes = await rpc.setMode(st.sessionId, value, signal);
          st.nativeMode = value;
          this.persistSessionHeader(st);
        }
        continue;
      }
      const worker = await this.pool.ensureWorker(st.appDataDir, st.agentPersona);
      await this.ensureSessionOpenOnWorker(st, worker, signal);
      await this.applyOneSelection(st, worker, id, value, signal);
    }
    this.persistSessionHeader(st);
  }

  protected hasRunningSessionOnWorker(worker: AgyWorkerInstance): boolean {
    for (const session of this.managedSessions.values()) {
      if (session.running && buildWorkerKey(session.appDataDir, session.agentPersona) === worker.key) {
        return true;
      }
    }
    return false;
  }

  protected async applyPermissionPreset(
    preset: AgyPermissionPreset,
    st: ManagedSessionState | null,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    if (!this.acp) throw new AapError("unsupported_capability", "Use the Antigravity host permissions");
    await writeAgySettingsPreset(this.geminiDir, this.primaryAppDataDir, preset);
    for (const dir of this.appDataDirs()) {
      if (dir === this.primaryAppDataDir) continue;
      if (dir === this.createAppDataDirValue || this.hasLocalAppDataDir(dir)) {
        await writeAgySettingsPreset(this.geminiDir, dir, preset);
      }
    }
    const changed = this.permissionPreset !== preset;
    this.permissionPreset = preset;

    if (changed) {
      for (const worker of this.pool.allWorkers()) {
        if (this.hasRunningSessionOnWorker(worker)) {
          this.workersPendingRecycle.add(worker.key);
        } else {
          this.workersPendingRecycle.delete(worker.key);
          await this.pool.recycleWorker(worker.appDataDir, worker.agentPersona);
          // Eagerly restart the recycled worker with the new settings.json instead of waiting lazily.
          if (!worker.agentPersona) {
            await this.ensureAndWarmWorker(worker.appDataDir);
          }
        }
      }
    }

    if (st) {
      const targetKey = buildWorkerKey(st.appDataDir, st.agentPersona);
      const aliveWorker = this.pool.allWorkers().find((w) => w.key === targetKey);
      if (aliveWorker && aliveWorker.openSessions.has(st.sessionId)) {
        await this.syncAcpMode(st, aliveWorker, preset, signal);
      }
    }

    for (const session of this.managedSessions.values()) {
      this.persistSessionHeader(session);
    }
  }

  protected async syncAcpMode(
    st: ManagedSessionState,
    worker: AgyWorkerInstance,
    preset: AgyPermissionPreset,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    if (worker.rpc instanceof NativeRuntime) return;
    const targetMode = acpModeForPreset(preset);
    try {
      await this.setConfigOption(worker, st, "mode", targetMode, signal);
    } catch (err) {
      if (isUnsupportedMethod(err)) {
        try {
          await this.rpcRequest(worker, "session/set_mode", { sessionId: st.sessionId, modeId: targetMode }, signal);
          if (st.legacyModes) st.legacyModes = { ...st.legacyModes, currentModeId: targetMode };
        } catch {
          // Best-effort: older builds or enterprise accounts may restrict specific ACP execution modes.
        }
        return;
      }
      if (err instanceof JsonRpcRemoteError && err.code === -32602) {
        // e.g. `auto` unavailable on enterprise accounts; settings.json still enforces the preset.
        return;
      }
      throw this.selectionError("mode", preset, err);
    }
  }

  protected async ensureSessionOpenOnWorker(
    st: ManagedSessionState,
    worker: AgyWorkerInstance,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    if (worker.openSessions.has(st.sessionId)) return;
    const savedModel = st.configOptions.find((o) => (o.configId ?? o.id) === "model")?.currentValue;
    const savedThought = st.configOptions.find((o) => (o.configId ?? o.id) === "thought_level")?.currentValue;
    try {
      await this.rpcRequest<AgySessionSetupResult>(
        worker,
        "session/resume",
        { sessionId: st.sessionId, cwd: st.cwd, mcpServers: [] },
        signal,
      );
      worker.openSessions.add(st.sessionId);
      // Re-sync the session's model & thinking level onto the freshly resumed worker (best-effort).
      if (typeof savedModel === "string" && savedModel) {
        await this.setConfigOption(worker, st, "model", savedModel, signal).catch(() => undefined);
      }
      if (typeof savedThought === "string" && savedThought) {
        await this.setConfigOption(worker, st, "thought_level", savedThought, signal).catch(() => undefined);
      }
    } catch (err) {
      if (!isUnsupportedMethod(err)) throw err;
      st.hydrated = false;
      await this.ensureHydrated(st.sessionId, signal);
    }
    if (this.permissionPreset !== "default") {
      await this.syncAcpMode(st, worker, this.permissionPreset, signal);
    }
  }

  protected maybeRecyclePendingWorker(st: ManagedSessionState): void {
    if (this.workersPendingRecycle.size === 0) return;
    const key = buildWorkerKey(st.appDataDir, st.agentPersona);
    if (!this.workersPendingRecycle.has(key)) return;
    const worker = this.pool.allWorkers().find((w) => w.key === key);
    if (!worker) {
      this.workersPendingRecycle.delete(key);
      return;
    }
    if (this.hasRunningSessionOnWorker(worker)) return;
    this.workersPendingRecycle.delete(key);
    void this.pool
      .recycleWorker(worker.appDataDir, worker.agentPersona)
      .then(() => {
        if (!worker.agentPersona) return this.ensureAndWarmWorker(worker.appDataDir);
        return undefined;
      })
      .catch(() => undefined);
  }

  protected async applyOneSelection(
    st: ManagedSessionState,
    worker: AgyWorkerInstance,
    id: string,
    value: string | boolean,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    if (id === "model" && typeof value === "string") {
      try {
        await this.setConfigOption(worker, st, id, value, signal);
      } catch (err) {
        if (!isUnsupportedMethod(err)) throw this.selectionError(id, value, err);
        await this.rpcRequest(worker, "session/set_model", { sessionId: st.sessionId, modelId: value }, signal);
      }
      return;
    }
    try {
      await this.setConfigOption(worker, st, id, value, signal);
    } catch (err) {
      throw this.selectionError(id, value, err);
    }
  }

  protected async setConfigOption(
    worker: AgyWorkerInstance,
    st: ManagedSessionState,
    id: string,
    value: string | boolean,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const res = await worker.rpc.request<{ configOptions?: AgySessionConfigOption[]; mimeTypes?: string[] } | null>(
      "session/set_config_option",
      typeof value === "boolean"
        ? { sessionId: st.sessionId, configId: id, type: "boolean", value }
        : { sessionId: st.sessionId, configId: id, value },
      signal,
    );
    if (res && Array.isArray(res.configOptions) && res.configOptions.length > 0) {
      st.configOptions = res.configOptions;
      if (!this.acp) st.mimeTypes = res.mimeTypes;
      return;
    }
    st.configOptions = st.configOptions.map((opt) =>
      (opt.configId ?? opt.id) === id ? { ...opt, currentValue: value } : opt,
    );
  }

  protected selectionError(id: string, value: SelectionValue, err: unknown): AapError {
    if (err instanceof JsonRpcRemoteError) {
      if (err.code === -32602) {
        return new AapError(
          "invalid_argument",
          `Antigravity rejected selection "${id}" = ${JSON.stringify(value)}: ${err.rawMessage}`,
          { cause: err },
        );
      }
      if (err.code === -32601) {
        return new AapError("unsupported_capability", `Antigravity does not support selection "${id}"`, {
          cause: err,
        });
      }
    }
    return agyErrorToAapError(err);
  }
  // ── AapHandler: snapshot & timeline ─────────────────────────────────────────────────────────

  async getSnapshot(
    params: { session_id: ID; max_turns?: number; include_commands?: boolean; slot_kinds?: SlotKind[] },
    ctx: CallOptions,
  ): Promise<Snapshot> {
    const st = await this.ensureHydrated(params.session_id, ctx.signal);
    if (!this.acp && !st.running && !st.transcriptFallback) {
      const worker = await this.pool.ensureWorker(st.appDataDir, st.agentPersona);
      if (worker.rpc instanceof NativeRuntime) {
        // Preserve access to the last confirmed read if the desktop is temporarily unavailable.
        await worker.rpc.refresh(st.sessionId, ctx.signal).catch(() => ctx.signal?.throwIfAborted());
      }
    }
    this.flushPendingDeltas(st.sessionId);
    const snapshot = this.engine.getSnapshot(st.sessionId, params.max_turns ?? 50, {
      ...(params.include_commands !== undefined ? { includeCommands: params.include_commands } : {}),
      ...(params.slot_kinds !== undefined ? { slotKinds: params.slot_kinds } : {}),
    });
    if (st.historyWindow) snapshot.has_more = true;
    return snapshot;
  }

  async getTimeline(
    params: { session_id: ID; slot_id?: ID; epoch?: string; before_turn_seq?: number; max_turns: number },
    ctx: CallOptions,
  ): Promise<TimelineSlice> {
    const st = await this.ensureHydrated(params.session_id, ctx.signal);
    this.flushPendingDeltas(st.sessionId, params.slot_id);
    const page = this.engine.getTimeline({
      session_id: st.sessionId,
      ...(params.slot_id !== undefined ? { slot_id: params.slot_id } : {}),
      ...(params.epoch !== undefined ? { epoch: params.epoch } : {}),
      ...(params.before_turn_seq !== undefined ? { before_turn_seq: params.before_turn_seq } : {}),
      max_turns: params.max_turns,
    });
    const window = st.historyWindow;
    if (!window || params.slot_id !== undefined || page.has_more) return page;
    if (page.turns.length) return { ...page, has_more: true };
    const before = Math.min(window.start, (params.before_turn_seq ?? window.start + 1) - 1);
    const worker = await this.pool.ensureWorker(st.appDataDir, st.agentPersona);
    if (!(worker.rpc instanceof NativeRuntime)) return page;
    const earlier = await worker.rpc.earlier(st.sessionId, window, before, params.max_turns, ctx.signal);
    if (st.historyWindow !== window) throw new AapError("epoch_mismatch", "Reloaded Antigravity history");
    return { epoch: page.epoch, ...earlier };
  }

  async *watchSession(
    params: { session_id: ID; max_turns?: number; include_commands?: boolean; slot_kinds?: SlotKind[] },
    ctx: CallOptions,
  ): AsyncIterable<WatchEvent> {
    ctx.signal?.throwIfAborted();
    const hydration = this.ensureHydrated(params.session_id, ctx.signal);
    const pending = this.managedSessions.get(params.session_id);
    if (pending?.hydrating && !pending.everHydratedOnce && (params.max_turns ?? 50) > 0) {
      // The consumer may stop after the preview. Keep the shared hydration
      // independent of this watch and observe rejection even on early return.
      void hydration.catch(() => {});
      const preview = loadingPreview(this.geminiDir, pending.appDataDir, pending.sessionId, params.max_turns ?? 50,
        this.engine.getSnapshot(pending.sessionId, 0, { includeCommands: false, slotKinds: params.slot_kinds }));
      if (preview) yield { type: "snapshot", snapshot: preview };
    }
    const st = await hydration;
    ctx.signal?.throwIfAborted();
    this.flushPendingDeltas(st.sessionId);
    const worker = await this.pool.ensureWorker(st.appDataDir, st.agentPersona);
    const stop = worker.rpc instanceof NativeRuntime ? worker.rpc.observe(st.sessionId) : undefined;
    this.startSlotWatcher(st);
    try {
      for await (const event of this.engine.watchSession(st.sessionId, params.max_turns ?? 50, ctx.signal, {
        ...(params.include_commands !== undefined ? { includeCommands: params.include_commands } : {}),
        ...(params.slot_kinds !== undefined ? { slotKinds: params.slot_kinds } : {}),
      })) {
        if (event.type === "snapshot") {
          if (st.historyWindow) event.snapshot.has_more = true;
          yield { ...event, snapshot: boundWatchSnapshot(event.snapshot) };
        } else yield event;
      }
    } finally {
      stop?.();
      this.stopSlotWatcher(st);
    }
  }

  // ── AapHandler: send, queue, interrupt ──────────────────────────────────────────────────────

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
    const st = await this.ensureHydrated(params.session_id, ctx.signal);
    return this.engine.deduplicateSend(params.session_id, params.client_msg_id, () =>
      this.dispatchSend(st, params, ctx.signal),
    );
  }

  protected async dispatchSend(
    st: ManagedSessionState,
    params: {
      session_id: ID;
      slot_id?: ID;
      client_msg_id: string;
      parts: ContentPart[];
      command?: CommandInvocation;
      delivery?: "auto" | "steer" | "queue";
    },
    signal: AbortSignal | undefined,
  ): Promise<SendResult> {
    if (st.mimeTypes?.length) {
      for (const part of params.parts) {
        if (part.type === "attachment" && part.media_type && /^(?:audio\/|image\/|video\/|application\/pdf$)/.test(part.media_type) &&
            !st.mimeTypes.includes(part.media_type)) {
          throw new AapError("unsupported_capability", "The selected model does not support " + part.media_type);
        }
      }
    }
    if (params.slot_id) {
      const child = params.slot_id.slice("subagent:".length);
      if (this.acp || this.subagentParentMap.get(child) !== st.sessionId || this.slotIdForChild(child) !== params.slot_id ||
          params.command || (params.delivery && params.delivery !== "auto")) {
        throw new AapError("unsupported_capability", "This subagent does not accept this input");
      }
      const worker = await this.pool.ensureWorker(st.appDataDir, st.agentPersona);
      if (!(worker.rpc instanceof NativeRuntime)) throw new AapError("unsupported_capability", "Native subagent unavailable");
      const blocks = await aapPartsToAgyPrompt(params.parts, undefined, this.promptEncodingOptions());
      await worker.rpc.child(st.sessionId, child, blocks, signal);
      const acc = this.ensureTurnAccumulator(st, params.slot_id);
      const itemId = "usr_" + randomUUID();
      this.engine.upsertItem(st.sessionId, acc.turnId, {
        id: itemId, seq: this.engine.allocateItemSeq(st.sessionId, acc.turnId, params.slot_id),
        type: "user", parts: params.parts, client_msg_id: params.client_msg_id,
      }, { slotId: params.slot_id });
      acc.pendingLiveUserEchoItemIds.push(itemId);
      this.handleSubagentUpdate(st, { subagentId: child, controllable: true }, "subagent_started");
      return { outcome: "started", turn_id: acc.turnId, item_id: itemId };
    }
    const input: DispatchSendInput = {
      session_id: st.sessionId,
      client_msg_id: params.client_msg_id,
      parts: params.parts,
      ...(params.command ? { command: params.command } : {}),
    };
    const delivery = params.delivery ?? "auto";
    if (delivery === "queue") {
      if (!this.acp && st.running && !input.command) {
        const { rpc } = await this.pool.ensureWorker(st.appDataDir, st.agentPersona);
        const blocks = await aapPartsToAgyPrompt(input.parts, undefined, this.promptEncodingOptions());
        if (rpc instanceof NativeRuntime && await rpc.enqueue(st.sessionId, blocks, input.client_msg_id, signal)) {
          return { outcome: "queued", queue_id: "native:" + input.client_msg_id };
        }
      }
      return this.enqueue(st, input);
    }
    if (delivery === "steer") {
      if (!st.running) throw new AapError("invalid_argument", "Cannot steer: no active turn");
      return this.steer(st, input, signal);
    }
    if (st.running) return this.steer(st, input, signal);
    return this.startTurn(st, input, signal);
  }

  protected enqueue(st: ManagedSessionState, input: DispatchSendInput): SendResult {
    const id = `q_${randomUUID()}`;
    const queued: QueuedMessage[] = [
      ...this.engine.getQueued(st.sessionId),
      {
        id,
        client_msg_id: input.client_msg_id,
        parts: input.parts,
        ...(input.command ? { command: input.command } : {}),
        created_at: new Date().toISOString(),
      },
    ];
    this.engine.setQueued(st.sessionId, queued);
    if (!st.running) void this.drainQueue(st);
    return { outcome: "queued", queue_id: id };
  }

  protected promptEncodingOptions() {
    const promptCaps = this.init.agentCapabilities?.promptCapabilities;
    return {
      native: !this.acp,
      inlineImageBytes: promptCaps ? Boolean(promptCaps.image) : true,
      inlineAudioBytes: Boolean(promptCaps?.audio),
    };
  }

  protected async steer(
    st: ManagedSessionState,
    input: DispatchSendInput,
    signal: AbortSignal | undefined,
  ): Promise<SendResult> {
    const acc = st.activeTurn;
    if (!acc) throw new AapError("invalid_argument", "Cannot steer: no active turn");
    const worker = await this.pool.ensureWorker(st.appDataDir, st.agentPersona);
    await this.ensureSessionOpenOnWorker(st, worker, signal);
    if (worker.rpc instanceof NativeRuntime && input.command) throw new AapError("busy", "Wait for the current task before running a command");
    const blocks = await aapPartsToAgyPrompt(input.parts, input.command, this.promptEncodingOptions());
    if (!st.running || st.activeTurn !== acc) {
      throw new AapError("invalid_argument", "Cannot steer: no active turn");
    }
    if (worker.rpc.isClosed) {
      throw new AapError("internal", "Antigravity connection is closed", { retryable: true });
    }
    const turnId = acc.turnId;
    this.flushPendingDeltas(st.sessionId);
    const itemId = `usr_${randomUUID()}`;
    const seq = this.engine.allocateItemSeq(st.sessionId, turnId);
    this.engine.upsertItem(st.sessionId, turnId, {
      id: itemId,
      seq,
      type: "user",
      client_msg_id: input.client_msg_id,
      ...(input.command ? { command: input.command } : {}),
      parts: input.parts,
    });
    acc.activeUserItemId = itemId;
    acc.activeMessageItemId = undefined;
    acc.activeThoughtItemId = undefined;
    acc.pendingLiveUserEchoItemIds.push(itemId);
    if (isCompactCommandInput(input)) {
      this.openManualCompactionNotice(st, acc);
    }

    // `agy acp` steers an active turn by accepting another `session/prompt` on the same session:
    // the server immediately resolves the superseded prompt with `end_turn` and transfers turn
    // ownership (and final usage reporting) to this request.
    const promptKey = `prompt_${randomUUID()}`;
    st.activePrompts.add(promptKey);
    void worker.rpc.request<AgyPromptResult>("session/prompt", { sessionId: st.sessionId, prompt: blocks, ...(!this.acp ? { clientMessageId: input.client_msg_id } : {}) }).then(
      (res) => {
        try {
          this.settlePrompt(st, turnId, promptKey, res);
        } catch {
          // Never let a settled prompt tear down the notification pipeline.
        }
      },
      (err: unknown) => {
        try {
          this.failPrompt(st, turnId, promptKey, err);
        } catch {
          // Same: keep the session reachable even if bookkeeping fails.
        }
      },
    );

    return { outcome: "steered", turn_id: turnId, item_id: itemId };
  }

  protected async startTurn(
    st: ManagedSessionState,
    input: DispatchSendInput,
    _signal?: AbortSignal,
  ): Promise<SendResult> {
    const worker = await this.pool.ensureWorker(st.appDataDir, st.agentPersona);
    await this.ensureSessionOpenOnWorker(st, worker, _signal);
    const native = worker.rpc instanceof NativeRuntime ? worker.rpc : undefined;
    const blocks = await aapPartsToAgyPrompt(input.parts, native ? undefined : input.command, this.promptEncodingOptions());
    if (native) await native.prepare(st.sessionId, _signal, input.command);
    try {
      const seq = this.engine.allocateTurnSeq(st.sessionId);
      const turnId = `turn_${seq}`;
      const now = new Date().toISOString();
      this.engine.upsertTurn(st.sessionId, { id: turnId, seq, status: "running", started_at: now, items: [] });
      const itemSeq = this.engine.allocateItemSeq(st.sessionId, turnId);
      const userItemId = `usr_${randomUUID()}`;
      this.engine.upsertItem(st.sessionId, turnId, {
        id: userItemId,
        seq: itemSeq,
        type: "user",
        client_msg_id: input.client_msg_id,
        ...(input.command ? { command: input.command } : {}),
        parts: input.parts,
      });

      const isCompact = isCompactCommandInput(input);
      const startedAtMs = Date.now();
      this.syncTranscriptTailBaseline(st);

      const acc = this.newAccumulator(turnId);
      acc.activeUserItemId = userItemId;
      acc.pendingLiveUserEchoItemIds.push(userItemId);
      acc.startedAtMs = startedAtMs;
      if (isCompact) {
        this.openManualCompactionNotice(st, acc);
      }
      st.activeTurn = acc;
      const promptKey = `prompt_${randomUUID()}`;
      st.activePrompts.add(promptKey);
      st.running = true;
      if (!native) this.startLiveCompactionWatcher(st);
      this.persistSessionHeader(st, undefined, "running");

      void worker.rpc.request<AgyPromptResult>("session/prompt", { sessionId: st.sessionId, prompt: blocks, ...(!this.acp ? { clientMessageId: input.client_msg_id } : {}) }).then(
        (res) => {
          try {
            this.settlePrompt(st, turnId, promptKey, res);
          } catch {
            // Never let a settled prompt tear down the notification pipeline.
          }
        },
        (err: unknown) => {
          try {
            this.failPrompt(st, turnId, promptKey, err);
          } catch {
            // Same: keep the session reachable even if bookkeeping fails.
          }
        },
      );

      return { outcome: "started", turn_id: turnId, item_id: userItemId };
    } catch (err) {
      native?.releasePrepared(st.sessionId);
      throw err;
    }
  }

  protected settlePrompt(
    st: ManagedSessionState,
    turnId: ID,
    promptKey: ID,
    res: AgyPromptResult | undefined,
  ): void {
    // A single native invocation can consume several queued turns. The
    // prompt key owns the invocation, even after its first AAP turn ends.
    if (!st.activePrompts.delete(promptKey)) return;
    this.applyPromptUsage(st.sessionId, res?.usage);
    if (this.acp && st.activeTurn?.turnId !== turnId) return;
    if (st.activePrompts.size > 0) return;
    const stopReason = typeof res?.stopReason === "string" ? res.stopReason : undefined;
    this.finishTurn(st, stopReason);
  }

  protected syncTranscriptTailBaseline(st: ManagedSessionState): void {
    const resolved = resolveTranscriptPathSync(this.geminiDir, st.appDataDir, st.sessionId, this.appDataDirs());
    if (resolved && resolved !== st.transcriptTailPath) {
      st.transcriptTailPath = resolved;
      st.transcriptTailOffset = readTranscriptFileSizeSync(resolved);
    } else if (resolved) {
      // Advance baseline if transcript grew while idle (e.g., hydration already reconciled historical checkpoints).
      const currentSize = readTranscriptFileSizeSync(resolved);
      if (currentSize > st.transcriptTailOffset) {
        st.transcriptTailOffset = currentSize;
      }
    }
  }

  protected openManualCompactionNotice(st: ManagedSessionState, acc: ManagedTurnAccumulator): void {
    const tokensBefore = this.engine.getSession(st.sessionId).usage?.context_used_tokens ?? st.lastContextUsedTokens;
    acc.isCompactTurn = true;
    acc.compactionTrigger = "manual";
    acc.tokensBeforeCompact = tokensBefore;
    const noticeSeq = this.engine.allocateItemSeq(st.sessionId, acc.turnId);
    const baseId = `cmp_${acc.turnId}`;
    const existingBase = this.engine.getItem(st.sessionId, acc.turnId, baseId);
    const noticeId = existingBase ? `${baseId}_${noticeSeq}` : baseId;
    const ext: Record<string, unknown> = {
      "aap/status": "running",
      "aap/compaction_trigger": "manual",
      ...(tokensBefore !== undefined ? { "aap/tokens_before": tokensBefore } : {}),
    };
    this.engine.upsertItem(st.sessionId, acc.turnId, {
      id: noticeId,
      seq: noticeSeq,
      type: "notice",
      kind: "compaction",
      title: "Compacting context",
      ext,
    });
    acc.compactionNoticeId = noticeId;
    acc.itemCount += 1;
    acc.hasNonUser = true;
  }

  protected settleRunningCompactionNotice(
    st: ManagedSessionState,
    acc: ManagedTurnAccumulator,
    outcome: "completed" | "failed" | "cancelled",
    opts?: { summary?: string; tokensAfter?: number; tokensBefore?: number; trigger?: "manual" | "auto" },
  ): ID | undefined {
    const noticeId = acc.compactionNoticeId;
    if (!noticeId) return undefined;
    const turn = this.engine.getTurn(st.sessionId, acc.turnId);
    const existing = turn?.items.find((it) => it.id === noticeId);
    if (!existing || existing.type !== "notice") {
      acc.compactionNoticeId = undefined;
      return undefined;
    }
    const tokensBefore =
      opts?.tokensBefore ??
      acc.tokensBeforeCompact ??
      positiveIntOrUndefined(existing.ext?.["aap/tokens_before"]);
    const tokensAfter =
      outcome === "completed"
        ? (opts?.tokensAfter ?? this.engine.getSession(st.sessionId).usage?.context_used_tokens)
        : undefined;
    const trigger = opts?.trigger ?? acc.compactionTrigger ?? parseAgyCompactionTrigger(existing.ext?.["aap/compaction_trigger"]);
    const nextExt: Record<string, unknown> = {
      ...(existing.ext ?? {}),
      "aap/status": outcome,
      ...(trigger ? { "aap/compaction_trigger": trigger } : {}),
      ...(tokensBefore !== undefined ? { "aap/tokens_before": tokensBefore } : {}),
      ...(tokensAfter !== undefined ? { "aap/tokens_after": tokensAfter } : {}),
      ...(tokensBefore !== undefined && tokensAfter !== undefined
        ? { "aa/compaction": { tokens_before: tokensBefore, tokens_after: tokensAfter } }
        : {}),
    };
    this.engine.upsertItem(st.sessionId, acc.turnId, {
      ...existing,
      title: compactionTitleForStatus(outcome),
      ...(opts?.summary ? { detail: opts.summary } : existing.detail ? { detail: existing.detail } : {}),
      ext: nextExt,
    });
    acc.compactionNoticeId = undefined;
    if (outcome === "completed") {
      acc.lastCompletedCompactionNotice = {
        id: noticeId,
        seq: existing.seq,
        ...(tokensBefore !== undefined ? { tokensBefore } : {}),
        ...(trigger ? { trigger } : {}),
      };
    }
    return noticeId;
  }

  protected patchCompactionNoticeTokensAfter(
    st: ManagedSessionState,
    turnId: ID,
    ref: { id: ID; seq: number; tokensBefore?: number; trigger?: "manual" | "auto" },
    tokensAfter: number,
  ): void {
    const existing = this.engine.getItem(st.sessionId, turnId, ref.id);
    if (!existing || existing.type !== "notice") return;
    const tokensBefore = ref.tokensBefore ?? positiveIntOrUndefined(existing.ext?.["aap/tokens_before"]);
    if (tokensBefore !== undefined && tokensAfter >= tokensBefore) return;
    const prevAfter = positiveIntOrUndefined(existing.ext?.["aap/tokens_after"]);
    // The first native usage after compaction belongs to the checkpoint.
    // Later usage updates describe the growing conversation.
    if (prevAfter === tokensAfter || (!this.acp && prevAfter !== undefined)) return;
    const nextExt: Record<string, unknown> = {
      ...(existing.ext ?? {}),
      ...(tokensBefore !== undefined ? { "aap/tokens_before": tokensBefore } : {}),
      "aap/tokens_after": tokensAfter,
      ...(tokensBefore !== undefined
        ? { "aa/compaction": { tokens_before: tokensBefore, tokens_after: tokensAfter } }
        : {}),
    };
    this.engine.upsertItem(st.sessionId, turnId, {
      ...existing,
      ext: nextExt,
    });
  }

  protected applyLiveTranscriptCheckpoint(
    st: ManagedSessionState,
    turnId: ID,
    cp: TranscriptCheckpoint,
  ): void {
    if (st.seenLiveCheckpointSteps.has(cp.stepIndex)) return;
    st.seenLiveCheckpointSteps.add(cp.stepIndex);
    const turn = this.engine.getTurn(st.sessionId, turnId);
    if (!turn) return;
    const outcome: "completed" | "failed" | "cancelled" =
      cp.status === "ERROR"
        ? "failed"
        : cp.status === "CANCELED" || cp.status === "INTERRUPTED"
          ? "cancelled"
          : "completed";

    const acc = st.activeTurn?.turnId === turnId ? st.activeTurn : null;
    if (acc?.compactionNoticeId) {
      this.settleRunningCompactionNotice(st, acc, outcome, {
        ...(cp.summary ? { summary: cp.summary } : {}),
        ...(cp.preTokens !== undefined && acc.tokensBeforeCompact === undefined ? { tokensBefore: cp.preTokens } : {}),
      });
      return;
    }

    // Check if an existing settled notice on this turn (e.g., from manual /compact) just needs its summary backfilled.
    const bareManual = turn.items.find(
      (it) => it.type === "notice" && it.kind === "compaction" && !it.detail && it.id.startsWith("cmp_"),
    );
    if (bareManual && bareManual.type === "notice" && cp.summary) {
      this.engine.upsertItem(st.sessionId, turnId, {
        ...bareManual,
        detail: cp.summary,
      });
      return;
    }

    const noticeId = `cp_${cp.stepIndex}`;
    if (turn.items.some((it) => it.id === noticeId)) return;

    this.flushPendingDeltas(st.sessionId);
    const currentUsed = this.engine.getSession(st.sessionId).usage?.context_used_tokens;
    const tokensBefore =
      st.pendingDropTokensBefore ??
      (st.lastContextUsedTokens !== undefined &&
      currentUsed !== undefined &&
      st.lastContextUsedTokens > currentUsed
        ? st.lastContextUsedTokens
        : undefined) ??
      cp.preTokens ??
      st.lastContextUsedTokens;
    st.pendingDropTokensBefore = undefined;
    const tokensAfter =
      outcome === "completed" &&
      currentUsed !== undefined &&
      tokensBefore !== undefined &&
      currentUsed < tokensBefore
        ? currentUsed
        : undefined;
    const seq = this.engine.allocateItemSeq(st.sessionId, turnId);
    const ext: Record<string, unknown> = {
      "aap/status": outcome,
      "aap/compaction_trigger": "auto",
      ...(tokensBefore !== undefined ? { "aap/tokens_before": tokensBefore } : {}),
      ...(tokensAfter !== undefined ? { "aap/tokens_after": tokensAfter } : {}),
      ...(tokensBefore !== undefined && tokensAfter !== undefined
        ? { "aa/compaction": { tokens_before: tokensBefore, tokens_after: tokensAfter } }
        : {}),
    };
    this.engine.upsertItem(st.sessionId, turnId, {
      id: noticeId,
      seq,
      type: "notice",
      kind: "compaction",
      title: compactionTitleForStatus(outcome),
      ...(cp.summary ? { detail: cp.summary } : {}),
      ext,
    });
    if (acc) {
      acc.itemCount += 1;
      acc.hasNonUser = true;
      if (outcome === "completed") {
        acc.lastCompletedCompactionNotice = {
          id: noticeId,
          seq,
          ...(tokensBefore !== undefined ? { tokensBefore } : {}),
          trigger: "auto",
        };
      }
    }
  }

  protected async pollLiveTranscriptCheckpoints(
    st: ManagedSessionState,
    opts?: { turnId?: ID; retryOnce?: boolean },
  ): Promise<void> {
    if (this.closed || this.managedSessions.get(st.sessionId) !== st) return;
    // Native trajectories already carry CHECKPOINT. Reading the transcript as
    // well can append the same notice a second time after the RPC completes.
    if (!this.acp || (st.liveCompactionPollInFlight && !opts?.turnId)) return;
    const targetTurnId = opts?.turnId ?? st.activeTurn?.turnId;
    if (!targetTurnId) return;

    st.liveCompactionPollInFlight = true;
    try {
      const scanOnce = async (): Promise<number> => {
        let transcriptPath = st.transcriptTailPath;
        if (!transcriptPath) {
          transcriptPath = resolveTranscriptPathSync(this.geminiDir, st.appDataDir, st.sessionId, this.appDataDirs());
          if (transcriptPath) {
            st.transcriptTailPath = transcriptPath;
            st.transcriptTailOffset = 0;
          }
        }
        if (!transcriptPath) return 0;
        const { nextOffset, checkpoints } = await readTranscriptCheckpointsTail(
          transcriptPath,
          st.transcriptTailOffset,
        );
        if (this.closed || this.managedSessions.get(st.sessionId) !== st) return 0;
        st.transcriptTailOffset = nextOffset;
        for (const cp of checkpoints) {
          this.applyLiveTranscriptCheckpoint(st, targetTurnId, cp);
        }
        return checkpoints.length;
      };

      const found = await scanOnce();
      if (found === 0 && opts?.retryOnce) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 250);
          timer.unref?.();
        });
        if (!this.closed && this.managedSessions.get(st.sessionId) === st) {
          await scanOnce();
        }
      }
    } catch {
      // Best-effort live transcript polling must never break the active turn.
    } finally {
      st.liveCompactionPollInFlight = false;
    }
  }

  protected startLiveCompactionWatcher(st: ManagedSessionState): void {
    this.stopLiveCompactionWatcher(st);
    const logsDirs = this.appDataDirs().map((dir) =>
      path.join(this.geminiDir, dir, "brain", st.sessionId, ".system_generated", "logs"),
    );
    st.liveCompactionWatchStop = watchDirectoriesDebounced(
      logsDirs,
      () => {
        if (st.running) void this.pollLiveTranscriptCheckpoints(st);
      },
      150,
    );
    st.liveCompactionPollTimer = setInterval(() => {
      if (st.running) void this.pollLiveTranscriptCheckpoints(st);
    }, 1000);
    st.liveCompactionPollTimer.unref?.();
  }

  protected stopLiveCompactionWatcher(st: ManagedSessionState): void {
    if (st.liveCompactionPollTimer) {
      clearInterval(st.liveCompactionPollTimer);
      st.liveCompactionPollTimer = null;
    }
    st.liveCompactionWatchStop?.();
    st.liveCompactionWatchStop = null;
  }

  protected finishTurn(st: ManagedSessionState, stopReason?: string): void {
    this.flushPendingDeltas(st.sessionId);
    this.stopLiveCompactionWatcher(st);
    const acc = st.activeTurn;
    st.activeTurn = null;
    if (acc) {
      const turn = this.engine.getTurn(st.sessionId, acc.turnId);
      if (turn && turn.status === "running") {
        const cancelled = stopReason === "cancelled" || stopReason === "canceled";
        if (acc.compactionNoticeId) {
          this.settleRunningCompactionNotice(st, acc, cancelled ? "cancelled" : "completed");
        } else if (acc.isCompactTurn && !cancelled) {
          // Ensure a manual `/compact` turn always has its compaction notice settled with final token delta.
          const noticeId = `cmp_${acc.turnId}`;
          const existing = turn.items.find((it) => it.id === noticeId);
          const tokensAfter = this.engine.getSession(st.sessionId).usage?.context_used_tokens;
          if (existing && existing.type === "notice" && tokensAfter !== undefined) {
            this.patchCompactionNoticeTokensAfter(
              st,
              acc.turnId,
              { id: noticeId, seq: existing.seq, ...(acc.tokensBeforeCompact !== undefined ? { tokensBefore: acc.tokensBeforeCompact } : {}) },
              tokensAfter,
            );
          }
        }
        if (!cancelled) {
          // Catch any CHECKPOINT written right at the end of a manual `/compact` or auto-compacted turn.
          void this.pollLiveTranscriptCheckpoints(st, {
            turnId: acc.turnId,
            retryOnce: Boolean(acc.isCompactTurn),
          });
        }
        const refreshedTurn = this.engine.getTurn(st.sessionId, acc.turnId) ?? turn;
        this.engine.upsertTurn(st.sessionId, {
          ...refreshedTurn,
          status: cancelled ? "interrupted" : "completed",
          ended_at: new Date().toISOString(),
        });
      }
    }
    st.running = false;
    st.pendingDropTokensBefore = undefined;
    this.cancelPendingInteractions(st.sessionId);
    this.persistSessionHeader(st, undefined, "idle");
    this.maybeRecyclePendingWorker(st);
    void this.drainQueue(st);
  }

  protected failPrompt(st: ManagedSessionState, turnId: ID, promptKey: ID, err: unknown): void {
    // A single native invocation can consume several queued turns. The
    // prompt key owns the invocation, even after its first AAP turn ends.
    if (!st.activePrompts.delete(promptKey)) return;
    if (this.acp && st.activeTurn?.turnId !== turnId) return;
    if (st.activePrompts.size > 0) return;
    this.flushPendingDeltas(st.sessionId);
    this.stopLiveCompactionWatcher(st);
    const acc = st.activeTurn;
    st.activeTurn = null;
    const mapped = agyErrorToAapError(err);
    if (mapped.code === "unauthenticated") {
      this.authenticated = false;
      this.syncAgentDescriptor();
    }
    if (acc) {
      const turn = this.engine.getTurn(st.sessionId, acc.turnId);
      if (turn) {
        const cancelled = mapped.code === "cancelled";
        if (acc.compactionNoticeId) {
          this.settleRunningCompactionNotice(st, acc, cancelled ? "cancelled" : "failed");
        }
        const refreshedTurn = this.engine.getTurn(st.sessionId, acc.turnId) ?? turn;
        this.engine.upsertTurn(st.sessionId, {
          ...refreshedTurn,
          status: cancelled ? "interrupted" : "error",
          ended_at: new Date().toISOString(),
          ...(cancelled ? {} : { error: classifyAgyDomainError(err) }),
        });
      }
    }
    st.running = false;
    st.pendingDropTokensBefore = undefined;
    this.cancelPendingInteractions(st.sessionId);
    this.persistSessionHeader(st, undefined, "idle");
    this.maybeRecyclePendingWorker(st);
    void this.drainQueue(st);
  }

  protected async drainQueue(st: ManagedSessionState): Promise<void> {
    if (st.running) return;
    const queued = this.engine.getQueued(st.sessionId);
    const next = queued[0];
    if (!next || next.id.startsWith("native:")) return;
    this.engine.setQueued(st.sessionId, queued.slice(1));
    try {
      await this.startTurn(
        st,
        {
          session_id: st.sessionId,
          client_msg_id: next.client_msg_id ?? next.id,
          parts: next.parts,
          ...(next.command ? { command: next.command } : {}),
        },
        undefined,
      );
    } catch (err) {
      // Put the message back and surface a visible notice instead of silently dropping it.
      this.engine.setQueued(st.sessionId, [next, ...this.engine.getQueued(st.sessionId)]);
      const mapped = agyErrorToAapError(err);
      const seq = this.engine.allocateTurnSeq(st.sessionId);
      const turnId = `turn_${seq}`;
      const now = new Date().toISOString();
      this.engine.upsertTurn(st.sessionId, {
        id: turnId,
        seq,
        status: "error",
        started_at: now,
        ended_at: now,
        error: classifyAgyDomainError(err),
        items: [],
      });
      const itemSeq = this.engine.allocateItemSeq(st.sessionId, turnId);
      this.engine.upsertItem(st.sessionId, turnId, {
        id: `notice_${turnId}`,
        seq: itemSeq,
        type: "notice",
        kind: "queue_error",
        title: "Queued message not delivered",
        detail: mapped.message,
      });
      this.persistSessionHeader(st);
    }
  }

  async cancelQueued(params: { session_id: ID; queue_id: ID }, _ctx: CallOptions): Promise<{ ok: true }> {
    const queued = this.engine.getQueued(params.session_id);
    const next = queued.filter((item) => item.id !== params.queue_id);
    if (next.length === queued.length) {
      throw new AapError("not_found", `Queued message not found: ${params.queue_id}`);
    }
    if (params.queue_id.startsWith("native:")) {
      const st = await this.ensureHydrated(params.session_id, _ctx.signal);
      const { rpc } = await this.pool.ensureWorker(st.appDataDir, st.agentPersona);
      if (!(rpc instanceof NativeRuntime)) throw new AapError("busy", "Reconnect to Antigravity");
      await rpc.dequeue(st.sessionId, params.queue_id, _ctx.signal);
    }
    this.engine.setQueued(params.session_id, this.engine.getQueued(params.session_id).filter(q => q.id !== params.queue_id));
    return { ok: true };
  }

  async promoteQueued(
    params: { session_id: ID; queue_id: ID; mode: "steer" | "interrupt_and_send" },
    ctx: CallOptions,
  ): Promise<SendResult> {
    const st = await this.ensureHydrated(params.session_id, ctx.signal);
    const queued = this.engine.getQueued(st.sessionId);
    const index = queued.findIndex((item) => item.id === params.queue_id);
    if (index === -1) throw new AapError("not_found", `Queued message not found: ${params.queue_id}`);
    const message = queued[index]!;
    await this.cancelQueued(params, ctx);
    const input: DispatchSendInput = {
      session_id: st.sessionId,
      client_msg_id: message.client_msg_id ?? message.id,
      parts: message.parts,
      ...(message.command ? { command: message.command } : {}),
    };
    if (params.mode === "steer") {
      if (!st.running) return this.startTurn(st, input, ctx.signal);
      return this.steer(st, input, ctx.signal);
    }
    if (st.running) await this.interruptInternal(st);
    return this.startTurn(st, input, ctx.signal);
  }

  async interrupt(params: { session_id: ID; slot_id?: ID }, ctx: CallOptions): Promise<{ ok: true }> {
    const st = await this.ensureHydrated(params.session_id, ctx.signal);
    if (params.slot_id) {
      const child = params.slot_id.slice("subagent:".length);
      if (!this.acp && params.slot_id === this.slotIdForChild(child) && this.subagentParentMap.get(child) === st.sessionId) {
        const worker = await this.pool.ensureWorker(st.appDataDir, st.agentPersona);
        if (worker.rpc instanceof NativeRuntime) {
          await worker.rpc.child(st.sessionId, child, undefined, ctx.signal);
          return { ok: true };
        }
      }
      throw new AapError(
        "unsupported_capability",
        "Antigravity can only interrupt the whole session, not an individual subagent slot",
      );
    }
    await this.interruptInternal(st);
    return { ok: true };
  }

  protected async interruptInternal(st: ManagedSessionState): Promise<void> {
    const worker = await this.pool.ensureWorker(st.appDataDir, st.agentPersona);
    if (worker.rpc instanceof NativeRuntime) { if (st.running) await worker.rpc.cancel(st.sessionId); }
    else if (!worker.rpc.isClosed) {
      try {
        worker.rpc.notify("session/cancel", { sessionId: st.sessionId });
      } catch {
        // Connection already gone; the prompt promise rejects on its own.
      }
    }
    this.flushPendingDeltas(st.sessionId);
    this.stopLiveCompactionWatcher(st);
    this.cancelPendingInteractions(st.sessionId);
    if (st.activeTurn) {
      const acc = st.activeTurn;
      const turn = this.engine.getTurn(st.sessionId, acc.turnId);
      if (turn && turn.status === "running") {
        if (acc.compactionNoticeId) {
          this.settleRunningCompactionNotice(st, acc, "cancelled");
        }
        const refreshedTurn = this.engine.getTurn(st.sessionId, acc.turnId) ?? turn;
        this.engine.upsertTurn(st.sessionId, {
          ...refreshedTurn,
          status: "interrupted",
          ended_at: new Date().toISOString(),
        });
      }
      st.activeTurn = null;
    }
    st.activePrompts.clear();
    st.running = false;
    st.pendingDropTokensBefore = undefined;
    this.persistSessionHeader(st, undefined, "idle");
    this.maybeRecyclePendingWorker(st);
  }

  // ── AapHandler: selections, commands, interactions ──────────────────────────────────────────

  async setSelections(
    params: { session_id: ID; values: Record<string, SelectionValue> },
    ctx: CallOptions,
  ): Promise<{ selections: Selection[] }> {
    const st = await this.ensureHydrated(params.session_id, ctx.signal);
    await this.applySelectionMap(st, params.values, ctx.signal);
    return { selections: this.engine.getSession(st.sessionId).selections };
  }

  async runCommand(
    params: { session_id: ID; command_id: string; args?: string },
    ctx: CallOptions,
  ): Promise<{ notice?: string }> {
    const st = await this.ensureHydrated(params.session_id, ctx.signal);
    if (st.running) {
      throw new AapError("busy", "A turn is running; wait for it to finish before running a command");
    }
    const definitions = st.commands.length > 0 ? st.commands : (this.acp ? [...DEFAULT_AGY_COMMANDS] : []);
    const command = definitions.find((c) => c.id === params.command_id || c.name === params.command_id);
    if (!command) {
      throw new AapError(
        "invalid_argument",
        `Unknown command: ${params.command_id}. Available: ${definitions.map((c) => c.name).join(", ")}`,
      );
    }
    if (command.execution !== "turn") {
      throw new AapError("unsupported_capability", `Command ${command.name} is not a turn command`);
    }
    await this.startTurn(
      st,
      {
        session_id: st.sessionId,
        client_msg_id: `cmd_${randomUUID()}`,
        parts: [],
        command: {
          id: command.id,
          name: command.name,
          ...(params.args?.trim() ? { args: params.args.trim() } : {}),
        },
      },
      ctx.signal,
    );
    return {};
  }

  async interact(
    params: { session_id: ID; interaction_id: ID; action_id: string; input?: unknown },
    _ctx: CallOptions,
  ): Promise<{ resolved: boolean }> {
    const pending = this.pendingInteractions.get(params.interaction_id);
    if (!pending) {
      // Throws `interaction_closed` when it was answered already, `not_found` when it never existed.
      this.engine.closeInteraction(params.session_id, params.interaction_id);
      throw new AapError(
        "internal",
        `Interaction ${params.interaction_id} is registered but has no pending runtime request`,
      );
    }
    if (pending.sessionId !== params.session_id) {
      throw new AapError("invalid_argument", `Interaction ${params.interaction_id} belongs to another session`);
    }

    const interaction = this.engine.getInteraction(params.session_id, params.interaction_id);
    let result: unknown;
    if (pending.kind === "permission") {
      if (interaction && !interaction.actions.some((action) => action.id === params.action_id)) {
        throw new AapError("invalid_argument", `Unknown permission option: ${params.action_id}`);
      }
      result = { outcome: { outcome: "selected", optionId: params.action_id,
        ...(params.action_id === "deny_instruction" && typeof params.input === "string" ? { instruction: params.input } : {}) } };
    } else {
      const action = interaction?.actions.find((entry) => entry.id === params.action_id);
      if (interaction && !action) {
        throw new AapError("invalid_argument", `Unknown interaction action: ${params.action_id}`);
      }
      if (params.action_id === "decline") {
        result = { action: "decline" };
      } else if (action?.kind === "form") {
        result = {
          action: "accept",
          content: mapElicitationInputToContent(pending.requestedSchema, params.input),
        };
      } else {
        result = { action: "accept" };
      }
    }

    // First responder wins: throws `interaction_closed` if a concurrent caller already answered.
    this.engine.closeInteraction(params.session_id, params.interaction_id);
    pending.resolveRpc(result);
    return { resolved: true };
  }
  async getCommands(params: { session_id: ID }, ctx: CallOptions): Promise<{ commands: Command[] }> {
    const st = await this.ensureHydrated(params.session_id, ctx.signal);
    return { commands: this.engine.getCommands(st.sessionId) };
  }

  async getSlots(params: { session_id: ID; kinds?: SlotKind[] }, ctx: CallOptions): Promise<{ slots: SlotSummary[] }> {
    const st = await this.ensureHydrated(params.session_id, ctx.signal);
    return { slots: this.engine.getSlots(st.sessionId, params.kinds) };
  }

  async *watchSlots(
    params: { session_id: ID; kinds?: SlotKind[] },
    ctx: CallOptions,
  ): AsyncIterable<SlotsWatchEvent> {
    const st = await this.ensureHydrated(params.session_id, ctx.signal);
    this.startSlotWatcher(st);
    try {
      yield* this.engine.watchSlots(st.sessionId, params.kinds, ctx.signal);
    } finally {
      this.stopSlotWatcher(st);
    }
  }

  async getSlot(params: { session_id: ID; slot_id: ID; max_turns?: number }, ctx: CallOptions): Promise<SlotSnapshot> {
    const st = await this.ensureHydrated(params.session_id, ctx.signal);
    await this.ensureBrainSlotHydrated(st, params.slot_id);
    this.flushPendingDeltas(st.sessionId, params.slot_id);
    return this.engine.getSlotSnapshot(st.sessionId, params.slot_id, params.max_turns ?? 50);
  }

  async *watchSlot(
    params: { session_id: ID; slot_id: ID; max_turns?: number },
    ctx: CallOptions,
  ): AsyncIterable<SlotWatchEvent> {
    const st = await this.ensureHydrated(params.session_id, ctx.signal);
    await this.ensureBrainSlotHydrated(st, params.slot_id);
    this.flushPendingDeltas(st.sessionId, params.slot_id);
    this.startSlotWatcher(st);
    try {
      yield* this.engine.watchSlot(st.sessionId, params.slot_id, params.max_turns ?? 50, ctx.signal);
    } finally {
      this.stopSlotWatcher(st);
    }
  }

  protected handleWorkerNotification(_worker: AgyWorkerInstance, method: string, params: unknown): void {
    if (method === "native/summaries" && isRecord(params) && Array.isArray(params.sessions)) {
      const remove = (id: string) => {
        if (this.engine.hasSession(id) && !this.managedSessions.get(id)?.running) this.removeManagedSession(id);
      };
      if (Array.isArray(params.deletes)) for (const id of params.deletes) remove(id);
      for (const row of params.sessions as AgySessionListEntry[]) {
        const id = row.sessionId;
        if (!id || this.deletedIds.has(id)) continue;
        if (row.isChild) { this.childIds.add(id); remove(id); continue; }
        if (this.childIds.has(id)) continue;
        if (row.archived) { this.archivedIds.add(id); remove(id); continue; }
        this.archivedIds.delete(id);
        const rawTitle = typeof row.title === "string" ? row.title.trim() : "";
        // Drop empty 0-step placeholders streamed by JetboxSubscribeToSummaries so they never surface as "Untitled session".
        if (
          (row.stepCount ?? 0) === 0 &&
          !rawTitle &&
          !this.engine.hasSession(id) &&
          !hasSessionContentSync(this.geminiDir, [_worker.appDataDir, ...this.appDataDirs()], id)
        ) {
          this.listedIds.delete(id);
          continue;
        }
        const diskDir = findConversationFileAppDataDir(this.geminiDir, id, [_worker.appDataDir, ...this.appDataDirs()]);
        const title = this.listTitleFor(id, rawTitle || undefined, undefined);
        this.listedIds.add(id);
        const session = this.ensureManagedSession(id, {
          appDataDir: diskDir ?? _worker.appDataDir,
          cwd: row.cwd,
          ...(title ? { title } : {}),
          ...(row.updatedAt ? { updatedAt: row.updatedAt } : {}),
          ...(row.createdAt ? { createdAt: row.createdAt } : {}),
        });
        this.syncNativeMode(session, row.nativeMode);
      }
      return;
    }
    if (method.startsWith("native/") && isRecord(params) && typeof params.sessionId === "string") {
      const st = this.managedSessions.get(params.sessionId);
      if (!st) return;
      if (method === "native/window" && st.replaying && typeof params.start === "number" && typeof params.track === "string") {
        st.historyWindow = { start: params.start, track: params.track };
        return;
      }
      if (method === "native/checklist") {
        const entries = parseAgyUpdateStepsInput(params.args);
        if (entries) this.upsertTodosChecklist(st, entries, { silent: st.replaying });
        return;
      }
      if (method === "native/queue" && Array.isArray(params.queued)) {
        const local = this.engine.getQueued(st.sessionId).filter(q => !q.id.startsWith("native:"));
        this.engine.setQueued(st.sessionId, [...params.queued, ...local]);
        return;
      }
      if (method === "native/checkpoint") {
        this.flushPendingDeltas(st.sessionId);
        const id = typeof params.next === "string" && st.nativeBoundaries?.get(params.next);
        const turn = id && this.engine.getTurn(st.sessionId, id);
        if (turn) this.engine.upsertTurn(st.sessionId, { ...turn, checkpoint: { files_restorable: true } }, { preserveUpdatedAt: true });
        return;
      }
      if (method === "native/tool_diff" && typeof params.toolCallId === "string" && isRecord(params.tool)) {
        const turnId = st.nativeTools?.get(params.toolCallId);
        if (!turnId) return;
        const existing = this.engine.getItem(st.sessionId, turnId, params.toolCallId);
        if (existing?.type === "tool") {
          const merged = mergeAgyToolCallIntoItem(existing, params.tool as unknown as AgyToolCall, existing.seq);
          this.engine.upsertItem(st.sessionId, turnId, { ...merged, id: existing.id });
        }
        return;
      }
      if (st.activePrompts.size) return;
      if (method === "native/start") {
        st.running = true;
        this.persistSessionHeader(st, undefined, "running");
      } else if (method === "native/end") {
        this.finishTurn(st, typeof params.stopReason === "string" ? params.stopReason : "end_turn");
      } else if (method === "native/disconnected" && st.running) {
        this.cancelPendingInteractions(st.sessionId);
        st.running = false;
        st.hydrated = false;
        this.persistSessionHeader(st, undefined, "idle");
      }
      return;
    }
    if (method === "session/update" && isRecord(params)) {
      const sid = typeof params.sessionId === "string" ? params.sessionId : undefined;
      const update = params.update as AgySessionUpdatePayload | undefined;
      if (!sid || !update || typeof update.sessionUpdate !== "string") return;

      const parentId =
        (typeof params.parentSessionId === "string" ? params.parentSessionId : undefined) ??
        this.subagentParentMap.get(sid);
      if (parentId && parentId !== sid) {
        this.subagentParentMap.set(sid, parentId);
        const parentSt = this.managedSessions.get(parentId);
        if (parentSt) this.applyUpdateToTarget(parentSt, update, this.slotIdForChild(sid));
        return;
      }

      const st = this.managedSessions.get(sid);
      if (st) this.applyUpdateToTarget(st, update, undefined);
      return;
    }

    if (method === "elicitation/complete" && isRecord(params)) {
      const elicitationId = typeof params.elicitationId === "string" ? params.elicitationId : undefined;
      if (!elicitationId) return;
      const pending = this.pendingInteractions.get(elicitationId);
      if (!pending || pending.kind !== "elicitation") return;
      // `resolveRpc` handles deleting from `pendingInteractions`, closing on engine, and cleaning up abort listeners.
      pending.resolveRpc({ action: "accept" });
      return;
    }

    if (method === "auth/status_update" && isRecord(params)) {
      if (typeof params.state === "string") this.authenticated = params.state === "authenticated";
      if (typeof params.account_label === "string") this.accountLabel = params.account_label;
      this.syncAgentDescriptor();
    }
  }

  protected slotIdForChild(childSessionId: string): ID {
    return `subagent:${childSessionId}`;
  }

  protected async handleReverseRequest(
    _worker: AgyWorkerInstance,
    method: string,
    params: unknown,
    ctx: AgyReverseRequestContext,
  ): Promise<unknown> {
    if (method === "session/request_permission") {
      const req = params as AgyRequestPermissionParams;
      if (!isRecord(req) || typeof req.sessionId !== "string") {
        throw new JsonRpcRemoteError({ code: -32602, message: "session/request_permission requires sessionId" });
      }
      const parentId = this.subagentParentMap.get(req.sessionId);
      const targetSessionId = parentId ?? req.sessionId;
      const slotId = parentId ? this.slotIdForChild(req.sessionId) : undefined;
      const st = this.managedSessions.get(targetSessionId);
      if (!st) return { outcome: { outcome: "cancelled" } };

      // Turbo runs all commands without prompting — auto-approve immediately even mid-turn.
      if (this.permissionPreset === "turbo" && !(_worker.rpc instanceof NativeRuntime)) {
        const allow =
          req.options.find((opt) => opt.kind === "allow_always") ??
          req.options.find((opt) => opt.kind === "allow_once") ??
          req.options.find((opt) => opt.kind?.startsWith("allow")) ??
          req.options[0];
        if (allow) return { outcome: { outcome: "selected", optionId: allow.optionId } };
      }

      this.flushPendingDeltas(targetSessionId);
      const interactionId = `perm_${randomUUID()}`;
      const interaction = mapPermissionRequestToInteraction(interactionId, req, {
        ...(slotId ? { slotId } : {}),
        ...(slotId
          ? { turnId: st.subagentTurns.get(slotId)?.turnId }
          : st.activeTurn
            ? { turnId: st.activeTurn.turnId }
            : {}),
      });

      return new Promise<unknown>((resolve) => {
        const finish = (result: unknown) => {
          if (!this.pendingInteractions.delete(interactionId)) return;
          try {
            this.engine.closeInteraction(targetSessionId, interactionId);
          } catch {
            // Already closed by another responder (e.g. adapter shutdown).
          }
          ctx.signal.removeEventListener("abort", onAbort);
          resolve(result);
        };
        const onAbort = () => finish({ outcome: { outcome: "cancelled" } });
        ctx.signal.addEventListener("abort", onAbort, { once: true });
        this.pendingInteractions.set(interactionId, {
          sessionId: targetSessionId,
          kind: "permission",
          resolveRpc: finish,
        });
        try {
          this.engine.putInteraction(targetSessionId, interaction);
        } catch {
          this.pendingInteractions.delete(interactionId);
          ctx.signal.removeEventListener("abort", onAbort);
          resolve({ outcome: { outcome: "cancelled" } });
        }
      });
    }

    if (method === "elicitation/create") {
      const req = params as AgyElicitationParams;
      if (!isRecord(req) || typeof req.message !== "string") {
        throw new JsonRpcRemoteError({ code: -32602, message: "elicitation/create requires a message" });
      }
      const fallback =
        [...this.managedSessions.values()].find((s) => s.running)?.sessionId ??
        [...this.managedSessions.keys()][0];
      const rawSid = typeof req.sessionId === "string" ? req.sessionId : fallback;
      if (!rawSid) return { action: "cancel" };
      const parentId = this.subagentParentMap.get(rawSid);
      const targetSessionId = parentId ?? rawSid;
      const slotId = parentId ? this.slotIdForChild(rawSid) : undefined;
      const st = this.managedSessions.get(targetSessionId);
      if (!st) return { action: "cancel" };

      this.flushPendingDeltas(targetSessionId);
      const interactionId = req.elicitationId?.trim() || `elic_${randomUUID()}`;
      const interaction = mapElicitationToInteraction(interactionId, req, {
        ...(slotId ? { slotId } : {}),
        ...(slotId
          ? { turnId: st.subagentTurns.get(slotId)?.turnId }
          : st.activeTurn
            ? { turnId: st.activeTurn.turnId }
            : {}),
      });

      return new Promise<unknown>((resolve) => {
        const finish = (result: unknown) => {
          if (!this.pendingInteractions.delete(interactionId)) return;
          try {
            this.engine.closeInteraction(targetSessionId, interactionId);
          } catch {
            // Already closed by another responder.
          }
          ctx.signal.removeEventListener("abort", onAbort);
          resolve(result);
        };
        const onAbort = () => finish({ action: "cancel" });
        ctx.signal.addEventListener("abort", onAbort, { once: true });
        this.pendingInteractions.set(interactionId, {
          sessionId: targetSessionId,
          kind: "elicitation",
          ...(req.requestedSchema ? { requestedSchema: req.requestedSchema } : {}),
          resolveRpc: finish,
        });
        try {
          this.engine.putInteraction(targetSessionId, interaction);
        } catch {
          this.pendingInteractions.delete(interactionId);
          ctx.signal.removeEventListener("abort", onAbort);
          resolve({ action: "cancel" });
        }
      });
    }

    throw new JsonRpcRemoteError({ code: -32601, message: `Unsupported reverse request: ${method}` });
  }
}

export default AgyAgentAdapter;
