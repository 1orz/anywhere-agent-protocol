/**
 * First-party native AAP v0.1 Adapter for Pi (`@earendil-works/pi-coding-agent`).
 *
 * Architecture:
 * - Zero-process JSONL history indexing, cold hydration, rename, delete, inclusive turn fork,
 *   and non-destructive tree rewind (`store.ts`).
 * - Per-session lazy `pi --mode rpc` worker pool with idle eviction (`rpc-worker.ts`).
 * - Embedded zero-dependency Pi extension (`aa-extension.ts`) providing permission modes,
 *   Plan Mode (`aa_submit_plan` Markdown review), instant live mode switching, and third-party
 *   extension event-bus bridging (`pi-subagents`, `pi-goal`, etc.).
 * - Project Trust inspection & interactive approval (`trust.ts`).
 */

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  AAP_PROTOCOL_VERSION,
  AapError,
  AapSessionEngine,
  cap,
  type AapHandler,
  type AgentDescriptor,
  type AgentsWatchEvent,
  type AuthMethod,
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
  type Interaction,
  type InteractionAction,
  type QueuedMessage,
  type RunSessionActionResponse,
  type Selection,
  type SelectionOption,
  type SelectionValue,
  type SendResult,
  type Session,
  type SessionAction,
  type SessionCapabilities,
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
  type UsageSummary,
  type WatchEvent,
} from "@anywhere-labs/aap";
import {
  formatSlashCommandLine,
  normalizeCommandName,
  resolveWindowsSpawnCommand,
  sanitizeChildEnv,
} from "@anywhere-labs/aap/adapters";

import {
  AA_EXT_INTERNAL_CMD_PREFIX,
  AA_EXT_PERM_PREFIX,
  AA_EXT_PLAN_PREFIX,
  AA_EXT_STATUS_EVENT,
  AA_EXT_STATUS_MODE,
  ensureAaPiExtensionFile,
} from "./aa-extension.js";
import { PiRpcWorker, type PiRpcTransport } from "./rpc-worker.js";
import {
  appendPiRewindMarker,
  appendPiSessionName,
  collectPiSessionFiles,
  createEmptyPiSessionFile,
  deletePiSessionFile,
  extractPiContentText,
  extractPiToolDiffs,
  extractPiToolLocations,
  forkPiSessionFile,
  formatPiToolTitle,
  mapPiToolKind,
  parsePiSessionFile,
  tryCanonicalizePath,
} from "./store.js";
import { inspectProjectTrust, resolvePiAgentDir, saveProjectTrustDecision } from "./trust.js";
import {
  PI_PERMISSION_MODES,
  PI_THINKING_LEVELS,
  type PiAgentMessage,
  type PiContentBlock,
  type PiExtensionUiRequest,
  type PiModel,
  type PiPermissionMode,
  type PiRpcBashResult,
  type PiRpcCommandInfo,
  type PiRpcCompactionResult,
  type PiRpcEvent,
  type PiRpcSessionState,
  type PiRpcSessionStats,
  type PiThinkingLevel,
  type PiUsage,
} from "./types.js";

// ── Constants & Pi auth env coverage ───────────────────────────────────────────────────────────────

export const PI_ALL_PROVIDER_ENV_VARS: readonly string[] = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_OAUTH_TOKEN",
  "ANT_LING_API_KEY",
  "OPENAI_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "DEEPSEEK_API_KEY",
  "NVIDIA_API_KEY",
  "GEMINI_API_KEY",
  "GROQ_API_KEY",
  "CEREBRAS_API_KEY",
  "XAI_API_KEY",
  "FIREWORKS_API_KEY",
  "TOGETHER_API_KEY",
  "BASETEN_API_KEY",
  "OPENROUTER_API_KEY",
  "AI_GATEWAY_API_KEY",
  "ZAI_API_KEY",
  "ZAI_CODING_CN_API_KEY",
  "MISTRAL_API_KEY",
  "MINIMAX_API_KEY",
  "MOONSHOT_API_KEY",
  "OPENCODE_API_KEY",
  "KIMI_API_KEY",
  "META_API_KEY",
  "CLOUDFLARE_API_KEY",
  "QWEN_TOKEN_PLAN_TEAM_API_KEY",
  "QWEN_TOKEN_PLAN_TEAM_CN_API_KEY",
  "QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY",
  "QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY",
  "XIAOMI_API_KEY",
  "XIAOMI_TOKEN_PLAN_CN_API_KEY",
  "XIAOMI_TOKEN_PLAN_AMS_API_KEY",
  "XIAOMI_TOKEN_PLAN_SGP_API_KEY",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AWS_ACCESS_KEY_ID",
  "AWS_PROFILE",
];

const STREAM_FLUSH_INTERVAL_MS = 40;
const DEFAULT_WORKER_IDLE_TTL_MS = 5 * 60_000;
const PROJECT_TRUST_INTERACTION_ID = "pi_project_trust";
const SUPPORTED_IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

// ── Public Options ─────────────────────────────────────────────────────────────────────────────────

export interface PiWorkerSpawnRequest {
  command: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  onStderr?: (line: string) => void;
}

export type PiWorkerFactory = (req: PiWorkerSpawnRequest) => PiRpcTransport | Promise<PiRpcTransport>;

export interface PiAgentAdapterOptions {
  agentId?: string;
  agentTitle?: string;
  /** Path or name of the `pi` executable (default: `"pi"`). */
  piExecutable?: string;
  /** Extra CLI arguments forwarded to every `pi --mode rpc` worker. */
  piArgs?: readonly string[];
  /** Default workspace directory when a request omits `cwd`. */
  defaultCwd?: string;
  /** Explicit Pi agent config directory (defaults to `$PI_CODING_AGENT_DIR` or `~/.pi/agent`). */
  agentDir?: string;
  /** Explicit session directory override (defaults to `$PI_CODING_AGENT_SESSION_DIR` or `<agentDir>/sessions`). */
  sessionDir?: string;
  /** Environment overlay for spawned `pi` workers and auth/version checks. */
  env?: NodeJS.ProcessEnv;
  /** Previously cached selections/commands so `inspectContext` answers immediately before probing. */
  initialCatalog?: {
    selections?: readonly Selection[];
    commands?: readonly Command[];
  };
  /** Idle worker eviction TTL in ms (`0` disables idle eviction; default 5 min). */
  workerIdleTtlMs?: number;
  /** Disable loading the embedded AA permission/plan extension (default: `false`). */
  disableAaExtension?: boolean;
  /** Custom directory where the embedded AA extension file is materialized. */
  extensionCacheDir?: string;
  /** Injectable worker factory for deterministic unit tests. */
  workerFactory?: PiWorkerFactory;
  /** Optional stderr line callback. */
  onStderr?: (line: string) => void;
  /** Optional callback when adapter shuts down fatally. */
  onExit?: (reason: string) => void;
  /** Optional host hook to check whether an unnamed session should receive an auto-title. */
  shouldAutoTitle?: (sessionId: string) => boolean;
}

// ── Internal State Types ───────────────────────────────────────────────────────────────────────────

interface ActiveTurnState {
  turnId: ID;
  pendingUserEchoCount: number;
  /** Current streaming assistant block IDs keyed by Pi's `contentIndex`. */
  textItemsByIndex: Map<number, ID>;
  thinkingItemsByIndex: Map<number, ID>;
  toolItemsByCallId: Map<string, ID>;
  activeCompactionItemId?: ID;
  standaloneCompaction?: boolean;
  activeRetryItemId?: ID;
  aborted: boolean;
  error?: { code: string; message: string; retryable: boolean };
}

interface PendingUiInteraction {
  kind: "permission" | "plan_review" | "select" | "confirm" | "input" | "editor" | "project_trust";
  requestId?: string;
  toolCallId?: string;
  options?: string[];
  resolveWorker?: (response: { value?: string; confirmed?: boolean; cancelled?: true }) => void;
}

interface PiSessionRecord {
  id: ID;
  filePath: string;
  cwd: string;
  hydrated: boolean;
  hydrating: Promise<void> | null;
  lastMtimeMs: number;
  lastSize: number;
  running: boolean;
  compacting: boolean;
  modelKey?: string; // `<provider>/<id>`
  thinkingLevel: PiThinkingLevel;
  // Until the first live state, only explicitly chosen values override Pi's own defaults.
  restoreThinking?: boolean;
  restoreCompaction?: boolean;
  // Pi RPC totals include abandoned branches. Use the parsed active path after a rewind.
  branched?: boolean;
  mode: PiPermissionMode;
  autoCompaction: boolean;
  /** One-time session trust override (not persisted to trust.json). */
  sessionTrustOverride: boolean | null;
  hasExplicitName: boolean;
  commands: Command[];
  lastEntryIdByTurn: Map<string, string>;
  firstEntryIdByTurn: Map<string, string>;
  worker: PiRpcTransport | null;
  workerStarting: Promise<PiRpcTransport> | null;
  workerUnsubs: Array<() => void>;
  idleTimer: NodeJS.Timeout | null;
  activeTurn: ActiveTurnState | null;
  pendingInteractions: Map<ID, PendingUiInteraction>;
  activeBashToolItemId?: { turnId: ID; itemId: ID; output: string };
}

interface PendingDeltaEntry {
  sessionId: ID;
  turnId: ID;
  slotId?: ID;
  item: TimelineItem;
}

type NoticeTimelineItem = Extract<TimelineItem, { type: "notice" }>;

interface PiAuthInspection {
  status: "authenticated" | "unauthenticated" | "expired";
  accountLabel?: string;
  methods: AuthMethod[];
}

// ── Utility helpers ────────────────────────────────────────────────────────────────────────────────

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isValidPiModel(m: PiModel | undefined): m is PiModel {
  return Boolean(
    m &&
      typeof m.provider === "string" &&
      m.provider.trim() &&
      m.provider !== "unknown" &&
      typeof m.id === "string" &&
      m.id.trim() &&
      m.id !== "unknown",
  );
}

function modelKeyOf(provider: string, modelId: string): string {
  return `${provider}/${modelId}`;
}

function splitModelKey(key: string): { provider: string; modelId: string } | null {
  const idx = key.indexOf("/");
  if (idx <= 0 || idx === key.length - 1) return null;
  return { provider: key.slice(0, idx), modelId: key.slice(idx + 1) };
}

function isPiThinkingLevel(raw: unknown): raw is PiThinkingLevel {
  return typeof raw === "string" && (PI_THINKING_LEVELS as readonly string[]).includes(raw);
}

function isPiPermissionMode(raw: unknown): raw is PiPermissionMode {
  return typeof raw === "string" && (PI_PERMISSION_MODES as readonly string[]).includes(raw);
}

function formatContextTokens(n: number | undefined): string | undefined {
  if (!n || !Number.isFinite(n) || n <= 0) return undefined;
  if (n >= 1_000_000) return `${Number((n / 1_000_000).toFixed(1))}M ctx`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k ctx`;
  return `${Math.round(n)} ctx`;
}

function buildPermissionOptions(): SelectionOption[] {
  return [
    {
      value: "full-access",
      label: "Full Access",
      short_label: "Full Access",
      description: "Pi default: execute tools and shell commands directly",
      tone: "warning",
    },
    {
      value: "ask",
      label: "Ask before edits",
      short_label: "Ask",
      description: "Allow reads automatically; ask approval for edits, writes, and commands",
    },
    {
      value: "ask_all",
      label: "Ask every tool",
      short_label: "Ask All",
      description: "Require approval before every tool call including file reads",
    },
    {
      value: "plan",
      label: "Plan mode",
      short_label: "Plan",
      description: "Read-only exploration until you review and approve the Markdown plan",
      tone: "accent",
    },
    {
      value: "readonly",
      label: "Read-only",
      short_label: "Read-only",
      description: "Block all file writes, edits, and shell commands",
    },
  ];
}

function buildBuiltinPiCommands(): Command[] {
  return [
    {
      id: "compact",
      name: "compact",
      title: "Compact Context",
      description: "Summarize earlier conversation context to free up the context window",
      source: "builtin",
      execution: "action",
      args: { mode: "optional", placeholder: "Optional focus instructions" },
    },
    {
      id: "bash",
      name: "bash",
      title: "Run Shell Command",
      description: "Execute a shell command in the workspace and add its output to context",
      source: "builtin",
      execution: "action",
      args: { mode: "required", placeholder: "Shell command (e.g. git status)" },
    },
    {
      id: "stats",
      name: "stats",
      title: "Session Stats",
      description: "Show token usage, cost, and context window utilization",
      source: "builtin",
      execution: "action",
      args: { mode: "none" },
    },
    {
      id: "export",
      name: "export",
      title: "Export HTML",
      description: "Export this Pi session to a standalone HTML file",
      source: "builtin",
      execution: "action",
      args: { mode: "optional", placeholder: "Optional output path" },
    },
    {
      id: "reload",
      name: "reload",
      title: "Reload Session",
      description: "Reload session history from disk and refresh Pi extensions/skills",
      source: "builtin",
      execution: "action",
      args: { mode: "none" },
    },
  ];
}

function mapPiRpcCommands(rpcCommands: readonly PiRpcCommandInfo[]): Command[] {
  const builtins = buildBuiltinPiCommands();
  const seen = new Set(builtins.map((c) => c.name));
  const out: Command[] = [...builtins];

  for (const cmd of rpcCommands) {
    const clean = normalizeCommandName(cmd.name);
    if (!clean || clean.startsWith(AA_EXT_INTERNAL_CMD_PREFIX)) continue;
    if (seen.has(clean)) continue;
    seen.add(clean);

    const source =
      cmd.source === "skill"
        ? "skill"
        : cmd.source === "prompt"
          ? cmd.sourceInfo?.scope === "project"
            ? "project"
            : "user"
          : cmd.source === "extension"
            ? cmd.sourceInfo?.scope === "project"
              ? "project"
              : "extension"
            : "user";

    out.push({
      id: clean,
      name: clean,
      ...(cmd.description ? { description: cmd.description } : {}),
      source,
      execution: "turn",
      args: { mode: "optional" },
      ext: {
        "pi/source": cmd.source,
        ...(cmd.sourceInfo?.path ? { "pi/path": cmd.sourceInfo.path } : {}),
        ...(cmd.sourceInfo?.scope ? { "pi/scope": cmd.sourceInfo.scope } : {}),
      },
    });
  }
  return out;
}

function buildSessionActions(hasProtectedResources: boolean, trusted: boolean): SessionAction[] {
  const actions: SessionAction[] = [
    {
      id: "reload",
      kind: "button",
      label: "Reload session",
      description: "Refresh session history from Pi's JSONL file and reload extensions",
    },
    {
      id: "compact",
      kind: "text_input",
      label: "Compact context",
      description: "Summarize older turns with optional focus instructions",
      placeholder: "Optional instructions (leave blank for default)",
    },
    {
      id: "export_html",
      kind: "button",
      label: "Export HTML",
      description: "Export the conversation to a standalone HTML file",
    },
  ];
  if (hasProtectedResources) {
    actions.push({
      id: trusted ? "untrust_project" : "trust_project",
      kind: "button",
      label: trusted ? "Revoke project trust" : "Trust project resources",
      description: trusted
        ? "Stop loading project-local .pi/ extensions, MCP servers, and skills for this folder"
        : "Allow Pi to load project-local .pi/ settings, extensions, MCP servers, and skills",
      tone: trusted ? "warning" : "accent",
    });
  }
  return actions;
}

function readLocalPiModelsFromDisk(agentDir: string): PiModel[] {
  try {
    const raw = readFileSync(path.join(agentDir, "models.json"), "utf8").replace(/^\uFEFF/u, "");
    const parsed = JSON.parse(raw) as { providers?: Record<string, Record<string, unknown>> };
    if (!parsed || !isRec(parsed.providers)) return [];
    const models: PiModel[] = [];
    for (const [providerId, prov] of Object.entries(parsed.providers)) {
      if (!isRec(prov) || !Array.isArray(prov.models)) continue;
      for (const m of prov.models) {
        if (!isRec(m) || typeof m.id !== "string" || !m.id.trim()) continue;
        models.push({
          id: m.id.trim(),
          name: typeof m.name === "string" ? m.name : m.id.trim(),
          provider: providerId,
          api: typeof m.api === "string" ? m.api : typeof prov.api === "string" ? prov.api : undefined,
          baseUrl: typeof prov.baseUrl === "string" ? prov.baseUrl : undefined,
          reasoning: typeof m.reasoning === "boolean" ? m.reasoning : undefined,
          input: Array.isArray(m.input) ? m.input.filter((x): x is string => typeof x === "string") : undefined,
          contextWindow: typeof m.contextWindow === "number" ? m.contextWindow : undefined,
          maxTokens: typeof m.maxTokens === "number" ? m.maxTokens : undefined,
        });
      }
    }
    return models;
  } catch {
    return [];
  }
}

function readLocalPiSettingsDefaults(agentDir: string): {
  defaultProvider?: string;
  defaultModel?: string;
  defaultThinkingLevel?: PiThinkingLevel;
  autoCompaction?: boolean;
} {
  try {
    const raw = readFileSync(path.join(agentDir, "settings.json"), "utf8").replace(/^\uFEFF/u, "");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const compaction = isRec(parsed.compaction) ? parsed.compaction : undefined;
    return {
      ...(typeof parsed.defaultProvider === "string" ? { defaultProvider: parsed.defaultProvider } : {}),
      ...(typeof parsed.defaultModel === "string" ? { defaultModel: parsed.defaultModel } : {}),
      ...(isPiThinkingLevel(parsed.defaultThinkingLevel) ? { defaultThinkingLevel: parsed.defaultThinkingLevel } : {}),
      ...(typeof compaction?.enabled === "boolean" ? { autoCompaction: compaction.enabled } : {}),
    };
  } catch {
    return {};
  }
}

/**
 * Inspects Pi's local authentication state from `auth.json` (with OAuth expiry checks),
 * `models.json` custom provider keys, and Pi's full set of provider/subscription env vars.
 */
export function inspectPiLocalAuth(agentDir: string, env: NodeJS.ProcessEnv = process.env): PiAuthInspection {
  const methods: AuthMethod[] = [
    {
      id: "pi_cli_login",
      kind: "external_cli",
      label: "Sign in with Pi CLI",
      command_hint: "pi auth login <provider>",
    },
  ];

  const activeLabels: string[] = [];
  let sawExpiredOAuth = false;

  // 1. Check `~/.pi/agent/auth.json`
  try {
    const authPath = path.join(agentDir, "auth.json");
    if (existsSync(authPath)) {
      const parsed = JSON.parse(readFileSync(authPath, "utf8").replace(/^\uFEFF/u, "")) as unknown;
      if (isRec(parsed)) {
        const now = Date.now();
        for (const [provider, cred] of Object.entries(parsed)) {
          if (!provider.trim() || !isRec(cred)) continue;
          if (cred.type === "oauth") {
            const access = typeof cred.access === "string" ? cred.access.trim() : "";
            const refresh = typeof cred.refresh === "string" ? cred.refresh.trim() : "";
            const expires = typeof cred.expires === "number" ? cred.expires : undefined;
            if (expires !== undefined && expires < now && !refresh) {
              sawExpiredOAuth = true;
              continue;
            }
            if (access || refresh) activeLabels.push(provider);
          } else if (typeof cred.key === "string" && cred.key.trim()) {
            activeLabels.push(provider);
          } else if (Object.keys(cred).length > 0) {
            activeLabels.push(provider);
          }
        }
      }
    }
  } catch {
    // ignore malformed auth.json
  }

  // 2. Check `~/.pi/agent/models.json` custom providers with apiKey or auth headers
  try {
    const modelsPath = path.join(agentDir, "models.json");
    if (existsSync(modelsPath)) {
      const parsed = JSON.parse(readFileSync(modelsPath, "utf8").replace(/^\uFEFF/u, "")) as {
        providers?: Record<string, unknown>;
      };
      if (isRec(parsed?.providers)) {
        for (const [providerId, prov] of Object.entries(parsed.providers)) {
          if (!isRec(prov)) continue;
          const hasKey = typeof prov.apiKey === "string" && prov.apiKey.trim().length > 0;
          const headers = isRec(prov.headers) ? prov.headers : undefined;
          const hasHeaderAuth =
            headers !== undefined &&
            Object.keys(headers).some((k) => {
              const lower = k.toLowerCase();
              return (lower === "authorization" || lower === "x-api-key") && Boolean(headers[k]);
            });
          if ((hasKey || hasHeaderAuth) && !activeLabels.includes(providerId)) {
            activeLabels.push(providerId);
          }
        }
      }
    }
  } catch {
    // ignore
  }

  // 3. Check all Pi provider / subscription env vars
  for (const key of PI_ALL_PROVIDER_ENV_VARS) {
    const val = env[key]?.trim();
    if (val) {
      if (activeLabels.length === 0) activeLabels.push("API Key");
      break;
    }
  }

  if (activeLabels.length > 0) {
    const label =
      activeLabels.length <= 3
        ? activeLabels.join(", ")
        : `${activeLabels.slice(0, 3).join(", ")} +${activeLabels.length - 3}`;
    return { status: "authenticated", accountLabel: label, methods };
  }
  if (sawExpiredOAuth) {
    return { status: "expired", methods };
  }
  return { status: "unauthenticated", methods };
}

async function detectPiVersion(executable: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  return new Promise((resolve) => {
    const resolved = resolveWindowsSpawnCommand(executable, ["--version"], { env });
    execFile(
      resolved.command,
      resolved.args,
      {
        env,
        timeout: 4_000,
        windowsHide: true,
        ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      },
      (err, stdout, stderr) => {
        if (err) {
          resolve(undefined);
          return;
        }
        const combined = `${stdout}\n${stderr}`.trim();
        const match = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/u.exec(combined);
        resolve(match?.[1] ?? (combined.split(/\r?\n/u)[0]?.trim() || undefined));
      },
    );
  });
}

function classifyPiFailure(message: string): { code: string; message: string; retryable: boolean } {
  const lower = message.toLowerCase();
  if (lower.includes("401") || lower.includes("403") || lower.includes("api key") || lower.includes("unauthorized") || lower.includes("not authenticated")) {
    return { code: "auth_required", message, retryable: false };
  }
  if (lower.includes("429") || lower.includes("rate limit") || lower.includes("overloaded")) {
    return { code: "rate_limited", message, retryable: true };
  }
  if (lower.includes("context length") || lower.includes("context_length") || lower.includes("too many tokens") || lower.includes("overflow")) {
    return { code: "context_overflow", message, retryable: true };
  }
  return { code: "provider_error", message, retryable: true };
}

function formatPartsToPiPrompt(
  parts: readonly ContentPart[],
  command: CommandInvocation | undefined,
): { message: string; images: Array<{ type: "image"; data: string; mimeType: string }> } {
  const textChunks: string[] = [];
  const images: Array<{ type: "image"; data: string; mimeType: string }> = [];

  if (command) {
    textChunks.push(formatSlashCommandLine(command));
  }

  for (const part of parts) {
    switch (part.type) {
      case "text":
        if (part.text) textChunks.push(part.text);
        break;
      case "snippet": {
        const header = part.source_path ? `Snippet from ${part.source_path}:` : "Snippet:";
        const lang = part.language ?? "";
        textChunks.push(`${header}\n\`\`\`${lang}\n${part.text}\n\`\`\``);
        break;
      }
      case "file_ref": {
        const loc =
          part.start_line !== undefined
            ? `:${part.start_line}${part.end_line !== undefined ? `-${part.end_line}` : ""}`
            : "";
        textChunks.push(`@${part.path}${loc}`);
        break;
      }
      case "attachment": {
        const mime = part.media_type?.toLowerCase() ?? "";
        if (SUPPORTED_IMAGE_MIME_TYPES.has(mime)) {
          try {
            const buf = readFileSync(path.resolve(part.path));
            images.push({ type: "image", data: buf.toString("base64"), mimeType: mime });
          } catch {
            textChunks.push(`Attached file: ${part.path}`);
          }
        } else {
          textChunks.push(`Attached file: ${part.path}`);
        }
        break;
      }
    }
  }

  return { message: textChunks.join("\n\n"), images };
}

// ── Main Adapter ───────────────────────────────────────────────────────────────────────────────────

export class PiAgentAdapter implements AapHandler {
  readonly engine = new AapSessionEngine();
  private readonly agentId: string;
  private readonly agentTitle: string;
  private readonly piExecutable: string;
  private readonly piArgs: readonly string[];
  private readonly defaultCwd: string;
  private readonly agentDir: string;
  private readonly sessionDir: string | undefined;
  private readonly env: NodeJS.ProcessEnv;
  private readonly workerIdleTtlMs: number;
  private readonly disableAaExtension: boolean;
  private readonly extensionCacheDir: string | undefined;
  private readonly workerFactory: PiWorkerFactory;
  private readonly onStderr: ((line: string) => void) | undefined;
  private readonly onExit: ((reason: string) => void) | undefined;
  private readonly shouldAutoTitle: ((sessionId: string) => boolean) | undefined;

  private piVersion: string | undefined;
  private authInfo: PiAuthInspection;
  private availableModels: PiModel[] = [];
  private modelByKey = new Map<string, PiModel>();
  private defaultModelKey: string | undefined;
  private defaultThinkingLevel: PiThinkingLevel = "medium";
  private readonly levelsByModel = new Map<string, PiThinkingLevel[]>();
  private defaultAutoCompaction = true;
  private catalogCommands: Command[] = buildBuiltinPiCommands();
  private catalogProbed = false;
  private catalogProbeInflight: Promise<void> | null = null;
  private fallbackOptions?: SelectionOption[];
  private disposed = false;

  private readonly sessions = new Map<ID, PiSessionRecord>();
  private readonly pendingDeltas = new Map<string, PendingDeltaEntry>();
  private flushTimer: NodeJS.Timeout | null = null;
  private readonly recentCreateRequests = new Map<string, CreateSessionResponse>();

  private constructor(options: PiAgentAdapterOptions = {}) {
    this.agentId = options.agentId ?? "pi";
    this.agentTitle = options.agentTitle ?? "Pi";
    this.piExecutable = options.piExecutable ?? "pi";
    this.piArgs = options.piArgs ?? [];
    this.defaultCwd = tryCanonicalizePath(options.defaultCwd ?? process.cwd());
    this.env = sanitizeChildEnv(process.env, options.env);
    this.agentDir = options.agentDir
      ? path.resolve(options.agentDir)
      : resolvePiAgentDir(this.env);
    this.sessionDir = options.sessionDir ? path.resolve(options.sessionDir) : undefined;
    this.workerIdleTtlMs = options.workerIdleTtlMs ?? DEFAULT_WORKER_IDLE_TTL_MS;
    this.disableAaExtension = options.disableAaExtension ?? false;
    this.extensionCacheDir = options.extensionCacheDir;
    this.workerFactory = options.workerFactory ?? ((req) => PiRpcWorker.spawn(req));
    this.onStderr = options.onStderr;
    this.onExit = options.onExit;
    this.shouldAutoTitle = options.shouldAutoTitle;

    this.authInfo = inspectPiLocalAuth(this.agentDir, this.env);

    // Seed fast defaults from local Pi config files (`settings.json` + `models.json`)
    const localDefaults = readLocalPiSettingsDefaults(this.agentDir);
    if (localDefaults.defaultProvider && localDefaults.defaultModel) {
      this.defaultModelKey = modelKeyOf(localDefaults.defaultProvider, localDefaults.defaultModel);
    }
    if (localDefaults.defaultThinkingLevel) {
      this.defaultThinkingLevel = localDefaults.defaultThinkingLevel;
    }
    if (localDefaults.autoCompaction !== undefined) {
      this.defaultAutoCompaction = localDefaults.autoCompaction;
    }
    const localModels = readLocalPiModelsFromDisk(this.agentDir);
    if (localModels.length > 0) {
      this.setAvailableModels(localModels);
    }

    if (!localModels.length && options.initialCatalog?.selections?.length) {
      const initial = options.initialCatalog.selections;
      const model = initial.find(s => s.id === "model");
      const thinking = initial.find(s => s.id === "thinking");
      const compact = initial.find(s => s.id === "auto_compaction")?.value;
      this.fallbackOptions = structuredClone(model?.options);
      if (typeof model?.value === "string") {
        this.defaultModelKey ??= model.value;
        this.rememberLevels(model.value, thinking?.options?.map(o => o.value));
      }
      if (!localDefaults.defaultThinkingLevel && isPiThinkingLevel(thinking?.value)) this.defaultThinkingLevel = thinking.value;
      if (localDefaults.autoCompaction === undefined && typeof compact === "boolean") this.defaultAutoCompaction = compact;
      // Legacy hosts only supply the AAP picker. Recover model capabilities from its badges.
      const badgesKnown = this.fallbackOptions?.some(o => o.badges?.includes("reasoning"));
      this.setAvailableModels((this.fallbackOptions ?? []).flatMap(o => {
        const key = splitModelKey(o.value);
        return key ? [{
          id: key.modelId, provider: key.provider, name: o.label,
          reasoning: badgesKnown ? Boolean(o.badges?.includes("reasoning")) : undefined,
          input: o.badges?.includes("vision") ? ["text", "image"] : ["text"],
        }] : [];
      }));
    }
    if (options.initialCatalog?.commands?.length) {
      this.catalogCommands = structuredClone([...options.initialCatalog.commands]);
    }
  }

  static async connect(options: PiAgentAdapterOptions = {}): Promise<PiAgentAdapter> {
    const adapter = new PiAgentAdapter(options);
    // Probe Pi CLI version (only when using real worker factory) and index on-disk JSONL sessions.
    if (!options.workerFactory) {
      adapter.piVersion = await detectPiVersion(adapter.piExecutable, adapter.env);
    }
    adapter.syncAgentDescriptor();
    adapter.scanDiskSessions();
    return adapter;
  }

  // ── Catalog & Descriptor ────────────────────────────────────────────────────────────────────────

  private setAvailableModels(models: readonly PiModel[]): void {
    this.availableModels = [...models];
    this.modelByKey.clear();
    for (const m of models) {
      this.modelByKey.set(modelKeyOf(m.provider, m.id), m);
    }
  }

  private resolveModel(modelKey: string | undefined): PiModel | undefined {
    if (!modelKey) return undefined;
    return this.modelByKey.get(modelKey);
  }

  private rememberLevels(model: string | undefined, levels?: string[]): void {
    const order: readonly PiThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
    const valid = levels
      ?.filter(isPiThinkingLevel)
      .sort((a, b) => order.indexOf(a) - order.indexOf(b));
    if (model && valid?.length) this.levelsByModel.set(model, valid);
  }

  private levelsFor(model?: string): PiThinkingLevel[] {
    if (this.resolveModel(model)?.reasoning === false) return ["off"];
    return (model && this.levelsByModel.get(model)) || ["off", "minimal", "low", "medium", "high"];
  }

  private knownContextWindow(provider: string, modelId: string): number | undefined {
    return this.modelByKey.get(modelKeyOf(provider, modelId))?.contextWindow;
  }

  private syncAgentDescriptor(): void {
    this.authInfo = inspectPiLocalAuth(this.agentDir, this.env);
    const ready = this.authInfo.status === "authenticated" || this.availableModels.length > 0;
    const desc: AgentDescriptor = {
      id: this.agentId,
      title: this.agentTitle,
      ...(this.piVersion ? { version: this.piVersion } : {}),
      protocol_version: AAP_PROTOCOL_VERSION,
      status: ready ? "ready" : "unauthenticated",
      auth: {
        status: this.authInfo.status,
        ...(this.authInfo.accountLabel ? { account_label: this.authInfo.accountLabel } : {}),
        methods: this.authInfo.methods,
      },
      capabilities: {
        create_session: cap(true, true),
        get_sessions: cap(true, true),
        watch_sessions: cap(true, true),
        inspect_context: cap(true, true),
      },
      ext: {
        "pi/agent_dir": this.agentDir,
        "pi/native_rpc": true,
      },
    };
    this.engine.upsertAgent(desc);
  }

  private buildSessionCapabilities(st: {
    running: boolean;
    hasTurns: boolean;
    modelKey?: string;
  }): SessionCapabilities {
    const model = this.resolveModel(st.modelKey);
    const supportsVision =
      model?.input === undefined ? true : model.input.includes("image");
    return {
      send: cap(true, !st.running, st.running ? "turn_running" : undefined),
      steer: cap(true, st.running, st.running ? undefined : "no_active_turn"),
      queue: cap(true, true),
      interrupt: cap(true, st.running, st.running ? undefined : "no_active_turn"),
      rename: cap(true, true),
      delete: cap(true, !st.running, st.running ? "turn_running" : undefined),
      fork: cap(true, !st.running && st.hasTurns, st.running ? "turn_running" : st.hasTurns ? undefined : "empty_session"),
      rewind: cap(true, !st.running && st.hasTurns, st.running ? "turn_running" : st.hasTurns ? undefined : "empty_session"),
      set_selections: cap(true, true),
      run_command: cap(true, !st.running, st.running ? "turn_running" : undefined),
      input_image: cap(true, supportsVision, supportsVision ? undefined : "model_no_vision"),
      input_audio: cap(false, false, "not_supported"),
      input_file: cap(true, true),
      compact: cap(true, !st.running && st.hasTurns, st.running ? "turn_running" : st.hasTurns ? undefined : "empty_session"),
      compact_instructions: cap(true, !st.running && st.hasTurns, st.running ? "turn_running" : st.hasTurns ? undefined : "empty_session"),
    };
  }

  private buildSelections(params: {
    modelKey?: string;
    thinkingLevel: PiThinkingLevel;
    mode: PiPermissionMode;
    autoCompaction: boolean;
  }): Selection[] {
    const selections: Selection[] = [];

    // 1. Model selection (grouped by provider)
    const modelOptions: SelectionOption[] = structuredClone(this.fallbackOptions) ?? this.availableModels.map((m) => {
      const ctxLabel = formatContextTokens(m.contextWindow);
      const badges: string[] = [];
      if (m.reasoning) badges.push("reasoning");
      if (m.input?.includes("image")) badges.push("vision");
      return {
        value: modelKeyOf(m.provider, m.id),
        label: m.name && m.name !== m.id ? m.name : m.id,
        description: ctxLabel ? `${m.provider} · ${m.id} · ${ctxLabel}` : `${m.provider} · ${m.id}`,
        group: m.provider,
        ...(badges.length > 0 ? { badges } : {}),
      };
    });

    const activeModelKey = params.modelKey ?? this.defaultModelKey ?? modelOptions[0]?.value;
    if (activeModelKey && !modelOptions.some((o) => o.value === activeModelKey)) {
      const parsed = splitModelKey(activeModelKey);
      modelOptions.unshift({
        value: activeModelKey,
        label: parsed?.modelId ?? activeModelKey,
        ...(parsed ? { group: parsed.provider } : {}),
      });
    }

    if (modelOptions.length > 0 || activeModelKey) {
      selections.push({
        id: "model",
        kind: "single",
        role: "model",
        label: "Model",
        placement: "primary",
        ...(activeModelKey ? { value: activeModelKey } : {}),
        options: modelOptions,
      });
    }

    // 2. Thinking / reasoning effort selection
    const levels = this.levelsFor(activeModelKey);
    const thinkingDisabled = levels.length <= 1 && levels[0] === "off";
    const effectiveThinking = levels.includes(params.thinkingLevel)
      ? params.thinkingLevel
      : thinkingDisabled
        ? "off"
        : undefined;

    selections.push({
      id: "thinking",
      kind: "single",
      role: "effort",
      label: "Thinking",
      placement: "primary",
      disabled: thinkingDisabled,
      ...(thinkingDisabled ? { disabled_reason: "model_no_reasoning" } : {}),
      ...(effectiveThinking !== undefined ? { value: effectiveThinking } : {}),
      options: levels.map((lvl) => ({
        value: lvl,
        label: lvl === "xhigh" ? "XHigh" : lvl.charAt(0).toUpperCase() + lvl.slice(1),
      })),
    });

    // 3. Permission / Plan Mode selection
    const permOpts = buildPermissionOptions();
    const matchedPerm = permOpts.find((o) => o.value === params.mode);
    selections.push({
      id: "mode",
      kind: "single",
      role: "permission",
      label: "Mode",
      placement: "primary",
      ...(matchedPerm?.tone ? { tone: matchedPerm.tone } : {}),
      value: params.mode,
      options: permOpts,
    });

    // 4. Auto-compaction toggle (overflow)
    selections.push({
      id: "auto_compaction",
      kind: "toggle",
      role: "custom",
      label: "Auto-compaction",
      placement: "overflow",
      value: params.autoCompaction,
    });

    return selections;
  }

  private async ensureCatalogProbed(cwd: string, signal?: AbortSignal): Promise<void> {
    if (this.catalogProbed) return;
    if (this.catalogProbeInflight) {
      await this.catalogProbeInflight;
      return;
    }
    this.catalogProbeInflight = (async () => {
      const worker = await this.spawnWorker({
        cwd,
        noSession: true,
        mode: "full-access",
        trustApproved: false,
      });
      try {
        const [stateRes, modelsRes, levelsRes, cmdsRes] = await Promise.all([
          worker.command<PiRpcSessionState>("get_state", {}, { signal }).catch(() => undefined),
          worker.command<{ models?: PiModel[] }>("get_available_models", {}, { signal }).catch(() => undefined),
          worker.command<{ levels?: string[] }>("get_available_thinking_levels", {}, { signal }).catch(() => undefined),
          worker.command<{ commands?: PiRpcCommandInfo[] }>("get_commands", {}, { signal }).catch(() => undefined),
        ]);
        if (modelsRes?.models?.length) {
          this.setAvailableModels(modelsRes.models.filter(isValidPiModel));
        }
        if (isValidPiModel(stateRes?.model)) {
          this.defaultModelKey = modelKeyOf(stateRes.model.provider, stateRes.model.id);
          if (!this.modelByKey.has(this.defaultModelKey)) {
            this.setAvailableModels([...this.availableModels, stateRes.model]);
          }
        }
        if (isPiThinkingLevel(stateRes?.thinkingLevel)) {
          this.defaultThinkingLevel = stateRes.thinkingLevel;
        }
        if (typeof stateRes?.autoCompactionEnabled === "boolean") {
          this.defaultAutoCompaction = stateRes.autoCompactionEnabled;
        }
        this.rememberLevels(this.defaultModelKey, levelsRes?.levels);
        if (cmdsRes?.commands) {
          this.catalogCommands = mapPiRpcCommands(cmdsRes.commands);
        }
        this.catalogProbed = true;
        this.syncAgentDescriptor();
      } finally {
        await worker.close().catch(() => undefined);
      }
    })().finally(() => {
      this.catalogProbeInflight = null;
    });
    await this.catalogProbeInflight;
  }

  // ── Disk Session Indexing & Zero-Process Hydration ─────────────────────────────────────────────

  private scanDiskSessions(): void {
    const files = collectPiSessionFiles(this.agentDir, this.env, this.sessionDir);
    const seenIds = new Set<string>();

    for (const filePath of files) {
      let stStat;
      try {
        stStat = statSync(filePath);
      } catch {
        continue;
      }

      // Fast skip if already indexed with identical mtime & size
      let existingMatch: PiSessionRecord | undefined;
      for (const rec of this.sessions.values()) {
        if (rec.filePath === filePath) {
          existingMatch = rec;
          break;
        }
      }
      if (
        existingMatch &&
        existingMatch.lastMtimeMs === stStat.mtimeMs &&
        existingMatch.lastSize === stStat.size
      ) {
        seenIds.add(existingMatch.id);
        continue;
      }

      const parsed = parsePiSessionFile(filePath, {
        knownContextWindow: (p, m) => this.knownContextWindow(p, m),
      });
      if (!parsed) continue;
      seenIds.add(parsed.meta.sessionId);

      const existing = this.sessions.get(parsed.meta.sessionId);
      if (existing) {
        existing.filePath = filePath;
        if (!existing.running) {
          existing.branched = parsed.activePath.length !== parsed.entries.length;
          existing.lastMtimeMs = parsed.meta.mtimeMs;
          existing.lastSize = parsed.meta.size;
          existing.hasExplicitName = parsed.meta.hasExplicitName;
          if (parsed.meta.modelProvider && parsed.meta.modelId) {
            existing.modelKey = modelKeyOf(parsed.meta.modelProvider, parsed.meta.modelId);
          }
          if (isPiThinkingLevel(parsed.meta.thinkingLevel)) {
            existing.restoreThinking = true;
            existing.thinkingLevel = parsed.meta.thinkingLevel;
          }
          // Mark stale if already hydrated and file changed externally (e.g. Pi CLI appended entries)
          if (existing.hydrated) {
            existing.hydrated = false;
          }
          this.engine.updateSession(existing.id, (cur) => ({
            ...cur,
            title: parsed.meta.title,
            updated_at: parsed.meta.updatedAt,
            usage: parsed.usage,
            capabilities: this.buildSessionCapabilities({
              running: existing.running,
              hasTurns: parsed.meta.turnCount > 0,
              modelKey: existing.modelKey,
            }),
            selections: this.buildSelections({
              modelKey: existing.modelKey,
              thinkingLevel: existing.thinkingLevel,
              mode: existing.mode,
              autoCompaction: existing.autoCompaction,
            }),
          }));
        }
        continue;
      }

      const modelKey =
        parsed.meta.modelProvider && parsed.meta.modelId
          ? modelKeyOf(parsed.meta.modelProvider, parsed.meta.modelId)
          : this.defaultModelKey;
      const thinkingLevel = isPiThinkingLevel(parsed.meta.thinkingLevel)
        ? parsed.meta.thinkingLevel
        : this.defaultThinkingLevel;
      const trust = inspectProjectTrust(parsed.meta.cwd, this.agentDir);

      const rec: PiSessionRecord = {
        id: parsed.meta.sessionId,
        filePath,
        cwd: parsed.meta.cwd,
        hydrated: false,
        hydrating: null,
        branched: parsed.activePath.length !== parsed.entries.length,
        lastMtimeMs: parsed.meta.mtimeMs,
        lastSize: parsed.meta.size,
        running: false,
        compacting: false,
        modelKey,
        thinkingLevel,
        restoreThinking: Boolean(parsed.meta.thinkingLevel),
        mode: "full-access",
        autoCompaction: this.defaultAutoCompaction,
        sessionTrustOverride: null,
        hasExplicitName: parsed.meta.hasExplicitName,
        commands: [...this.catalogCommands],
        lastEntryIdByTurn: parsed.lastEntryIdByTurn,
        firstEntryIdByTurn: parsed.firstEntryIdByTurn,
        worker: null,
        workerStarting: null,
        workerUnsubs: [],
        idleTimer: null,
        activeTurn: null,
        pendingInteractions: new Map(),
      };
      this.sessions.set(rec.id, rec);

      const sessionObj: Session = {
        id: rec.id,
        agent: {
          id: this.agentId,
          title: this.agentTitle,
          ...(this.piVersion ? { version: this.piVersion } : {}),
        },
        native_session_id: rec.id,
        title: parsed.meta.title,
        cwd: rec.cwd,
        status: "idle",
        turn_count: parsed.meta.turnCount,
        created_at: parsed.meta.createdAt,
        updated_at: parsed.meta.updatedAt,
        capabilities: this.buildSessionCapabilities({
          running: false,
          hasTurns: parsed.meta.turnCount > 0,
          modelKey: rec.modelKey,
        }),
        selections: this.buildSelections({
          modelKey: rec.modelKey,
          thinkingLevel: rec.thinkingLevel,
          mode: rec.mode,
          autoCompaction: rec.autoCompaction,
        }),
        commands: rec.commands,
        actions: buildSessionActions(trust.hasProtectedResources, trust.effectiveTrusted),
        ...(parsed.usage ? { usage: parsed.usage } : {}),
        ext: {
          "pi/session_file": filePath,
          "pi/project_trusted": trust.effectiveTrusted,
        },
      };

      this.engine.registerSession(sessionObj, {
        epoch: `ep_${rec.id}_1`,
        load: { state: "loading" },
      });
    }
  }

  private requireSession(sessionId: ID): PiSessionRecord {
    const rec = this.sessions.get(sessionId);
    if (!rec) {
      // One last disk scan in case a session was just created externally by Pi CLI
      this.scanDiskSessions();
      const found = this.sessions.get(sessionId);
      if (!found) throw new AapError("not_found", `Pi session not found: ${sessionId}`);
      return found;
    }
    return rec;
  }

  private async ensureHydrated(sessionId: ID): Promise<PiSessionRecord> {
    const rec = this.requireSession(sessionId);

    // Detect external modifications on disk while idle (only when no live worker owns the file)
    if (rec.hydrated && !rec.running && !rec.worker && existsSync(rec.filePath)) {
      try {
        const stStat = statSync(rec.filePath);
        if (stStat.mtimeMs !== rec.lastMtimeMs || stStat.size !== rec.lastSize) {
          rec.hydrated = false;
        }
      } catch {
        // keep current state
      }
    }

    if (rec.hydrated) return rec;
    if (rec.hydrating) {
      await rec.hydrating;
      return rec;
    }

    rec.hydrating = (async () => {
      this.engine.setLoadState(rec.id, { state: "loading" });
      const parsed = parsePiSessionFile(rec.filePath, {
        knownContextWindow: (p, m) => this.knownContextWindow(p, m),
      });
      if (!parsed) {
        this.engine.setLoadState(rec.id, {
          state: "failed",
          error: { code: "not_found", message: `Pi session file unreadable: ${rec.filePath}`, retryable: true },
        });
        return;
      }

      rec.branched = parsed.activePath.length !== parsed.entries.length;
      rec.lastMtimeMs = parsed.meta.mtimeMs;
      rec.lastSize = parsed.meta.size;
      rec.hasExplicitName = parsed.meta.hasExplicitName;
      rec.lastEntryIdByTurn = parsed.lastEntryIdByTurn;
      rec.firstEntryIdByTurn = parsed.firstEntryIdByTurn;
      if (parsed.meta.modelProvider && parsed.meta.modelId) {
        rec.modelKey = modelKeyOf(parsed.meta.modelProvider, parsed.meta.modelId);
      }
      if (isPiThinkingLevel(parsed.meta.thinkingLevel)) {
        rec.restoreThinking = true;
        rec.thinkingLevel = parsed.meta.thinkingLevel;
      }

      this.engine.resetTimelineEpoch(rec.id, parsed.turns);
      this.syncSessionHeader(rec, {
        title: parsed.meta.title,
        updatedAt: parsed.meta.updatedAt,
        usage: parsed.usage,
      });
      this.syncProjectTrustInteraction(rec);
      rec.hydrated = true;
      this.engine.setLoadState(rec.id, { state: "ready" });
    })().finally(() => {
      rec.hydrating = null;
    });

    await rec.hydrating;
    return rec;
  }

  private syncSessionHeader(
    rec: PiSessionRecord,
    overrides?: { title?: string; updatedAt?: string; usage?: UsageSummary },
  ): void {
    const hasTurns = this.engine.getTurns(rec.id).length > 0;
    const trust = inspectProjectTrust(rec.cwd, this.agentDir);
    const effectiveTrusted = rec.sessionTrustOverride ?? trust.effectiveTrusted;

    this.engine.updateSession(rec.id, (cur) => ({
      ...cur,
      ...(overrides?.title ? { title: overrides.title } : {}),
      ...(overrides?.updatedAt ? { updated_at: overrides.updatedAt } : {}),
      ...(overrides && "usage" in overrides ? { usage: overrides.usage } : {}),
      status: rec.running ? "running" : "idle",
      capabilities: this.buildSessionCapabilities({
        running: rec.running,
        hasTurns,
        modelKey: rec.modelKey,
      }),
      selections: this.buildSelections({
        modelKey: rec.modelKey,
        thinkingLevel: rec.thinkingLevel,
        mode: rec.mode,
        autoCompaction: rec.autoCompaction,
      }),
      commands: rec.commands,
      actions: buildSessionActions(trust.hasProtectedResources, effectiveTrusted),
      ext: {
        ...(cur.ext ?? {}),
        "pi/session_file": rec.filePath,
        "pi/project_trusted": effectiveTrusted,
        "pi/mode": rec.mode,
      },
    }));
  }

  private syncProjectTrustInteraction(rec: PiSessionRecord): void {
    const trust = inspectProjectTrust(rec.cwd, this.agentDir);
    const alreadyPending = rec.pendingInteractions.has(PROJECT_TRUST_INTERACTION_ID);

    if (trust.needsDecision && rec.sessionTrustOverride === null) {
      if (!alreadyPending) {
        const resourceList = trust.protectedResources.slice(0, 6).join(", ");
        const interaction: Interaction = {
          id: PROJECT_TRUST_INTERACTION_ID,
          role: "permission",
          blocking: false,
          title: `Trust project resources in ${path.basename(rec.cwd) || rec.cwd}?`,
          summary: `Pi detected project-local resources (${resourceList}). Until trusted, Pi skips loading project settings, extensions, MCP servers, and skills in headless mode.`,
          actions: [
            { id: "trust_always", kind: "button", label: "Trust & save", tone: "accent" },
            { id: "trust_once", kind: "button", label: "Allow once", tone: "default" },
            { id: "deny_always", kind: "button", label: "Skip & remember", tone: "danger" },
          ],
          created_at: new Date().toISOString(),
          ext: {
            "pi/project_trust": true,
            "pi/protected_resources": trust.protectedResources,
          },
        };
        rec.pendingInteractions.set(PROJECT_TRUST_INTERACTION_ID, { kind: "project_trust" });
        this.engine.putInteraction(rec.id, interaction);
      }
    } else if (alreadyPending) {
      rec.pendingInteractions.delete(PROJECT_TRUST_INTERACTION_ID);
      try {
        this.engine.closeInteraction(rec.id, PROJECT_TRUST_INTERACTION_ID);
      } catch {
        // already closed
      }
    }
  }

  // ── Worker Pool Management ──────────────────────────────────────────────────────────────────────

  private async spawnWorker(options: {
    cwd: string;
    sessionFile?: string;
    noSession?: boolean;
    mode: PiPermissionMode;
    trustApproved: boolean;
  }): Promise<PiRpcTransport> {
    const args: string[] = [...this.piArgs];
    if (options.noSession) {
      args.push("--no-session");
    } else if (options.sessionFile) {
      args.push("--session", options.sessionFile);
    }
    if (this.sessionDir) {
      args.push("--session-dir", this.sessionDir);
    }
    args.push("--agent-dir", this.agentDir);

    if (options.trustApproved) {
      args.push("--approve");
    }
    if (!this.disableAaExtension) {
      const extPath = ensureAaPiExtensionFile(this.extensionCacheDir);
      args.push("-e", extPath);
    }

    const env: NodeJS.ProcessEnv = {
      ...this.env,
      PI_CODING_AGENT_DIR: this.agentDir,
      AA_PI_MODE: options.mode,
    };
    if (this.sessionDir) env.PI_CODING_AGENT_SESSION_DIR = this.sessionDir;

    return await this.workerFactory({
      command: this.piExecutable,
      args,
      cwd: options.cwd,
      env,
      onStderr: this.onStderr,
    });
  }

  private scheduleWorkerIdleEviction(rec: PiSessionRecord): void {
    if (rec.idleTimer) {
      clearTimeout(rec.idleTimer);
      rec.idleTimer = null;
    }
    if (this.workerIdleTtlMs <= 0 || !rec.worker || rec.running || rec.compacting) return;
    const hasBlocking = [...rec.pendingInteractions.values()].some((p) => p.kind !== "project_trust");
    if (hasBlocking) return;

    rec.idleTimer = setTimeout(() => {
      rec.idleTimer = null;
      if (!rec.running && !rec.compacting && rec.worker) {
        void this.closeSessionWorker(rec);
      }
    }, this.workerIdleTtlMs);
    rec.idleTimer.unref?.();
  }

  private async closeSessionWorker(rec: PiSessionRecord): Promise<void> {
    if (rec.idleTimer) {
      clearTimeout(rec.idleTimer);
      rec.idleTimer = null;
    }
    for (const unsub of rec.workerUnsubs) unsub();
    rec.workerUnsubs = [];
    const w = rec.worker;
    rec.worker = null;
    if (w) {
      await w.close().catch(() => undefined);
    }
    // Refresh disk mtime/size snapshot after worker flushes JSONL
    try {
      if (existsSync(rec.filePath)) {
        const st = statSync(rec.filePath);
        rec.lastMtimeMs = st.mtimeMs;
        rec.lastSize = st.size;
      }
    } catch {
      // ignore
    }
  }

  private async selectWorkerModel(worker: PiRpcTransport, key: string, signal?: AbortSignal): Promise<string> {
    const parsed = splitModelKey(key);
    if (!parsed) throw new AapError("invalid_argument", `Invalid Pi model key (expected provider/id): ${key}`);
    const model = await worker.command<PiModel>("set_model", parsed, { signal });
    if (!isValidPiModel(model)) return key;
    const actual = modelKeyOf(model.provider, model.id);
    this.modelByKey.set(actual, model);
    this.availableModels = [...this.modelByKey.values()];
    return actual;
  }

  private async readLevels(worker: PiRpcTransport, model?: string, signal?: AbortSignal): Promise<PiThinkingLevel[]> {
    const response = await worker.command<{ levels?: string[] }>("get_available_thinking_levels", {}, { signal })
      .catch(() => undefined);
    this.rememberLevels(model, response?.levels);
    return this.levelsFor(model);
  }

  private async restoreWorkerSelections(rec: PiSessionRecord, worker: PiRpcTransport, state: PiRpcSessionState, signal?: AbortSignal) {
    const current = isValidPiModel(state.model) ? modelKeyOf(state.model.provider, state.model.id) : undefined;
    const desired = rec.restoreThinking || !isPiThinkingLevel(state.thinkingLevel) ? rec.thinkingLevel : state.thinkingLevel;
    const switching = rec.modelKey !== undefined && rec.modelKey !== current;
    const key = switching ? await this.selectWorkerModel(worker, rec.modelKey!, signal) : current;
    const levels = await this.readLevels(worker, key, signal);
    const thinking = levels.includes(desired) ? desired : levels[0]!;
    if (switching || thinking !== state.thinkingLevel) {
      await worker.command("set_thinking_level", { level: thinking }, { signal });
    }
    // This RPC also updates Pi's settings file. Avoid writing it on ordinary worker startup.
    const compact = rec.restoreCompaction ? rec.autoCompaction : state.autoCompactionEnabled ?? rec.autoCompaction;
    if (rec.restoreCompaction && compact !== state.autoCompactionEnabled) {
      await worker.command("set_auto_compaction", { enabled: compact }, { signal });
    }
    rec.modelKey = key;
    rec.thinkingLevel = thinking;
    rec.autoCompaction = compact;
    rec.restoreThinking = true;
    if (!rec.firstEntryIdByTurn.size) this.defaultModelKey ??= current;
  }

  private async ensureWorker(rec: PiSessionRecord, signal?: AbortSignal): Promise<PiRpcTransport> {
    if (rec.workerStarting) return rec.workerStarting;
    if (rec.worker && !rec.worker.closed) {
      if (rec.idleTimer) {
        clearTimeout(rec.idleTimer);
        rec.idleTimer = null;
      }
      return rec.worker;
    }

    const trust = inspectProjectTrust(rec.cwd, this.agentDir);
    const trustApproved = rec.sessionTrustOverride === true || trust.effectiveTrusted;

    rec.workerStarting = (async () => {
      const worker = await this.spawnWorker({
        cwd: rec.cwd,
        sessionFile: rec.filePath,
        mode: rec.mode,
        trustApproved,
      });

      const unsubEvent = worker.onEvent((ev) => this.handleWorkerEvent(rec, ev));
      const unsubUi = worker.onExtensionUiRequest((req) => this.handleExtensionUiRequest(rec, worker, req));
      const unsubExit = worker.onExit((reason) => {
        if (rec.worker === worker) {
          rec.worker = null;
          for (const u of rec.workerUnsubs) u();
          rec.workerUnsubs = [];
          if (rec.running) {
            this.finishForegroundTurn(rec, {
              error: { code: "unavailable", message: `Pi worker exited unexpectedly (${reason})`, retryable: true },
            });
          }
          // Close any pending blocking worker interactions
          for (const [intId, pending] of [...rec.pendingInteractions.entries()]) {
            if (pending.kind === "project_trust") continue;
            rec.pendingInteractions.delete(intId);
            try {
              this.engine.closeInteraction(rec.id, intId);
            } catch {
              // ignore
            }
          }
        }
      });

      rec.worker = worker;
      rec.workerUnsubs = [unsubEvent, unsubUi, unsubExit];

      // A new worker can have global defaults even though the active branch already has local choices.
      const [stateRes, modelsRes, cmdsRes, statsRes] = await Promise.all([
        worker.command<PiRpcSessionState>("get_state", {}, { signal }),
        worker.command<{ models?: PiModel[] }>("get_available_models", {}, { signal }).catch(() => undefined),
        worker.command<{ commands?: PiRpcCommandInfo[] }>("get_commands", {}, { signal }).catch(() => undefined),
        rec.branched ? undefined : worker.command<PiRpcSessionStats>("get_session_stats", {}, { signal }).catch(() => undefined),
      ]);
      if (modelsRes?.models?.length) {
        this.fallbackOptions = undefined;
        this.setAvailableModels(modelsRes.models.filter(isValidPiModel));
        this.catalogProbed = true;
      }
      await this.restoreWorkerSelections(rec, worker, stateRes, signal);
      if (cmdsRes?.commands) {
        rec.commands = mapPiRpcCommands(cmdsRes.commands);
        this.catalogCommands = [...rec.commands];
      }

      const usage = statsRes ? this.usageFromStats(statsRes, rec.modelKey) : undefined;
      this.syncSessionHeader(rec, {
        ...(stateRes?.sessionName ? { title: stateRes.sessionName } : {}),
        ...(usage ? { usage } : {}),
      });
      this.scheduleWorkerIdleEviction(rec);
      return worker;
    })().catch(async error => {
      await this.closeSessionWorker(rec);
      throw error;
    }).finally(() => {
      rec.workerStarting = null;
    });

    return rec.workerStarting;
  }

  // ── 40ms Stream Delta Batching ──────────────────────────────────────────────────────────────────

  private deltaKey(sessionId: ID, turnId: ID, itemId: ID, slotId?: ID): string {
    return `${sessionId}\u0000${slotId ?? ""}\u0000${turnId}\u0000${itemId}`;
  }

  private getTurnItem(sessionId: ID, turnId: ID, itemId: ID, slotId?: ID): TimelineItem | undefined {
    const pending = this.pendingDeltas.get(this.deltaKey(sessionId, turnId, itemId, slotId));
    if (pending) return pending.item;
    return this.engine.getItem(sessionId, turnId, itemId, slotId);
  }

  private queueDeltaItem(sessionId: ID, turnId: ID, item: TimelineItem, slotId?: ID): void {
    this.pendingDeltas.set(this.deltaKey(sessionId, turnId, item.id, slotId), {
      sessionId,
      turnId,
      slotId,
      item,
    });
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => this.flushPendingDeltas(), STREAM_FLUSH_INTERVAL_MS);
      this.flushTimer.unref?.();
    }
  }

  private flushPendingDeltas(sessionId?: ID, slotId?: ID): void {
    if (sessionId === undefined && this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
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
        // turn or slot was reset/deleted before flush
      }
    }
    if (this.pendingDeltas.size === 0 && this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  // ── Pi RPC Event Stream -> AAP Timeline / Usage / Notices / Slots ──────────────────────────────

  private ensureActiveTurn(rec: PiSessionRecord): ActiveTurnState {
    if (rec.activeTurn) return rec.activeTurn;
    const seq = this.engine.allocateTurnSeq(rec.id);
    const turnId = `turn_${seq}_${randomUUID().slice(0, 8)}`;
    this.engine.upsertTurn(rec.id, {
      id: turnId,
      seq,
      status: "running",
      started_at: new Date().toISOString(),
      items: [],
    });
    rec.activeTurn = {
      turnId,
      pendingUserEchoCount: 0,
      textItemsByIndex: new Map(),
      thinkingItemsByIndex: new Map(),
      toolItemsByCallId: new Map(),
      aborted: false,
    };
    return rec.activeTurn;
  }

  private usageFromStats(stats: PiRpcSessionStats, modelKey?: string): UsageSummary | undefined {
    const model = this.resolveModel(modelKey);
    const ctxUsed =
      typeof stats.contextUsage?.tokens === "number" && stats.contextUsage.tokens >= 0
        ? Math.trunc(stats.contextUsage.tokens)
        : undefined;
    const ctxLimit =
      typeof stats.contextUsage?.contextWindow === "number" && stats.contextUsage.contextWindow > 0
        ? Math.trunc(stats.contextUsage.contextWindow)
        : model?.contextWindow;
    const inp =
      typeof stats.tokens?.input === "number"
        ? Math.trunc(
            stats.tokens.input + (stats.tokens.cacheRead ?? 0) + (stats.tokens.cacheWrite ?? 0),
          )
        : undefined;
    const out = typeof stats.tokens?.output === "number" ? Math.trunc(stats.tokens.output) : undefined;
    const cost = typeof stats.cost === "number" && Number.isFinite(stats.cost) ? Number(stats.cost.toFixed(6)) : undefined;

    if (ctxUsed === undefined && ctxLimit === undefined && inp === undefined && out === undefined && cost === undefined) {
      return undefined;
    }
    return {
      ...(ctxUsed !== undefined ? { context_used_tokens: ctxUsed } : {}),
      ...(ctxLimit !== undefined ? { context_limit_tokens: ctxLimit } : {}),
      ...(inp !== undefined ? { input_tokens: inp } : {}),
      ...(out !== undefined ? { output_tokens: out } : {}),
      ...(cost !== undefined ? { cost_usd: cost } : {}),
    };
  }

  private applyLiveUsage(rec: PiSessionRecord, usage: PiUsage | undefined): void {
    if (!usage) return;
    const totalCtx =
      typeof usage.totalTokens === "number" && usage.totalTokens > 0
        ? Math.trunc(usage.totalTokens)
        : (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
    const ctxLimit = this.resolveModel(rec.modelKey)?.contextWindow;
    if (totalCtx <= 0 && !ctxLimit) return;
    this.engine.updateSession(rec.id, (cur) => ({
      ...cur,
      usage: {
        ...(cur.usage ?? {}),
        ...(totalCtx > 0 ? { context_used_tokens: totalCtx } : {}),
        ...(ctxLimit ? { context_limit_tokens: ctxLimit } : {}),
      },
    }));
  }

  private handleWorkerEvent(rec: PiSessionRecord, ev: PiRpcEvent): void {
    switch (ev.type) {
      case "agent_start": {
        if (!rec.running) {
          rec.running = true;
          this.syncSessionHeader(rec);
        }
        break;
      }

      case "message_start": {
        const msg = isRec(ev.message) ? (ev.message as unknown as PiAgentMessage) : undefined;
        if (!msg) break;
        if (msg.role === "assistant") {
          const acc = this.ensureActiveTurn(rec);
          acc.textItemsByIndex.clear();
          acc.thinkingItemsByIndex.clear();
          if (typeof msg.provider === "string" && typeof msg.model === "string") {
            rec.modelKey = modelKeyOf(msg.provider, msg.model);
          }
        } else if (msg.role === "user") {
          const acc = rec.activeTurn;
          if (acc && acc.pendingUserEchoCount > 0) {
            acc.pendingUserEchoCount -= 1;
          } else {
            // Extension-originated or follow-up user message
            const turnAcc = this.ensureActiveTurn(rec);
            const text = extractPiContentText(msg.content);
            if (text) {
              const seq = this.engine.allocateItemSeq(rec.id, turnAcc.turnId);
              this.engine.upsertItem(rec.id, turnAcc.turnId, {
                id: `usr_live_${turnAcc.turnId}_${seq}`,
                seq,
                type: "user",
                parts: [{ type: "text", text }],
              });
            }
          }
        }
        break;
      }

      case "message_update": {
        const usage = isRec(ev.usage) ? (ev.usage as unknown as PiUsage) : undefined;
        this.applyLiveUsage(rec, usage);

        const ame = isRec(ev.assistantMessageEvent) ? ev.assistantMessageEvent : undefined;
        if (!ame || typeof ame.type !== "string") break;
        const acc = this.ensureActiveTurn(rec);
        const contentIndex = typeof ame.contentIndex === "number" ? ame.contentIndex : 0;

        if (ame.type === "text_start" || ame.type === "text_delta" || ame.type === "text_end") {
          let itemId = acc.textItemsByIndex.get(contentIndex);
          const existing = itemId ? this.getTurnItem(rec.id, acc.turnId, itemId) : undefined;
          const prevText =
            existing && existing.type === "message" && existing.parts[0]?.type === "text"
              ? existing.parts[0].text
              : "";
          const nextText =
            ame.type === "text_end" && typeof ame.content === "string"
              ? ame.content
              : ame.type === "text_delta" && typeof ame.delta === "string"
                ? prevText + ame.delta
                : prevText;

          if (!itemId) {
            const seq = this.engine.allocateItemSeq(rec.id, acc.turnId);
            itemId = `msg_${acc.turnId}_${seq}`;
            acc.textItemsByIndex.set(contentIndex, itemId);
            if (nextText.length > 0 || ame.type !== "text_start") {
              this.queueDeltaItem(rec.id, acc.turnId, {
                id: itemId,
                seq,
                type: "message",
                parts: [{ type: "text", text: nextText }],
              });
            }
          } else if (existing && existing.type === "message") {
            const updated: TimelineItem = { ...existing, parts: [{ type: "text", text: nextText }] };
            if (ame.type === "text_end") {
              this.pendingDeltas.delete(this.deltaKey(rec.id, acc.turnId, itemId));
              this.engine.upsertItem(rec.id, acc.turnId, updated);
            } else {
              this.queueDeltaItem(rec.id, acc.turnId, updated);
            }
          } else if (nextText.length > 0) {
            const seq = this.engine.allocateItemSeq(rec.id, acc.turnId);
            this.queueDeltaItem(rec.id, acc.turnId, {
              id: itemId,
              seq,
              type: "message",
              parts: [{ type: "text", text: nextText }],
            });
          }
          break;
        }

        if (ame.type === "thinking_start" || ame.type === "thinking_delta" || ame.type === "thinking_end") {
          let itemId = acc.thinkingItemsByIndex.get(contentIndex);
          const existing = itemId ? this.getTurnItem(rec.id, acc.turnId, itemId) : undefined;
          const prevText = existing && existing.type === "thinking" ? existing.text : "";
          const nextText =
            ame.type === "thinking_end" && typeof ame.content === "string"
              ? ame.content
              : ame.type === "thinking_delta" && typeof ame.delta === "string"
                ? prevText + ame.delta
                : prevText;

          if (!itemId) {
            const seq = this.engine.allocateItemSeq(rec.id, acc.turnId);
            itemId = `thk_${acc.turnId}_${seq}`;
            acc.thinkingItemsByIndex.set(contentIndex, itemId);
            if (nextText.length > 0 || ame.type !== "thinking_start") {
              this.queueDeltaItem(rec.id, acc.turnId, {
                id: itemId,
                seq,
                type: "thinking",
                text: nextText,
              });
            }
          } else if (existing && existing.type === "thinking") {
            const updated: TimelineItem = { ...existing, text: nextText };
            if (ame.type === "thinking_end") {
              this.pendingDeltas.delete(this.deltaKey(rec.id, acc.turnId, itemId));
              this.engine.upsertItem(rec.id, acc.turnId, updated);
            } else {
              this.queueDeltaItem(rec.id, acc.turnId, updated);
            }
          } else if (nextText.length > 0) {
            const seq = this.engine.allocateItemSeq(rec.id, acc.turnId);
            this.queueDeltaItem(rec.id, acc.turnId, {
              id: itemId,
              seq,
              type: "thinking",
              text: nextText,
            });
          }
          break;
        }

        if (ame.type === "toolcall_start" && typeof ame.id === "string" && typeof ame.toolName === "string") {
          this.flushPendingDeltas(rec.id);
          if (!acc.toolItemsByCallId.has(ame.id)) {
            const seq = this.engine.allocateItemSeq(rec.id, acc.turnId);
            acc.toolItemsByCallId.set(ame.id, ame.id);
            this.engine.upsertItem(rec.id, acc.turnId, {
              id: ame.id,
              stable_id: ame.id,
              seq,
              type: "tool",
              title: ame.toolName,
              kind: mapPiToolKind(ame.toolName),
              status: "pending",
              ext: { "pi/tool_name": ame.toolName },
            });
          }
          break;
        }

        if (ame.type === "toolcall_end" && isRec(ame.toolCall)) {
          const tc = ame.toolCall;
          const id = typeof tc.id === "string" ? tc.id : undefined;
          const name = typeof tc.name === "string" ? tc.name : undefined;
          if (!id || !name) break;
          const args = isRec(tc.arguments) ? tc.arguments : undefined;
          const existing = this.getTurnItem(rec.id, acc.turnId, id);
          const seq = existing?.seq ?? this.engine.allocateItemSeq(rec.id, acc.turnId);
          acc.toolItemsByCallId.set(id, id);
          this.engine.upsertItem(rec.id, acc.turnId, {
            id,
            stable_id: id,
            seq,
            type: "tool",
            title: formatPiToolTitle(name, args),
            kind: mapPiToolKind(name),
            status: existing && existing.type === "tool" ? existing.status : "pending",
            ...(args ? { input: args } : {}),
            ...(extractPiToolLocations(name, args, undefined, rec.cwd)
              ? { locations: extractPiToolLocations(name, args, undefined, rec.cwd) }
              : {}),
            ...(extractPiToolDiffs(name, args, undefined, rec.cwd)
              ? { diffs: extractPiToolDiffs(name, args, undefined, rec.cwd) }
              : {}),
            ext: { "pi/tool_name": name },
          });
          break;
        }
        break;
      }

      case "message_end": {
        this.flushPendingDeltas(rec.id);
        const msg = isRec(ev.message) ? (ev.message as unknown as PiAgentMessage) : undefined;
        if (!msg) break;
        if (msg.role === "assistant") {
          this.applyLiveUsage(rec, msg.usage);
          const acc = rec.activeTurn;
          if (acc) {
            if (msg.stopReason === "aborted") {
              acc.aborted = true;
            } else if (msg.stopReason === "error") {
              const errMsg =
                typeof msg.errorMessage === "string" && msg.errorMessage.trim()
                  ? msg.errorMessage.trim()
                  : "Pi model request failed";
              acc.error = classifyPiFailure(errMsg);
            }
          }
        } else if (msg.role === "custom" && msg.display !== false) {
          const acc = this.ensureActiveTurn(rec);
          const seq = this.engine.allocateItemSeq(rec.id, acc.turnId);
          this.engine.upsertItem(rec.id, acc.turnId, {
            id: `cm_live_${acc.turnId}_${seq}`,
            seq,
            type: "custom:pi_extension",
            title: typeof msg.customType === "string" ? msg.customType : "Extension message",
            data: extractPiContentText(msg.content),
          });
        }
        break;
      }

      case "tool_execution_start": {
        const callId = typeof ev.toolCallId === "string" ? ev.toolCallId : undefined;
        const toolName = typeof ev.toolName === "string" ? ev.toolName : "tool";
        if (!callId) break;
        const args = isRec(ev.args) ? ev.args : undefined;
        const acc = this.ensureActiveTurn(rec);
        this.flushPendingDeltas(rec.id);
        const existing = this.getTurnItem(rec.id, acc.turnId, callId);
        const seq = existing?.seq ?? this.engine.allocateItemSeq(rec.id, acc.turnId);
        acc.toolItemsByCallId.set(callId, callId);
        this.engine.upsertItem(rec.id, acc.turnId, {
          id: callId,
          stable_id: callId,
          seq,
          type: "tool",
          title: formatPiToolTitle(toolName, args),
          kind: mapPiToolKind(toolName),
          status: "in_progress",
          ...(args ? { input: args } : existing?.type === "tool" && existing.input !== undefined ? { input: existing.input } : {}),
          ...(extractPiToolLocations(toolName, args, undefined, rec.cwd)
            ? { locations: extractPiToolLocations(toolName, args, undefined, rec.cwd) }
            : {}),
          ...(extractPiToolDiffs(toolName, args, undefined, rec.cwd)
            ? { diffs: extractPiToolDiffs(toolName, args, undefined, rec.cwd) }
            : {}),
          ext: { "pi/tool_name": toolName },
        });
        break;
      }

      case "tool_execution_update": {
        const callId = typeof ev.toolCallId === "string" ? ev.toolCallId : undefined;
        const toolName = typeof ev.toolName === "string" ? ev.toolName : "tool";
        if (!callId) break;
        const acc = this.ensureActiveTurn(rec);
        const existing = this.getTurnItem(rec.id, acc.turnId, callId);
        if (!existing || existing.type !== "tool") break;
        const partial = isRec(ev.partialResult) ? ev.partialResult : undefined;
        const partialText = extractPiContentText(partial?.content as PiContentBlock[] | undefined);
        const details = isRec(partial?.details) ? partial.details : undefined;
        const args = isRec(ev.args) ? ev.args : isRec(existing.input) ? existing.input : undefined;
        const diffs = extractPiToolDiffs(toolName, args, details, rec.cwd) ?? existing.diffs;
        const locations = extractPiToolLocations(toolName, args, details, rec.cwd) ?? existing.locations;
        this.queueDeltaItem(rec.id, acc.turnId, {
          ...existing,
          status: "in_progress",
          ...(partialText.length > 0 ? { output: partialText } : {}),
          ...(diffs ? { diffs } : {}),
          ...(locations ? { locations } : {}),
        });
        break;
      }

      case "tool_execution_end": {
        const callId = typeof ev.toolCallId === "string" ? ev.toolCallId : undefined;
        const toolName = typeof ev.toolName === "string" ? ev.toolName : "tool";
        if (!callId) break;
        const acc = this.ensureActiveTurn(rec);
        this.pendingDeltas.delete(this.deltaKey(rec.id, acc.turnId, callId));
        this.flushPendingDeltas(rec.id);
        const existing = this.getTurnItem(rec.id, acc.turnId, callId);
        const seq = existing?.seq ?? this.engine.allocateItemSeq(rec.id, acc.turnId);
        const result = isRec(ev.result) ? ev.result : undefined;
        const outputText = extractPiContentText(result?.content as PiContentBlock[] | undefined);
        const details = isRec(result?.details) ? result.details : undefined;
        const args = existing?.type === "tool" && isRec(existing.input) ? existing.input : undefined;
        const diffs = extractPiToolDiffs(toolName, args, details, rec.cwd) ?? (existing?.type === "tool" ? existing.diffs : undefined);
        const locations = extractPiToolLocations(toolName, args, details, rec.cwd) ?? (existing?.type === "tool" ? existing.locations : undefined);
        const durationMs = typeof ev.durationMs === "number" && Number.isFinite(ev.durationMs) ? Math.round(ev.durationMs) : undefined;

        this.engine.upsertItem(rec.id, acc.turnId, {
          id: callId,
          stable_id: callId,
          seq,
          type: "tool",
          title: existing?.type === "tool" ? existing.title : toolName,
          kind: mapPiToolKind(toolName),
          status: ev.isError ? "failed" : "completed",
          ...(args ? { input: args } : {}),
          ...(outputText.length > 0 ? { output: outputText } : {}),
          ...(diffs ? { diffs } : {}),
          ...(locations ? { locations } : {}),
          ext: {
            ...(existing?.ext ?? {}),
            "pi/tool_name": toolName,
            ...(durationMs !== undefined ? { "pi/duration_ms": durationMs } : {}),
          },
        });
        break;
      }

      case "compaction_start": {
        rec.compacting = true;
        const reason = typeof ev.reason === "string" ? ev.reason : "threshold";
        const trigger = reason === "manual" ? "manual" : "auto";
        const openedStandalone = !rec.running && !rec.activeTurn;
        const acc = this.ensureActiveTurn(rec);
        if (openedStandalone) {
          acc.standaloneCompaction = true;
        }
        this.flushPendingDeltas(rec.id);
        const seq = this.engine.allocateItemSeq(rec.id, acc.turnId);
        const itemId = `cmp_${acc.turnId}_${seq}`;
        acc.activeCompactionItemId = itemId;
        const notice: NoticeTimelineItem = {
          id: itemId,
          seq,
          type: "notice",
          kind: "compaction",
          title: "Compacting context...",
          ext: {
            "aap/status": "running",
            "aap/compaction_trigger": trigger,
            "pi/compaction_reason": reason,
          },
        };
        this.engine.upsertItem(rec.id, acc.turnId, notice);
        this.syncSessionHeader(rec);
        break;
      }

      case "compaction_end": {
        rec.compacting = false;
        const reason = typeof ev.reason === "string" ? ev.reason : "threshold";
        const trigger = reason === "manual" ? "manual" : "auto";
        const aborted = Boolean(ev.aborted);
        const result = isRec(ev.result) ? (ev.result as unknown as PiRpcCompactionResult) : undefined;
        const errMsg = typeof ev.errorMessage === "string" ? ev.errorMessage : undefined;
        const benignNoop = Boolean(errMsg && /nothing to compact|session too small|already compacted/iu.test(errMsg));
        const status = aborted ? "cancelled" : result || benignNoop ? "completed" : "failed";

        const acc = this.ensureActiveTurn(rec);
        const existingId = acc.activeCompactionItemId;
        const existing = existingId ? this.engine.getItem(rec.id, acc.turnId, existingId) : undefined;
        const seq = existing?.seq ?? this.engine.allocateItemSeq(rec.id, acc.turnId);
        const itemId = existing?.id ?? `cmp_${acc.turnId}_${seq}`;
        acc.activeCompactionItemId = undefined;

        const notice: NoticeTimelineItem = {
          id: itemId,
          seq,
          type: "notice",
          kind: "compaction",
          title:
            benignNoop
              ? /already compacted/iu.test(errMsg ?? "")
                ? "Already compacted"
                : "Nothing to compact"
              : status === "completed"
                ? "Context compacted"
                : status === "cancelled"
                  ? "Context compaction cancelled"
                  : "Context compaction failed",
          ...(result?.summary ? { detail: result.summary } : errMsg ? { detail: errMsg } : {}),
          ext: {
            "aap/status": status,
            "aap/compaction_trigger": trigger,
            "pi/compaction_reason": reason,
            ...(benignNoop ? { "aap/compaction_noop": true } : {}),
            ...(typeof result?.tokensBefore === "number"
              ? { "aap/tokens_before": Math.round(result.tokensBefore) }
              : {}),
            ...(typeof result?.estimatedTokensAfter === "number"
              ? { "aap/tokens_after": Math.round(result.estimatedTokensAfter) }
              : {}),
          },
        };
        this.engine.upsertItem(rec.id, acc.turnId, notice);
        if (acc.standaloneCompaction && !rec.running) {
          const openTurn = this.engine.getTurn(rec.id, acc.turnId);
          if (openTurn && openTurn.status === "running") {
            this.engine.upsertTurn(rec.id, {
              ...openTurn,
              status: "completed",
              ended_at: new Date().toISOString(),
            });
          }
          rec.activeTurn = null;
        }
        this.syncSessionHeader(rec);
        void this.refreshSessionStats(rec);
        break;
      }

      case "auto_retry_start": {
        const acc = this.ensureActiveTurn(rec);
        const attempt = typeof ev.attempt === "number" ? ev.attempt : 1;
        const maxAttempts = typeof ev.maxAttempts === "number" ? ev.maxAttempts : undefined;
        const errMsg = typeof ev.errorMessage === "string" ? ev.errorMessage : "Transient error";
        const existingId = acc.activeRetryItemId;
        const existing = existingId ? this.engine.getItem(rec.id, acc.turnId, existingId) : undefined;
        const seq = existing?.seq ?? this.engine.allocateItemSeq(rec.id, acc.turnId);
        const itemId = existing?.id ?? `retry_${acc.turnId}_${seq}`;
        acc.activeRetryItemId = itemId;
        this.engine.upsertItem(rec.id, acc.turnId, {
          id: itemId,
          seq,
          type: "notice",
          kind: "warning",
          title: maxAttempts ? `Retrying (${attempt}/${maxAttempts})` : `Retrying (attempt ${attempt})`,
          detail: errMsg,
          ext: { "pi/auto_retry": "running" },
        });
        break;
      }

      case "auto_retry_end": {
        const acc = rec.activeTurn;
        if (!acc?.activeRetryItemId) break;
        const existing = this.engine.getItem(rec.id, acc.turnId, acc.activeRetryItemId);
        if (existing && existing.type === "notice") {
          const ok = Boolean(ev.success);
          const finalError = typeof ev.finalError === "string" ? ev.finalError : undefined;
          this.engine.upsertItem(rec.id, acc.turnId, {
            ...existing,
            kind: ok ? "info" : "warning",
            title: ok ? "Retry succeeded" : "Retry failed",
            ...(finalError ? { detail: finalError } : {}),
            ext: { "pi/auto_retry": ok ? "succeeded" : "failed" },
          });
        }
        acc.activeRetryItemId = undefined;
        break;
      }

      case "bash_execution_update": {
        const delta = typeof ev.delta === "string" ? ev.delta : "";
        const activeBash = rec.activeBashToolItemId;
        if (!activeBash || !delta) break;
        activeBash.output += delta;
        const existing = this.getTurnItem(rec.id, activeBash.turnId, activeBash.itemId);
        if (existing && existing.type === "tool") {
          this.queueDeltaItem(rec.id, activeBash.turnId, {
            ...existing,
            output: activeBash.output,
          });
        }
        break;
      }

      case "session_info_changed": {
        const name = typeof ev.name === "string" && ev.name.trim() ? ev.name.trim() : undefined;
        if (name) {
          rec.hasExplicitName = true;
          this.engine.updateSession(rec.id, (cur) => ({ ...cur, title: name }));
        }
        break;
      }

      case "thinking_level_changed": {
        if (isPiThinkingLevel(ev.level)) {
          rec.thinkingLevel = ev.level;
          this.syncSessionHeader(rec);
        }
        break;
      }

      case "extension_error": {
        const acc = rec.activeTurn;
        if (acc) {
          const seq = this.engine.allocateItemSeq(rec.id, acc.turnId);
          this.engine.upsertItem(rec.id, acc.turnId, {
            id: `exterr_${acc.turnId}_${seq}`,
            seq,
            type: "notice",
            kind: "warning",
            title: `Extension error (${typeof ev.event === "string" ? ev.event : "hook"})`,
            detail: typeof ev.error === "string" ? ev.error : "Unknown extension error",
          });
        }
        break;
      }

      case "agent_settled": {
        const aborted = Boolean(ev.aborted) || Boolean(rec.activeTurn?.aborted);
        this.finishForegroundTurn(rec, {
          aborted,
          error: rec.activeTurn?.error,
        });
        break;
      }
    }
  }

  private handleExtensionUiRequest(
    rec: PiSessionRecord,
    worker: PiRpcTransport,
    req: PiExtensionUiRequest,
  ): void {
    // 1. Fire-and-forget internal extension status channels
    if (req.method === "setStatus") {
      if (req.statusKey === AA_EXT_STATUS_MODE && isPiPermissionMode(req.statusText)) {
        rec.mode = req.statusText;
        this.syncSessionHeader(rec);
        return;
      }
      if (req.statusKey === AA_EXT_STATUS_EVENT && typeof req.statusText === "string") {
        this.handleExtensionBusEvent(rec, req.statusText);
        return;
      }
      if (req.statusKey) {
        this.engine.updateSession(rec.id, (cur) => {
          const prevStatus = isRec(cur.ext?.["pi/status"])
            ? { ...(cur.ext!["pi/status"] as Record<string, string>) }
            : {};
          if (req.statusText === undefined) delete prevStatus[req.statusKey!];
          else prevStatus[req.statusKey!] = req.statusText;
          return {
            ...cur,
            ext: { ...(cur.ext ?? {}), "pi/status": prevStatus },
          };
        });
      }
      return;
    }

    if (req.method === "setWidget" && req.widgetKey) {
      const slotId = `widget_${req.widgetKey}`;
      if (!req.widgetLines || req.widgetLines.length === 0) {
        this.engine.deleteSlot(rec.id, slotId);
      } else {
        this.engine.upsertDocumentSlot(
          rec.id,
          {
            id: slotId,
            kind: "document",
            role: "artifact",
            title: req.widgetKey,
            status: "ready",
            updated_at: new Date().toISOString(),
            ext: { "pi/widget": true, "pi/placement": req.widgetPlacement ?? "aboveEditor" },
          },
          "text/plain",
          req.widgetLines.join("\n"),
        );
      }
      return;
    }

    if (req.method === "notify" && req.message) {
      const acc = rec.activeTurn;
      if (acc) {
        const seq = this.engine.allocateItemSeq(rec.id, acc.turnId);
        this.engine.upsertItem(rec.id, acc.turnId, {
          id: `notify_${acc.turnId}_${seq}`,
          seq,
          type: "notice",
          kind: req.notifyType ?? "info",
          title: req.message,
        });
      }
      return;
    }

    if (req.method === "setTitle" || req.method === "set_editor_text") {
      return;
    }

    // 2. AA Permission approval dialog (`ctx.ui.select("__AA_PERM__\n{...}", [...])`)
    if (req.method === "select" && typeof req.title === "string" && req.title.startsWith(AA_EXT_PERM_PREFIX)) {
      let toolCallId: string | undefined;
      let toolName = "tool";
      let inputSummary: string | undefined;
      try {
        const parsed = JSON.parse(req.title.slice(AA_EXT_PERM_PREFIX.length)) as {
          toolCallId?: string;
          toolName?: string;
          input?: Record<string, unknown>;
        };
        toolCallId = parsed.toolCallId;
        if (parsed.toolName) toolName = parsed.toolName;
        if (parsed.input && Object.keys(parsed.input).length > 0) {
          const raw = JSON.stringify(parsed.input, null, 2);
          inputSummary = raw.length > 600 ? `${raw.slice(0, 597)}...` : raw;
        }
      } catch {
        // fallback defaults
      }

      const interactionId = `int_${req.id}`;
      this.flushPendingDeltas(rec.id);
      rec.pendingInteractions.set(interactionId, {
        kind: "permission",
        requestId: req.id,
        toolCallId,
        resolveWorker: (res) => {
          worker.sendExtensionUiResponse(
            res.cancelled
              ? { type: "extension_ui_response", id: req.id, cancelled: true }
              : { type: "extension_ui_response", id: req.id, value: res.value ?? "deny" },
          );
        },
      });
      this.engine.putInteraction(rec.id, {
        id: interactionId,
        role: "permission",
        blocking: true,
        title: `Allow ${toolName}?`,
        ...(inputSummary ? { summary: inputSummary } : {}),
        ...(rec.activeTurn ? { turn_id: rec.activeTurn.turnId } : {}),
        ...(toolCallId ? { item_id: toolCallId } : {}),
        actions: [
          { id: "allow_once", kind: "button", label: "Allow once", tone: "accent" },
          { id: "allow_tool", kind: "button", label: `Always allow ${toolName}`, tone: "warning" },
          { id: "deny", kind: "button", label: "Deny", tone: "danger" },
        ],
        created_at: new Date().toISOString(),
        ext: { "pi/tool_name": toolName },
      });
      return;
    }

    // 3. AA Plan Mode review dialog (`ctx.ui.input("__AA_PLAN_REVIEW__\n{...}", markdown)`)
    if (req.method === "input" && typeof req.title === "string" && req.title.startsWith(AA_EXT_PLAN_PREFIX)) {
      let toolCallId: string | undefined;
      try {
        const parsed = JSON.parse(req.title.slice(AA_EXT_PLAN_PREFIX.length)) as { toolCallId?: string };
        toolCallId = parsed.toolCallId;
      } catch {
        // ignore
      }
      const markdown = req.placeholder ?? "";
      const slotId = "plan_review";
      const now = new Date().toISOString();
      this.flushPendingDeltas(rec.id);
      this.engine.upsertDocumentSlot(
        rec.id,
        {
          id: slotId,
          kind: "document",
          role: "plan",
          title: "Implementation Plan",
          status: "waiting_interaction",
          ...(rec.activeTurn ? { parent_turn_id: rec.activeTurn.turnId } : {}),
          ...(toolCallId ? { parent_item_id: toolCallId } : {}),
          updated_at: now,
        },
        "text/markdown",
        markdown,
      );
      if (rec.activeTurn) {
        const refId = `slotref_${slotId}_${rec.activeTurn.turnId}`;
        if (!this.engine.hasItem(rec.id, rec.activeTurn.turnId, refId)) {
          const seq = this.engine.allocateItemSeq(rec.id, rec.activeTurn.turnId);
          this.engine.upsertItem(rec.id, rec.activeTurn.turnId, {
            id: refId,
            seq,
            type: "slot_ref",
            slot_id: slotId,
            role: "plan",
            title: "Implementation Plan",
          });
        }
      }

      const interactionId = `plan_${req.id}`;
      rec.pendingInteractions.set(interactionId, {
        kind: "plan_review",
        requestId: req.id,
        toolCallId,
        resolveWorker: (res) => {
          worker.sendExtensionUiResponse(
            res.cancelled
              ? { type: "extension_ui_response", id: req.id, cancelled: true }
              : { type: "extension_ui_response", id: req.id, value: res.value ?? "" },
          );
        },
      });
      this.engine.putInteraction(rec.id, {
        id: interactionId,
        role: "plan_review",
        blocking: true,
        title: "Review implementation plan",
        summary: "Approve to start implementation, or provide feedback to revise the plan.",
        slot_id: slotId,
        ...(rec.activeTurn ? { turn_id: rec.activeTurn.turnId } : {}),
        ...(toolCallId ? { item_id: toolCallId } : {}),
        actions: [
          { id: "approve", kind: "button", label: "Approve & implement", tone: "accent" },
          {
            id: "revise",
            kind: "text_input",
            label: "Request changes",
            placeholder: "Describe what should be changed in the plan...",
            submit_label: "Send feedback",
            multiline: true,
          },
          { id: "decline", kind: "button", label: "Decline", tone: "danger" },
        ],
        created_at: now,
      });
      return;
    }

    // 4. Generic third-party extension dialogs (`select`, `confirm`, `input`, `editor`)
    if (req.method === "select" || req.method === "confirm" || req.method === "input" || req.method === "editor") {
      const interactionId = `ext_${req.id}`;
      let actions: InteractionAction[];
      if (req.method === "confirm") {
        actions = [
          { id: "confirm", kind: "button", label: "Confirm", tone: "accent" },
          { id: "cancel", kind: "button", label: "Cancel", tone: "danger" },
        ];
      } else if (req.method === "select") {
        const opts = Array.isArray(req.options) ? req.options : [];
        actions = [
          ...opts.map((opt, i) => ({
            id: `opt_${i}`,
            kind: "button" as const,
            label: opt,
            tone: i === 0 ? ("accent" as const) : ("default" as const),
          })),
          { id: "cancel", kind: "button", label: "Cancel", tone: "danger" },
        ];
      } else {
        actions = [
          {
            id: "submit",
            kind: "text_input",
            label: "Submit",
            ...(req.placeholder ? { placeholder: req.placeholder } : {}),
            ...(req.prefill ? { initial_value: req.prefill } : {}),
            multiline: req.method === "editor",
          },
          { id: "cancel", kind: "button", label: "Cancel", tone: "danger" },
        ];
      }

      this.flushPendingDeltas(rec.id);
      rec.pendingInteractions.set(interactionId, {
        kind: req.method,
        requestId: req.id,
        options: req.options,
        resolveWorker: (res) => {
          if (res.cancelled) {
            worker.sendExtensionUiResponse({ type: "extension_ui_response", id: req.id, cancelled: true });
          } else if (req.method === "confirm") {
            worker.sendExtensionUiResponse({
              type: "extension_ui_response",
              id: req.id,
              confirmed: Boolean(res.confirmed),
            });
          } else {
            worker.sendExtensionUiResponse({
              type: "extension_ui_response",
              id: req.id,
              value: res.value ?? "",
            });
          }
        },
      });
      this.engine.putInteraction(rec.id, {
        id: interactionId,
        role: "question",
        blocking: true,
        title: req.title || "Extension prompt",
        ...(req.message ? { summary: req.message } : {}),
        ...(rec.activeTurn ? { turn_id: rec.activeTurn.turnId } : {}),
        actions,
        created_at: new Date().toISOString(),
        ext: { "pi/extension_ui_method": req.method },
      });
    }
  }

  private handleExtensionBusEvent(rec: PiSessionRecord, rawJson: string): void {
    let ev: {
      channel?: string;
      namespace?: string;
      name?: string;
      phase?: string;
      correlationId?: string;
      payload?: unknown;
    };
    try {
      ev = JSON.parse(rawJson) as typeof ev;
    } catch {
      return;
    }
    if (!ev.channel || !ev.namespace) return;

    const ns = ev.namespace.toLowerCase();
    // Map subagent/task extension events (e.g. `pi-subagents`, `subagent:*`) to AAP Slots
    if (ns.includes("subagent") || ns.includes("task") || ns.includes("goal")) {
      const slotId = `${ns}_${ev.correlationId ?? "default"}`;
      const status: SlotSummary["status"] =
        ev.phase === "completed"
          ? "completed"
          : ev.phase === "failed"
            ? "failed"
            : ev.phase === "cancelled"
              ? "cancelled"
              : "running";
      const payloadRec = isRec(ev.payload) ? ev.payload : undefined;
      const title =
        (typeof payloadRec?.title === "string" && payloadRec.title.trim()) ||
        (typeof payloadRec?.name === "string" && payloadRec.name.trim()) ||
        (typeof payloadRec?.agent === "string" && payloadRec.agent.trim()) ||
        `${ev.namespace} ${ev.correlationId ?? ""}`.trim();
      const summary =
        (typeof payloadRec?.summary === "string" && payloadRec.summary.trim()) ||
        (typeof payloadRec?.status === "string" && payloadRec.status.trim()) ||
        ev.name;
      const logText =
        typeof payloadRec?.output === "string"
          ? payloadRec.output
          : JSON.stringify(ev.payload ?? {}, null, 2);

      this.engine.upsertLogSlot(
        rec.id,
        {
          id: slotId,
          kind: "log",
          role: ns.includes("subagent") ? "subagent" : "task",
          title,
          status,
          ...(summary ? { summary } : {}),
          ...(rec.activeTurn ? { parent_turn_id: rec.activeTurn.turnId } : {}),
          updated_at: new Date().toISOString(),
          ext: {
            "pi/extension_channel": ev.channel,
            ...(ev.correlationId ? { "pi/correlation_id": ev.correlationId } : {}),
          },
        },
        logText,
      );
    }
  }

  private async refreshSessionStats(rec: PiSessionRecord): Promise<void> {
    const worker = rec.worker;
    if (!worker || worker.closed || rec.branched) return;
    try {
      const stats = await worker.command<PiRpcSessionStats>("get_session_stats", {}, { timeoutMs: 5_000 });
      if (worker !== rec.worker || rec.branched) return;
      const usage = this.usageFromStats(stats, rec.modelKey);
      if (usage) {
        this.engine.updateSession(rec.id, (cur) => ({ ...cur, usage }));
      }
    } catch {
      // non-fatal
    }
  }

  private finishForegroundTurn(
    rec: PiSessionRecord,
    outcome: { aborted?: boolean; error?: { code: string; message: string; retryable: boolean } },
  ): void {
    this.flushPendingDeltas(rec.id);
    if (rec.activeTurn) {
      const turn = this.engine.getTurn(rec.id, rec.activeTurn.turnId);
      if (turn && turn.status === "running") {
        const finalStatus = outcome.error
          ? "error"
          : outcome.aborted
            ? "interrupted"
            : "completed";
        this.engine.upsertTurn(rec.id, {
          ...turn,
          status: finalStatus,
          ended_at: new Date().toISOString(),
          ...(outcome.error ? { error: outcome.error } : {}),
        });
      }
      rec.activeTurn = null;
    }

    // Sync entry IDs from disk so immediate fork/rewind right after a turn always knows exact entry IDs!
    if (existsSync(rec.filePath)) {
      try {
        const parsed = parsePiSessionFile(rec.filePath, {
          knownContextWindow: (p, m) => this.knownContextWindow(p, m),
        });
        if (parsed) {
          rec.branched = parsed.activePath.length !== parsed.entries.length;
          if (rec.branched) this.engine.updateSession(rec.id, cur => ({ ...cur, usage: parsed.usage }));
          rec.lastMtimeMs = parsed.meta.mtimeMs;
          rec.lastSize = parsed.meta.size;
          const liveTurns = this.engine.getTurns(rec.id);
          // Align tail turn's entry IDs with the corresponding parsed turn from JSONL
          for (let i = 0; i < Math.min(liveTurns.length, parsed.turns.length); i += 1) {
            const lt = liveTurns[liveTurns.length - 1 - i]!;
            const pt = parsed.turns[parsed.turns.length - 1 - i]!;
            const lastId = parsed.lastEntryIdByTurn.get(pt.id);
            const firstId = parsed.firstEntryIdByTurn.get(pt.id);
            if (lastId) rec.lastEntryIdByTurn.set(lt.id, lastId);
            if (firstId) rec.firstEntryIdByTurn.set(lt.id, firstId);
          }
          if (!rec.hasExplicitName && parsed.meta.title !== "Untitled session") {
            const wantAuto = this.shouldAutoTitle ? this.shouldAutoTitle(rec.id) : true;
            if (wantAuto) {
              this.engine.updateSession(rec.id, (cur) =>
                cur.title === "Untitled session" ? { ...cur, title: parsed.meta.title } : cur,
              );
            }
          }
        }
      } catch {
        // non-fatal
      }
    }

    rec.running = false;
    this.syncSessionHeader(rec);
    void this.refreshSessionStats(rec);
    this.scheduleWorkerIdleEviction(rec);

    if (!outcome.error && !outcome.aborted) {
      void this.drainQueue(rec);
    }
  }

  private async drainQueue(rec: PiSessionRecord): Promise<void> {
    if (rec.running) return;
    const queued = this.engine.getQueued(rec.id);
    if (queued.length === 0) return;
    const [next, ...rest] = queued;
    this.engine.setQueued(rec.id, rest);
    if (!next) return;
    try {
      await this.dispatchForegroundPrompt(rec, {
        client_msg_id: next.client_msg_id,
        parts: next.parts,
        command: next.command,
      });
    } catch {
      this.engine.setQueued(rec.id, [next, ...this.engine.getQueued(rec.id)]);
    }
  }

  private async dispatchForegroundPrompt(
    rec: PiSessionRecord,
    input: { client_msg_id?: string; parts: ContentPart[]; command?: CommandInvocation },
    signal?: AbortSignal,
  ): Promise<{ turn_id: ID; item_id: ID }> {
    const worker = await this.ensureWorker(rec, signal);

    // Handle Pi's native `!cmd` and `!!cmd` shortcut syntax directly through RPC `bash`
    const singleText =
      !input.command && input.parts.length === 1 && input.parts[0]?.type === "text"
        ? input.parts[0].text.trim()
        : null;
    if (singleText && singleText.startsWith("!") && singleText.length > 1) {
      const excludeFromContext = singleText.startsWith("!!");
      const cmdText = (excludeFromContext ? singleText.slice(2) : singleText.slice(1)).trim();
      if (cmdText) {
        return this.dispatchBashTurn(rec, worker, cmdText, excludeFromContext, input.client_msg_id, signal);
      }
    }

    const { message, images } = formatPartsToPiPrompt(input.parts, input.command);
    if (images.length > 0) {
      const model = this.resolveModel(rec.modelKey);
      if (model?.input && !model.input.includes("image")) {
        throw new AapError(
          "invalid_argument",
          `Current Pi model (${rec.modelKey}) does not support image input`,
        );
      }
    }

    const turnSeq = this.engine.allocateTurnSeq(rec.id);
    const turnId = `turn_${turnSeq}_${randomUUID().slice(0, 8)}`;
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

    rec.activeTurn = {
      turnId,
      pendingUserEchoCount: 1,
      textItemsByIndex: new Map(),
      thinkingItemsByIndex: new Map(),
      toolItemsByCallId: new Map(),
      aborted: false,
    };
    rec.running = true;
    this.syncSessionHeader(rec);

    this.engine.upsertTurn(rec.id, {
      id: turnId,
      seq: turnSeq,
      status: "running",
      started_at: now,
      items: [userItem],
    });

    try {
      const res = await worker.command<{ disposition?: string }>(
        "prompt",
        {
          message,
          ...(images.length > 0 ? { images } : {}),
        },
        { signal },
      );
      if (res?.disposition === "handled") {
        // Extension command handled immediately without launching an agent run.
        this.finishForegroundTurn(rec, { aborted: false });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.finishForegroundTurn(rec, { error: classifyPiFailure(msg) });
      throw err instanceof AapError ? err : new AapError("internal", msg);
    }

    return { turn_id: turnId, item_id: itemId };
  }

  private async dispatchBashTurn(
    rec: PiSessionRecord,
    worker: PiRpcTransport,
    command: string,
    excludeFromContext: boolean,
    clientMsgId: string | undefined,
    signal?: AbortSignal,
  ): Promise<{ turn_id: ID; item_id: ID }> {
    const turnSeq = this.engine.allocateTurnSeq(rec.id);
    const turnId = `turn_${turnSeq}_${randomUUID().slice(0, 8)}`;
    const userItemId = `usr_${turnId}_0`;
    const toolItemId = `bash_${turnId}_1`;
    const now = new Date().toISOString();

    rec.activeTurn = {
      turnId,
      pendingUserEchoCount: 0,
      textItemsByIndex: new Map(),
      thinkingItemsByIndex: new Map(),
      toolItemsByCallId: new Map([[toolItemId, toolItemId]]),
      aborted: false,
    };
    rec.running = true;
    rec.activeBashToolItemId = { turnId, itemId: toolItemId, output: "" };
    this.syncSessionHeader(rec);

    this.engine.upsertTurn(rec.id, {
      id: turnId,
      seq: turnSeq,
      status: "running",
      started_at: now,
      items: [
        {
          id: userItemId,
          seq: 0,
          type: "user",
          ...(clientMsgId ? { client_msg_id: clientMsgId } : {}),
          parts: [{ type: "text", text: `${excludeFromContext ? "!!" : "!"}${command}` }],
        },
        {
          id: toolItemId,
          seq: 1,
          type: "tool",
          title: `! ${command}`,
          kind: "execute",
          status: "in_progress",
          input: { command, ...(excludeFromContext ? { excludeFromContext: true } : {}) },
          ext: { "pi/user_bash": true },
        },
      ],
    });

    // Execute bash in background so `send` returns immediately (non-blocking AAP invariant!)
    void worker
      .command<PiRpcBashResult>("bash", { command, excludeFromContext }, { timeoutMs: 0, signal })
      .then(
        (res) => {
          rec.activeBashToolItemId = undefined;
          this.pendingDeltas.delete(this.deltaKey(rec.id, turnId, toolItemId));
          const failed = res.cancelled || (typeof res.exitCode === "number" && res.exitCode !== 0);
          this.engine.upsertItem(rec.id, turnId, {
            id: toolItemId,
            seq: 1,
            type: "tool",
            title: `! ${command}`,
            kind: "execute",
            status: failed ? "failed" : "completed",
            input: { command, ...(excludeFromContext ? { excludeFromContext: true } : {}) },
            output: {
              output: res.output,
              ...(typeof res.exitCode === "number" ? { exit_code: res.exitCode } : {}),
              ...(res.cancelled ? { cancelled: true } : {}),
              ...(res.truncated ? { truncated: true } : {}),
            },
            ext: { "pi/user_bash": true },
          });
          this.finishForegroundTurn(rec, { aborted: res.cancelled });
        },
        (err) => {
          rec.activeBashToolItemId = undefined;
          const msg = err instanceof Error ? err.message : String(err);
          this.engine.upsertItem(rec.id, turnId, {
            id: toolItemId,
            seq: 1,
            type: "tool",
            title: `! ${command}`,
            kind: "execute",
            status: "failed",
            input: { command },
            output: msg,
          });
          this.finishForegroundTurn(rec, { error: { code: "provider_error", message: msg, retryable: true } });
        },
      );

    return { turn_id: turnId, item_id: userItemId };
  }

  // ── AapHandler Implementation ──────────────────────────────────────────────────────────────────

  async getAgents(_params: Record<string, never>, _ctx: CallOptions): Promise<{ agents: AgentDescriptor[] }> {
    this.syncAgentDescriptor();
    return { agents: this.engine.getAgents() };
  }

  watchAgents(_params: Record<string, never>, ctx: CallOptions): AsyncIterable<AgentsWatchEvent> {
    return this.engine.watchAgents(ctx.signal);
  }

  async authenticate(
    _params: { agent?: string; method_id: string; input?: Record<string, string> },
    _ctx: CallOptions,
  ): Promise<AuthenticateResult> {
    this.syncAgentDescriptor();
    if (this.authInfo.status === "authenticated") {
      return {
        status: "authenticated",
        ...(this.authInfo.accountLabel ? { account_label: this.authInfo.accountLabel } : {}),
      };
    }
    return {
      status: "pending_external",
      instructions: "Run `pi auth login <provider>` or configure a model provider in Agent settings.",
    };
  }

  async inspectContext(params: InspectContextRequest, ctx: CallOptions): Promise<InspectContextResponse> {
    const cwd = params.cwd ? tryCanonicalizePath(params.cwd) : this.defaultCwd;
    if (!this.catalogProbed && !this.availableModels.length && !this.fallbackOptions?.length) {
      await this.ensureCatalogProbed(cwd, ctx.signal).catch(() => undefined);
    }

    const draft = params.draft_selections ?? {};
    const draftModel = typeof draft.model === "string" &&
      (this.resolveModel(draft.model) || this.fallbackOptions?.some(o => o.value === draft.model))
      ? draft.model : this.defaultModelKey ?? this.fallbackOptions?.[0]?.value;
    const draftThinking = isPiThinkingLevel(draft.thinking) ? draft.thinking : this.defaultThinkingLevel;
    const draftMode = isPiPermissionMode(draft.mode) ? draft.mode : "full-access";
    const draftAutoCompact = typeof draft.auto_compaction === "boolean" ? draft.auto_compaction : this.defaultAutoCompaction;

    const selections = this.buildSelections({
      modelKey: draftModel,
      thinkingLevel: draftThinking,
      mode: draftMode,
      autoCompaction: draftAutoCompact,
    });

    return {
      agent: {
        id: this.agentId,
        title: this.agentTitle,
        ...(this.piVersion ? { version: this.piVersion } : {}),
      },
      ...(params.cwd ? { cwd: params.cwd } : {}),
      capabilities: this.buildSessionCapabilities({ running: false, hasTurns: false, modelKey: draftModel }),
      selections,
      commands: structuredClone(this.catalogCommands),
    };
  }

  async getSessions(
    params: { agent?: string; cwd?: string; cursor?: string; limit?: number; summary_only?: boolean },
    _ctx: CallOptions,
  ): Promise<{ sessions: Session[]; next_cursor?: string }> {
    this.scanDiskSessions();
    const filterCwd = params.cwd ? tryCanonicalizePath(params.cwd) : undefined;
    return {
      sessions: this.engine.listSessions({
        agent: params.agent,
        cwd: filterCwd,
        limit: params.limit,
        ...(params.summary_only !== undefined ? { summaryOnly: params.summary_only } : {}),
      }),
    };
  }

  watchSessions(
    params: { agent?: string; cwd?: string; summary_only?: boolean },
    ctx: CallOptions,
  ): AsyncIterable<SessionsWatchEvent> {
    this.scanDiskSessions();
    return this.engine.watchSessions(
      {
        agent: params.agent,
        cwd: params.cwd ? tryCanonicalizePath(params.cwd) : undefined,
        ...(params.summary_only !== undefined ? { summaryOnly: params.summary_only } : {}),
      },
      ctx.signal,
    );
  }

  async getSession(params: { session_id: ID }, _ctx: CallOptions): Promise<{ session: Session }> {
    this.requireSession(params.session_id);
    return { session: this.engine.getSession(params.session_id) };
  }

  async createSession(params: CreateSessionRequest, ctx: CallOptions): Promise<CreateSessionResponse> {
    if (params.client_request_id) {
      const cached = this.recentCreateRequests.get(params.client_request_id);
      if (cached) return structuredClone(cached);
    }

    const cwd = params.cwd ? tryCanonicalizePath(params.cwd) : this.defaultCwd;
    const created = createEmptyPiSessionFile({
      cwd,
      agentDir: this.agentDir,
      title: params.title,
      env: this.env,
      explicitSessionDir: this.sessionDir,
    });

    const trust = inspectProjectTrust(cwd, this.agentDir);
    const initialMode = isPiPermissionMode(params.selections?.mode) ? params.selections.mode : "full-access";
    const initialModelKey =
      typeof params.selections?.model === "string" ? params.selections.model : this.defaultModelKey;
    const initialThinking = isPiThinkingLevel(params.selections?.thinking)
      ? params.selections.thinking
      : this.defaultThinkingLevel;
    const initialAutoCompaction =
      typeof params.selections?.auto_compaction === "boolean"
        ? params.selections.auto_compaction
        : this.defaultAutoCompaction;

    const stStat = statSync(created.filePath);
    const rec: PiSessionRecord = {
      id: created.sessionId,
      filePath: created.filePath,
      cwd,
      hydrated: true,
      hydrating: null,
      lastMtimeMs: stStat.mtimeMs,
      lastSize: stStat.size,
      running: false,
      compacting: false,
      modelKey: initialModelKey,
      thinkingLevel: initialThinking,
      restoreThinking: params.selections?.thinking !== undefined,
      restoreCompaction: params.selections?.auto_compaction !== undefined,
      mode: initialMode,
      autoCompaction: initialAutoCompaction,
      sessionTrustOverride: null,
      hasExplicitName: Boolean(params.title?.trim()),
      commands: [...this.catalogCommands],
      lastEntryIdByTurn: new Map(),
      firstEntryIdByTurn: new Map(),
      worker: null,
      workerStarting: null,
      workerUnsubs: [],
      idleTimer: null,
      activeTurn: null,
      pendingInteractions: new Map(),
    };
    this.sessions.set(rec.id, rec);

    this.engine.registerSession(
      {
        id: rec.id,
        agent: {
          id: this.agentId,
          title: this.agentTitle,
          ...(this.piVersion ? { version: this.piVersion } : {}),
        },
        native_session_id: rec.id,
        title: params.title?.trim() || "Untitled session",
        cwd,
        status: "idle",
        turn_count: 0,
        created_at: created.createdAt,
        updated_at: created.createdAt,
        capabilities: this.buildSessionCapabilities({ running: false, hasTurns: false, modelKey: rec.modelKey }),
        selections: this.buildSelections({
          modelKey: rec.modelKey,
          thinkingLevel: rec.thinkingLevel,
          mode: rec.mode,
          autoCompaction: rec.autoCompaction,
        }),
        commands: rec.commands,
        actions: buildSessionActions(trust.hasProtectedResources, trust.effectiveTrusted),
        ext: {
          "pi/session_file": created.filePath,
          "pi/project_trusted": trust.effectiveTrusted,
          "pi/mode": rec.mode,
        },
      },
      { epoch: `ep_${rec.id}_1`, load: { state: "ready" } },
    );
    this.syncProjectTrustInteraction(rec);

    if (params.selections && Object.keys(params.selections).length > 0) {
      await this.setSelections({ session_id: rec.id, values: params.selections }, ctx);
    }

    let sendResult: SendResult | undefined;
    if (params.initial_send) {
      sendResult = await this.send(
        {
          session_id: rec.id,
          client_msg_id: params.initial_send.client_msg_id,
          parts: params.initial_send.parts,
          command: params.initial_send.command,
          delivery: params.initial_send.delivery,
        },
        ctx,
      );
    }

    const response: CreateSessionResponse = {
      session: this.engine.getSession(rec.id),
      ...(sendResult ? { send_result: sendResult } : {}),
    };
    if (params.client_request_id) {
      if (this.recentCreateRequests.size >= 128) {
        const oldest = this.recentCreateRequests.keys().next().value;
        if (oldest) this.recentCreateRequests.delete(oldest);
      }
      this.recentCreateRequests.set(params.client_request_id, structuredClone(response));
    }
    return response;
  }

  async renameSession(params: { session_id: ID; title: string }, ctx: CallOptions): Promise<{ session: Session }> {
    const rec = this.requireSession(params.session_id);
    const trimmed = params.title.trim();
    if (!trimmed) throw new AapError("invalid_argument", "Session title cannot be empty");

    if (rec.worker && !rec.worker.closed) {
      await rec.worker.command("set_session_name", { name: trimmed }, { signal: ctx.signal });
    } else {
      appendPiSessionName(rec.filePath, trimmed);
    }
    try {
      const st = statSync(rec.filePath);
      rec.lastMtimeMs = st.mtimeMs;
      rec.lastSize = st.size;
    } catch {
      // ignore
    }
    rec.hasExplicitName = true;
    const updated = this.engine.updateSession(rec.id, (cur) => ({
      ...cur,
      title: trimmed,
      updated_at: new Date().toISOString(),
    }));
    return { session: updated };
  }

  async deleteSession(params: { session_id: ID }, _ctx: CallOptions): Promise<{ ok: true }> {
    const rec = this.requireSession(params.session_id);
    if (rec.running) {
      throw new AapError("busy", "Interrupt or wait for the running turn to finish before deleting");
    }
    await this.closeSessionWorker(rec);
    deletePiSessionFile(rec.filePath);
    this.sessions.delete(rec.id);
    this.engine.deleteSession(rec.id);
    return { ok: true };
  }

  async forkSession(
    params: { session_id: ID; upto_turn_id?: ID; title?: string },
    _ctx: CallOptions,
  ): Promise<{ session: Session }> {
    const rec = await this.ensureHydrated(params.session_id);
    if (rec.running) {
      throw new AapError("busy", "Wait for the running turn to finish before forking");
    }

    let uptoEntryId: string | undefined;
    if (params.upto_turn_id) {
      if (!this.engine.getTurn(rec.id, params.upto_turn_id)) {
        throw new AapError("not_found", `Turn not found: ${params.upto_turn_id}`);
      }
      uptoEntryId = rec.lastEntryIdByTurn.get(params.upto_turn_id);
      if (!uptoEntryId) {
        throw new AapError("invalid_argument", "This turn cannot be used as a fork point");
      }
    }

    const sourceSession = this.engine.getSession(rec.id);
    const title = params.title?.trim() || `${sourceSession.title} (Fork)`;
    const forked = forkPiSessionFile({
      sourceFilePath: rec.filePath,
      ...(uptoEntryId !== undefined ? { uptoEntryId } : {}),
      title,
      agentDir: this.agentDir,
      env: this.env,
      explicitSessionDir: this.sessionDir,
    });

    const parsed = parsePiSessionFile(forked.filePath, {
      knownContextWindow: (p, m) => this.knownContextWindow(p, m),
    });
    const trust = inspectProjectTrust(forked.cwd, this.agentDir);

    const nextRec: PiSessionRecord = {
      id: forked.sessionId,
      filePath: forked.filePath,
      cwd: forked.cwd,
      hydrated: Boolean(parsed),
      hydrating: null,
      branched: !!parsed && parsed.activePath.length !== parsed.entries.length,
      lastMtimeMs: parsed?.meta.mtimeMs ?? Date.now(),
      lastSize: parsed?.meta.size ?? 0,
      running: false,
      compacting: false,
      modelKey: rec.modelKey,
      thinkingLevel: rec.thinkingLevel,
      restoreThinking: rec.restoreThinking,
      restoreCompaction: rec.restoreCompaction,
      mode: rec.mode,
      autoCompaction: rec.autoCompaction,
      sessionTrustOverride: rec.sessionTrustOverride,
      hasExplicitName: true,
      commands: [...rec.commands],
      lastEntryIdByTurn: parsed?.lastEntryIdByTurn ?? new Map(),
      firstEntryIdByTurn: parsed?.firstEntryIdByTurn ?? new Map(),
      worker: null,
      workerStarting: null,
      workerUnsubs: [],
      idleTimer: null,
      activeTurn: null,
      pendingInteractions: new Map(),
    };
    this.sessions.set(nextRec.id, nextRec);

    const registered = this.engine.registerSession(
      {
        ...sourceSession,
        id: nextRec.id,
        native_session_id: nextRec.id,
        title,
        status: "idle",
        created_at: forked.createdAt,
        updated_at: forked.createdAt,
        capabilities: this.buildSessionCapabilities({
          running: false,
          hasTurns: (parsed?.turns.length ?? 0) > 0,
          modelKey: nextRec.modelKey,
        }),
        actions: buildSessionActions(trust.hasProtectedResources, nextRec.sessionTrustOverride ?? trust.effectiveTrusted),
        usage: parsed?.usage,
        forked_from: {
          session_id: rec.id,
          ...(params.upto_turn_id ? { turn_id: params.upto_turn_id } : {}),
        },
        ext: {
          "pi/session_file": forked.filePath,
          "pi/project_trusted": nextRec.sessionTrustOverride ?? trust.effectiveTrusted,
          "pi/mode": nextRec.mode,
        },
      },
      { epoch: `ep_${nextRec.id}_1`, load: { state: "ready" } },
    );
    if (parsed) {
      this.engine.resetTimelineEpoch(nextRec.id, parsed.turns);
    }
    return { session: registered };
  }

  async rewindSession(
    params: { session_id: ID; after_turn_id: ID | null; mode?: "conversation" | "files" | "both" },
    _ctx: CallOptions,
  ): Promise<{ epoch: string }> {
    const rec = await this.ensureHydrated(params.session_id);
    if (rec.running) {
      throw new AapError("busy", "Interrupt or wait for the running turn to finish before rewinding");
    }
    if (params.mode === "files") {
      throw new AapError("unsupported_capability", "Pi does not maintain automatic file checkpoints for file-only rewind");
    }

    const turns = this.engine.getTurns(rec.id);
    const keepIdx =
      params.after_turn_id === null ? -1 : turns.findIndex((t) => t.id === params.after_turn_id);
    if (params.after_turn_id !== null && keepIdx === -1) {
      throw new AapError("not_found", `Turn not found: ${params.after_turn_id}`);
    }
    if (keepIdx === turns.length - 1) {
      return { epoch: this.engine.getEpoch(rec.id) };
    }

    let targetEntryId: string | null = null;
    if (keepIdx >= 0) {
      const keepTurn = turns[keepIdx]!;
      targetEntryId = rec.lastEntryIdByTurn.get(keepTurn.id) ?? null;
      if (!targetEntryId) {
        throw new AapError("invalid_argument", "This turn cannot be used as a rewind point");
      }
    }

    // Close idle worker first so disk append + fresh open loads the exact new tree leaf cleanly.
    await this.closeSessionWorker(rec);
    appendPiRewindMarker(rec.filePath, targetEntryId);

    const parsed = parsePiSessionFile(rec.filePath, {
      knownContextWindow: (p, m) => this.knownContextWindow(p, m),
    });
    const nextTurns = parsed?.turns ?? turns.slice(0, keepIdx + 1);
    if (parsed) {
      rec.branched = parsed.activePath.length !== parsed.entries.length;
      rec.lastMtimeMs = parsed.meta.mtimeMs;
      rec.lastSize = parsed.meta.size;
      rec.lastEntryIdByTurn = parsed.lastEntryIdByTurn;
      rec.firstEntryIdByTurn = parsed.firstEntryIdByTurn;
    }

    // Clean up slots anchored to dropped turns
    const droppedIds = new Set(turns.slice(keepIdx + 1).map((t) => t.id));
    for (const slot of this.engine.getSnapshot(rec.id, 0).slots) {
      if (slot.parent_turn_id && droppedIds.has(slot.parent_turn_id)) {
        this.engine.deleteSlot(rec.id, slot.id);
      }
    }

    if (keepIdx === -1) {
      rec.restoreThinking = true;
      rec.restoreCompaction = true;
    }
    const epoch = this.engine.resetTimelineEpoch(rec.id, nextTurns);
    this.syncSessionHeader(rec, {
      usage: keepIdx === -1 ? undefined : parsed?.usage,
      updatedAt: new Date().toISOString(),
    });
    return { epoch };
  }

  async runSessionAction(
    params: { session_id: ID; action_id: string; input?: string },
    ctx: CallOptions,
  ): Promise<RunSessionActionResponse> {
    const rec = this.requireSession(params.session_id);

    if (params.action_id === "reload") {
      if (rec.running) {
        throw new AapError("busy", "Wait for the running turn to finish before reloading");
      }
      await this.closeSessionWorker(rec);
      rec.hydrated = false;
      await this.ensureHydrated(rec.id);
      return { session: this.engine.getSession(rec.id), notice: "Session reloaded" };
    }

    if (params.action_id === "compact") {
      const res = await this.runCommand(
        { session_id: rec.id, command_id: "compact", ...(params.input ? { args: params.input } : {}) },
        ctx,
      );
      return { session: this.engine.getSession(rec.id), ...(res.notice ? { notice: res.notice } : {}) };
    }

    if (params.action_id === "export_html") {
      const res = await this.runCommand({ session_id: rec.id, command_id: "export" }, ctx);
      return { session: this.engine.getSession(rec.id), ...(res.notice ? { notice: res.notice } : {}) };
    }

    if (params.action_id === "trust_project" || params.action_id === "untrust_project") {
      const decision = params.action_id === "trust_project";
      saveProjectTrustDecision(rec.cwd, this.agentDir, decision);
      rec.sessionTrustOverride = null;
      this.syncProjectTrustInteraction(rec);
      if (!rec.running && rec.worker) {
        await this.closeSessionWorker(rec);
      }
      this.syncSessionHeader(rec);
      return {
        session: this.engine.getSession(rec.id),
        notice: decision
          ? "Project trusted. Pi will load project-local settings, extensions, MCP servers, and skills."
          : "Project trust revoked. Pi will skip project-local resources for this folder.",
      };
    }

    throw new AapError("unsupported_capability", `Unknown Pi session action: ${params.action_id}`);
  }

  async getSnapshot(
    params: { session_id: ID; max_turns?: number; include_commands?: boolean; slot_kinds?: SlotKind[] },
    _ctx: CallOptions,
  ): Promise<Snapshot> {
    await this.ensureHydrated(params.session_id);
    this.flushPendingDeltas(params.session_id);
    return this.engine.getSnapshot(params.session_id, params.max_turns, {
      ...(params.include_commands !== undefined ? { includeCommands: params.include_commands } : {}),
      ...(params.slot_kinds !== undefined ? { slotKinds: params.slot_kinds } : {}),
    });
  }

  async getTimeline(
    params: { session_id: ID; slot_id?: ID; epoch?: string; before_turn_seq?: number; max_turns: number },
    _ctx: CallOptions,
  ): Promise<TimelineSlice> {
    await this.ensureHydrated(params.session_id);
    this.flushPendingDeltas(params.session_id, params.slot_id);
    return this.engine.getTimeline(params);
  }

  async *watchSession(
    params: { session_id: ID; max_turns?: number; include_commands?: boolean; slot_kinds?: SlotKind[] },
    ctx: CallOptions,
  ): AsyncIterable<WatchEvent> {
    await this.ensureHydrated(params.session_id);
    this.flushPendingDeltas(params.session_id);
    yield* this.engine.watchSession(params.session_id, params.max_turns, ctx.signal, {
      ...(params.include_commands !== undefined ? { includeCommands: params.include_commands } : {}),
      ...(params.slot_kinds !== undefined ? { slotKinds: params.slot_kinds } : {}),
    });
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
      throw new AapError("unsupported_capability", "Direct send to child slot is not supported by Pi");
    }
    const rec = await this.ensureHydrated(params.session_id);
    return this.engine.deduplicateSend(rec.id, params.client_msg_id, async () => {
      const delivery = params.delivery ?? "auto";

      if (!rec.running) {
        if (delivery === "queue") {
          const queueId = `q_${randomUUID()}`;
          const nextQueue: QueuedMessage = {
            id: queueId,
            client_msg_id: params.client_msg_id,
            parts: params.parts,
            ...(params.command ? { command: params.command } : {}),
            created_at: new Date().toISOString(),
          };
          this.engine.setQueued(rec.id, [...this.engine.getQueued(rec.id), nextQueue]);
          void this.drainQueue(rec);
          return { outcome: "queued", queue_id: queueId };
        }
        const started = await this.dispatchForegroundPrompt(rec, params, ctx.signal);
        return { outcome: "started", ...started };
      }

      if (delivery === "steer") {
        if (!rec.activeTurn) {
          throw new AapError("invalid_argument", "No active turn to steer");
        }
        const worker = await this.ensureWorker(rec, ctx.signal);
        const { message, images } = formatPartsToPiPrompt(params.parts, params.command);
        rec.activeTurn.pendingUserEchoCount += 1;
        try {
          await worker.command(
            "steer",
            { message, ...(images.length > 0 ? { images } : {}) },
            { signal: ctx.signal },
          );
        } catch (err) {
          rec.activeTurn.pendingUserEchoCount = Math.max(0, rec.activeTurn.pendingUserEchoCount - 1);
          throw err;
        }
        this.flushPendingDeltas(rec.id);
        const seq = this.engine.allocateItemSeq(rec.id, rec.activeTurn.turnId);
        const steerItemId = `usr_steer_${rec.activeTurn.turnId}_${seq}`;
        this.engine.upsertItem(rec.id, rec.activeTurn.turnId, {
          id: steerItemId,
          seq,
          type: "user",
          client_msg_id: params.client_msg_id,
          ...(params.command ? { command: params.command } : {}),
          parts: params.parts,
        });
        return { outcome: "steered", turn_id: rec.activeTurn.turnId, item_id: steerItemId };
      }

      // Queue while running
      const queueId = `q_${randomUUID()}`;
      const nextQueue: QueuedMessage = {
        id: queueId,
        client_msg_id: params.client_msg_id,
        parts: params.parts,
        ...(params.command ? { command: params.command } : {}),
        created_at: new Date().toISOString(),
      };
      this.engine.setQueued(rec.id, [...this.engine.getQueued(rec.id), nextQueue]);
      return { outcome: "queued", queue_id: queueId };
    });
  }

  async cancelQueued(params: { session_id: ID; queue_id: ID }, _ctx: CallOptions): Promise<{ ok: true }> {
    const rec = this.requireSession(params.session_id);
    const current = this.engine.getQueued(rec.id);
    const filtered = current.filter((q) => q.id !== params.queue_id);
    if (filtered.length === current.length) {
      throw new AapError("not_found", `Queued message not found: ${params.queue_id}`);
    }
    this.engine.setQueued(rec.id, filtered);
    return { ok: true };
  }

  async promoteQueued(
    params: { session_id: ID; queue_id: ID; mode: "steer" | "interrupt_and_send" },
    ctx: CallOptions,
  ): Promise<SendResult> {
    const rec = await this.ensureHydrated(params.session_id);
    const current = this.engine.getQueued(rec.id);
    const target = current.find((q) => q.id === params.queue_id);
    if (!target) throw new AapError("not_found", `Queued message not found: ${params.queue_id}`);
    this.engine.setQueued(
      rec.id,
      current.filter((q) => q.id !== params.queue_id),
    );

    if (params.mode === "steer") {
      return this.send(
        {
          session_id: rec.id,
          client_msg_id: target.client_msg_id ?? `promote_${target.id}`,
          parts: target.parts,
          command: target.command,
          delivery: "steer",
        },
        ctx,
      );
    }

    await this.interrupt({ session_id: rec.id }, ctx);
    const started = await this.dispatchForegroundPrompt(
      rec,
      {
        client_msg_id: target.client_msg_id,
        parts: target.parts,
        command: target.command,
      },
      ctx.signal,
    );
    return { outcome: "started", ...started };
  }

  async interrupt(params: { session_id: ID; slot_id?: ID }, ctx: CallOptions): Promise<{ ok: true }> {
    const rec = this.requireSession(params.session_id);
    this.flushPendingDeltas(rec.id);
    if (rec.worker && !rec.worker.closed) {
      await rec.worker.command("clear_queue", {}, { timeoutMs: 2_000, signal: ctx.signal }).catch(() => undefined);
      await rec.worker.command("abort_retry", {}, { timeoutMs: 2_000, signal: ctx.signal }).catch(() => undefined);
      if (rec.activeBashToolItemId) {
        await rec.worker.command("abort_bash", {}, { timeoutMs: 2_000, signal: ctx.signal }).catch(() => undefined);
      }
      await rec.worker.command("abort", {}, { timeoutMs: 5_000, signal: ctx.signal }).catch(() => undefined);
    }
    if (rec.running) {
      this.finishForegroundTurn(rec, { aborted: true });
    }
    return { ok: true };
  }

  async setSelections(
    params: { session_id: ID; values: Record<string, SelectionValue> },
    ctx: CallOptions,
  ): Promise<{ selections: Selection[] }> {
    const rec = await this.ensureHydrated(params.session_id);
    if (rec.workerStarting) await rec.workerStarting;

    // Apply `model` first so thinking levels cascade cleanly
    const entries = Object.entries(params.values).sort(([a], [b]) => (a === "model" ? -1 : b === "model" ? 1 : 0));

    for (const [selId, val] of entries) {
      if (selId === "model") {
        if (typeof val !== "string") throw new AapError("invalid_argument", "Model selection must be a string");
        if (!splitModelKey(val)) throw new AapError("invalid_argument", `Invalid Pi model key (expected provider/id): ${val}`);
        const worker = await this.ensureWorker(rec, ctx.signal);
        if (rec.modelKey !== val) {
          rec.modelKey = await this.selectWorkerModel(worker, val, ctx.signal);
          const levels = await this.readLevels(worker, rec.modelKey, ctx.signal);
          const state = await worker.command<PiRpcSessionState>("get_state", {}, { signal: ctx.signal });
          const active = state.thinkingLevel ?? rec.thinkingLevel;
          rec.thinkingLevel = levels.includes(active) ? active : levels[0]!;
        }
        continue;
      }

      if (selId === "thinking") {
        const levelsKnown = (rec.modelKey && this.levelsByModel.has(rec.modelKey)) ||
          this.resolveModel(rec.modelKey)?.reasoning === false;
        if (!isPiThinkingLevel(val) || (levelsKnown && !this.levelsFor(rec.modelKey).includes(val))) {
          throw new AapError("invalid_argument", `Unsupported thinking level: ${String(val)}`);
        }
        if (rec.worker && !rec.worker.closed && rec.thinkingLevel !== val) {
          await rec.worker.command("set_thinking_level", { level: val }, { signal: ctx.signal });
        }
        rec.thinkingLevel = val;
        rec.restoreThinking = true;
        continue;
      }

      if (selId === "mode") {
        if (!isPiPermissionMode(val)) {
          throw new AapError("invalid_argument", `Unsupported Pi mode: ${String(val)}`);
        }
        rec.mode = val;
        if (rec.worker && !rec.worker.closed && !this.disableAaExtension) {
          await rec.worker
            .command("prompt", { message: `/__aa_set_mode ${val}` }, { signal: ctx.signal })
            .catch(() => undefined);
        }
        continue;
      }

      if (selId === "auto_compaction") {
        if (typeof val !== "boolean") {
          throw new AapError("invalid_argument", "auto_compaction must be a boolean");
        }
        if (rec.worker && !rec.worker.closed && rec.autoCompaction !== val) {
          await rec.worker.command("set_auto_compaction", { enabled: val }, { signal: ctx.signal });
        }
        rec.autoCompaction = val;
        rec.restoreCompaction = true;
        continue;
      }

      throw new AapError("invalid_argument", `Unknown Pi selection ID: ${selId}`);
    }

    this.syncSessionHeader(rec);
    this.scheduleWorkerIdleEviction(rec);
    return { selections: this.engine.getSession(rec.id).selections };
  }

  async runCommand(
    params: { session_id: ID; command_id: string; args?: string },
    ctx: CallOptions,
  ): Promise<{ notice?: string }> {
    const rec = await this.ensureHydrated(params.session_id);
    const cmdId = normalizeCommandName(params.command_id).toLowerCase();

    if (cmdId === "reload") {
      const res = await this.runSessionAction({ session_id: rec.id, action_id: "reload" }, ctx);
      return res.notice ? { notice: res.notice } : {};
    }

    if (rec.running) {
      throw new AapError("busy", "A turn is running; wait for it to finish before running a command");
    }

    const worker = await this.ensureWorker(rec, ctx.signal);

    if (cmdId === "compact") {
      if (this.engine.getTurns(rec.id).length === 0) {
        return { notice: "Nothing to compact: the conversation has no messages yet." };
      }
      const instructions = params.args?.trim();
      let result: PiRpcCompactionResult;
      try {
        result = await worker.command<PiRpcCompactionResult>(
          "compact",
          instructions ? { customInstructions: instructions } : {},
          { timeoutMs: 120_000, signal: ctx.signal },
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/nothing to compact|session too small|already compacted/iu.test(msg)) {
          this.scheduleWorkerIdleEviction(rec);
          return { notice: msg };
        }
        if (/compaction cancelled|aborted/iu.test(msg)) {
          throw new AapError("cancelled", msg, { retryable: false, cause: err });
        }
        if (/no model selected|model.*not found/iu.test(msg)) {
          throw new AapError("invalid_argument", msg, { retryable: false, cause: err });
        }
        throw err;
      }
      await this.refreshSessionStats(rec);
      this.scheduleWorkerIdleEviction(rec);
      const before = typeof result?.tokensBefore === "number" ? `${Math.round(result.tokensBefore)} tokens` : "";
      const after =
        typeof result?.estimatedTokensAfter === "number" ? ` → ~${Math.round(result.estimatedTokensAfter)} tokens` : "";
      return { notice: before ? `Context compacted (${before}${after}).` : "Context compacted." };
    }

    if (cmdId === "bash") {
      const cmd = params.args?.trim();
      if (!cmd) throw new AapError("invalid_argument", "Usage: /bash <command>");
      await this.dispatchBashTurn(rec, worker, cmd, false, undefined, ctx.signal);
      return {};
    }

    if (cmdId === "stats") {
      if (rec.branched) {
        const usage = this.engine.getSession(rec.id).usage;
        this.scheduleWorkerIdleEviction(rec);
        const tokens = (usage?.input_tokens ?? 0) + (usage?.output_tokens ?? 0);
        return { notice: tokens ? `Session stats: ${tokens.toLocaleString()} tokens` : "No usage recorded yet." };
      }
      const stats = await worker.command<PiRpcSessionStats>("get_session_stats", {}, { signal: ctx.signal });
      const usage = this.usageFromStats(stats, rec.modelKey);
      if (usage) this.engine.updateSession(rec.id, (cur) => ({ ...cur, usage }));
      this.scheduleWorkerIdleEviction(rec);
      const parts: string[] = [];
      if (stats.tokens?.total !== undefined) parts.push(`${stats.tokens.total.toLocaleString()} tokens`);
      if (typeof stats.cost === "number") parts.push(`$${stats.cost.toFixed(4)}`);
      if (typeof stats.contextUsage?.percent === "number") {
        parts.push(`${Math.round(stats.contextUsage.percent)}% context`);
      }
      return { notice: parts.length > 0 ? `Session stats: ${parts.join(" · ")}` : "No usage recorded yet." };
    }

    if (cmdId === "export") {
      const outputPath = params.args?.trim();
      const res = await worker.command<{ path: string }>(
        "export_html",
        outputPath ? { outputPath } : {},
        { signal: ctx.signal },
      );
      this.scheduleWorkerIdleEviction(rec);
      return { notice: `Exported session to ${res.path}` };
    }

    // Any other discovered command executes via turn prompt
    await this.dispatchForegroundPrompt(
      rec,
      {
        parts: [],
        command: { id: cmdId, name: cmdId, ...(params.args?.trim() ? { args: params.args.trim() } : {}) },
      },
      ctx.signal,
    );
    return {};
  }

  async interact(
    params: { session_id: ID; interaction_id: ID; action_id: string; input?: unknown },
    _ctx: CallOptions,
  ): Promise<{ resolved: boolean }> {
    const rec = this.requireSession(params.session_id);
    const pending = rec.pendingInteractions.get(params.interaction_id);

    // First-responder wins via engine.closeInteraction (throws `interaction_closed` on concurrent responder)
    this.engine.closeInteraction(rec.id, params.interaction_id);
    if (!pending) return { resolved: true };
    rec.pendingInteractions.delete(params.interaction_id);

    if (pending.kind === "project_trust") {
      if (params.action_id === "trust_always") {
        saveProjectTrustDecision(rec.cwd, this.agentDir, true);
        rec.sessionTrustOverride = null;
      } else if (params.action_id === "trust_once") {
        rec.sessionTrustOverride = true;
      } else if (params.action_id === "deny_always") {
        saveProjectTrustDecision(rec.cwd, this.agentDir, false);
        rec.sessionTrustOverride = null;
      }
      if (!rec.running && rec.worker) {
        await this.closeSessionWorker(rec);
      }
      this.syncSessionHeader(rec);
      return { resolved: true };
    }

    if (pending.kind === "permission") {
      const value =
        params.action_id === "allow_once" || params.action_id === "allow_tool"
          ? params.action_id
          : "deny";
      pending.resolveWorker?.({ value });
      return { resolved: true };
    }

    if (pending.kind === "plan_review") {
      if (params.action_id === "approve") {
        pending.resolveWorker?.({ value: "approve" });
      } else if (params.action_id === "revise") {
        const feedback = typeof params.input === "string" ? params.input.trim() : "";
        pending.resolveWorker?.({ value: `revise\n${feedback}` });
      } else {
        pending.resolveWorker?.({ cancelled: true });
      }
      return { resolved: true };
    }

    if (pending.kind === "confirm") {
      if (params.action_id === "confirm") {
        pending.resolveWorker?.({ confirmed: true });
      } else {
        pending.resolveWorker?.({ cancelled: true });
      }
      return { resolved: true };
    }

    if (pending.kind === "select") {
      if (params.action_id.startsWith("opt_")) {
        const idx = Number(params.action_id.slice(4));
        const selected = pending.options?.[idx];
        if (selected !== undefined) {
          pending.resolveWorker?.({ value: selected });
          return { resolved: true };
        }
      }
      pending.resolveWorker?.({ cancelled: true });
      return { resolved: true };
    }

    // `input` / `editor`
    if (params.action_id === "submit") {
      pending.resolveWorker?.({ value: typeof params.input === "string" ? params.input : "" });
    } else {
      pending.resolveWorker?.({ cancelled: true });
    }
    return { resolved: true };
  }

  async getCommands(params: { session_id: ID }, _ctx: CallOptions): Promise<{ commands: Command[] }> {
    await this.ensureHydrated(params.session_id);
    return { commands: this.engine.getCommands(params.session_id) };
  }

  async getSlots(params: { session_id: ID; kinds?: SlotKind[] }, _ctx: CallOptions): Promise<{ slots: SlotSummary[] }> {
    await this.ensureHydrated(params.session_id);
    return { slots: this.engine.getSlots(params.session_id, params.kinds) };
  }

  async *watchSlots(
    params: { session_id: ID; kinds?: SlotKind[] },
    ctx: CallOptions,
  ): AsyncIterable<SlotsWatchEvent> {
    await this.ensureHydrated(params.session_id);
    yield* this.engine.watchSlots(params.session_id, params.kinds, ctx.signal);
  }

  async getSlot(params: { session_id: ID; slot_id: ID; max_turns?: number }, _ctx: CallOptions): Promise<SlotSnapshot> {
    await this.ensureHydrated(params.session_id);
    this.flushPendingDeltas(params.session_id, params.slot_id);
    return this.engine.getSlotSnapshot(params.session_id, params.slot_id, params.max_turns);
  }

  async *watchSlot(
    params: { session_id: ID; slot_id: ID; max_turns?: number },
    ctx: CallOptions,
  ): AsyncIterable<SlotWatchEvent> {
    await this.ensureHydrated(params.session_id);
    this.flushPendingDeltas(params.session_id, params.slot_id);
    yield* this.engine.watchSlot(params.session_id, params.slot_id, params.max_turns, ctx.signal);
  }

  async close(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.flushPendingDeltas();
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    await Promise.all([...this.sessions.values()].map((rec) => this.closeSessionWorker(rec)));
    this.onExit?.("closed");
  }
}
