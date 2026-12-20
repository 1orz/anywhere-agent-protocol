/**
 * Zero-process Pi JSONL session store:
 * - Discovers and indexes `~/.pi/agent/sessions/--<cwd>--/*.jsonl` (plus custom `sessionDir`)
 * - Reconstructs v1/v2/v3 entry trees, active branches, full pre-compaction visible timelines,
 *   structured tool diffs/locations, bash executions, branch summaries, custom messages, and usage
 * - Performs native atomic mutations on Pi's JSONL files without requiring a running worker:
 *   rename (`session_info`), delete, inclusive turn fork (`createBranchedSession`-compatible),
 *   and non-destructive tree rewind (`custom: aa:rewind` anchor preserving abandoned branches).
 */

import { randomBytes, randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import type {
  ContentPart,
  TimelineItem,
  ToolItem,
  ToolKind,
  Turn,
  UsageSummary,
} from "@anywhere-labs/aap";

type NoticeTimelineItem = Extract<TimelineItem, { type: "notice" }>;
import { parseUnifiedGitPatchToDiffs, resolveSessionTitle } from "@anywhere-labs/aap/adapters";

import type {
  PiAgentMessage,
  PiBranchSummaryEntry,
  PiCompactionEntry,
  PiContentBlock,
  PiCustomEntry,
  PiCustomMessageEntry,
  PiLabelEntry,
  PiModelChangeEntry,
  PiSessionEntry,
  PiSessionHeader,
  PiSessionInfoEntry,
  PiSessionMessageEntry,
  PiThinkingLevelChangeEntry,
  PiUsage,
  PiUsageEntry,
} from "./types.js";

export const PI_CURRENT_SESSION_VERSION = 3;
export const AA_REWIND_CUSTOM_TYPE = "aa:rewind";

export interface PiSessionFileMeta {
  sessionId: string;
  filePath: string;
  cwd: string;
  title: string;
  hasExplicitName: boolean;
  createdAt: string;
  updatedAt: string;
  mtimeMs: number;
  size: number;
  parentSession?: string;
  modelProvider?: string;
  modelId?: string;
  thinkingLevel?: string;
  turnCount: number;
}

export interface PiParsedSession {
  meta: PiSessionFileMeta;
  header: PiSessionHeader;
  entries: PiSessionEntry[];
  activePath: PiSessionEntry[];
  leafId: string | null;
  turns: Turn[];
  usage?: UsageSummary;
  /** Maps AAP `turn.id` -> last Pi entry ID belonging to that turn (used for fork/rewind). */
  lastEntryIdByTurn: Map<string, string>;
  /** Maps AAP `turn.id` -> first Pi entry ID belonging to that turn. */
  firstEntryIdByTurn: Map<string, string>;
}

function stripBom(raw: string): string {
  return raw.replace(/^\uFEFF/u, "");
}

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function generateEntryId(existingIds: Set<string>): string {
  for (let i = 0; i < 64; i += 1) {
    const id = randomBytes(4).toString("hex");
    if (!existingIds.has(id)) return id;
  }
  return randomUUID();
}

export function tryCanonicalizePath(p: string): string {
  const resolved = path.resolve(p);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/** Matches Pi's exact `getDefaultSessionDirPath(cwd, agentDir)` encoding. */
export function encodePiSessionDirName(cwd: string): string {
  const resolved = path.resolve(cwd);
  return `--${resolved.replace(/^[/\\]/u, "").replace(/[/\\:]/gu, "-")}--`;
}

export function resolveDefaultSessionDirForCwd(cwd: string, agentDir: string): string {
  return path.join(agentDir, "sessions", encodePiSessionDirName(cwd));
}

export function resolveConfiguredSessionDir(
  agentDir: string,
  env: NodeJS.ProcessEnv = process.env,
  explicitSessionDir?: string,
): string | undefined {
  const raw = explicitSessionDir?.trim() || env.PI_CODING_AGENT_SESSION_DIR?.trim();
  if (raw) return expandHome(raw);
  try {
    const settingsPath = path.join(agentDir, "settings.json");
    if (existsSync(settingsPath)) {
      const parsed = JSON.parse(stripBom(readFileSync(settingsPath, "utf8"))) as Record<string, unknown>;
      if (typeof parsed.sessionDir === "string" && parsed.sessionDir.trim()) {
        return expandHome(parsed.sessionDir.trim());
      }
    }
  } catch {
    // ignore malformed settings.json
  }
  return undefined;
}

function expandHome(p: string, homeDir: string = os.homedir()): string {
  if (p === "~") return homeDir;
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(homeDir, p.slice(2));
  return path.resolve(p);
}

export function resolveSessionTargetDir(
  cwd: string,
  agentDir: string,
  env: NodeJS.ProcessEnv = process.env,
  explicitSessionDir?: string,
): string {
  const configured = resolveConfiguredSessionDir(agentDir, env, explicitSessionDir);
  if (configured) return configured;
  return resolveDefaultSessionDirForCwd(cwd, agentDir);
}

/** Collects all candidate `.jsonl` files under Pi's session roots (both flat and `--<cwd>--/` subdirs). */
export function collectPiSessionFiles(
  agentDir: string,
  env: NodeJS.ProcessEnv = process.env,
  explicitSessionDir?: string,
): string[] {
  const roots = new Set<string>();
  const configured = resolveConfiguredSessionDir(agentDir, env, explicitSessionDir);
  if (configured) roots.add(configured);
  roots.add(path.join(agentDir, "sessions"));

  const files: string[] = [];
  const seen = new Set<string>();

  const scanDir = (dir: string, depth: number): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isFile() && ent.name.endsWith(".jsonl")) {
        const canonical = tryCanonicalizePath(full);
        if (!seen.has(canonical)) {
          seen.add(canonical);
          files.push(full);
        }
      } else if (depth < 2 && (ent.isDirectory() || ent.isSymbolicLink())) {
        scanDir(full, depth + 1);
      }
    }
  };

  for (const root of roots) {
    if (existsSync(root)) scanDir(root, 0);
  }
  return files;
}

// ── Tool & content projection helpers ──────────────────────────────────────────────────────────────

export function mapPiToolKind(toolName: string): ToolKind {
  const lower = toolName.toLowerCase();
  if (lower === "read") return "read";
  if (lower === "edit") return "edit";
  if (lower === "write") return "write";
  if (lower === "delete" || lower === "remove") return "delete";
  if (lower === "bash" || lower === "powershell" || lower === "codemode") return "execute";
  if (lower === "grep" || lower === "find" || lower === "ls" || lower === "tool_search") return "search";
  if (lower.startsWith("mcp__")) return "mcp";
  if (lower.includes("fetch") || lower.includes("web")) return "fetch";
  return "other";
}

export function formatPiToolTitle(toolName: string, args: Record<string, unknown> | undefined): string {
  if (!args) return toolName;
  const lower = toolName.toLowerCase();
  const strArg = (key: string): string | undefined => {
    const v = args[key];
    return typeof v === "string" && v.trim() ? v.trim() : undefined;
  };
  if (lower === "bash" || lower === "powershell") {
    const cmd = strArg("command");
    if (cmd) {
      const oneLine = cmd.replace(/\s+/gu, " ");
      return oneLine.length > 96 ? `${oneLine.slice(0, 93)}...` : oneLine;
    }
  }
  if (lower === "read" || lower === "edit" || lower === "write" || lower === "ls") {
    const p = strArg("path");
    if (p) return `${toolName} ${p}`;
  }
  if (lower === "grep" || lower === "find") {
    const pattern = strArg("pattern");
    const p = strArg("path");
    if (pattern && p) return `${toolName} ${pattern} (${p})`;
    if (pattern) return `${toolName} ${pattern}`;
  }
  if (lower.startsWith("mcp__")) {
    const parts = toolName.split("__").filter(Boolean);
    if (parts.length >= 3) return `${parts[1]}.${parts.slice(2).join("__")}`;
  }
  return toolName;
}

function resolveToolFilePath(rawPath: unknown, cwd: string): string | undefined {
  if (typeof rawPath !== "string" || !rawPath.trim()) return undefined;
  const trimmed = rawPath.trim().replace(/^@/u, "");
  return path.isAbsolute(trimmed) ? trimmed : path.resolve(cwd, trimmed);
}

export function extractPiToolLocations(
  toolName: string,
  args: Record<string, unknown> | undefined,
  details: Record<string, unknown> | undefined,
  cwd: string,
): ToolItem["locations"] | undefined {
  const filePath = resolveToolFilePath(args?.path, cwd);
  if (!filePath) return undefined;
  const startLine =
    typeof details?.firstChangedLine === "number" && details.firstChangedLine > 0
      ? Math.trunc(details.firstChangedLine)
      : typeof args?.offset === "number" && args.offset > 0
        ? Math.trunc(args.offset)
        : undefined;
  const limit = typeof args?.limit === "number" && args.limit > 0 ? Math.trunc(args.limit) : undefined;
  const endLine = startLine !== undefined && limit !== undefined ? startLine + limit - 1 : undefined;
  if (toolName.toLowerCase() === "bash" || toolName.toLowerCase() === "powershell") return undefined;
  return [
    {
      path: filePath,
      ...(startLine !== undefined ? { start_line: startLine } : {}),
      ...(endLine !== undefined ? { end_line: endLine } : {}),
    },
  ];
}

export function extractPiToolDiffs(
  toolName: string,
  args: Record<string, unknown> | undefined,
  details: Record<string, unknown> | undefined,
  cwd: string,
): ToolItem["diffs"] | undefined {
  const lower = toolName.toLowerCase();
  const filePath = resolveToolFilePath(args?.path, cwd);

  if (lower === "edit") {
    if (typeof details?.patch === "string" && details.patch.trim()) {
      const parsed = parseUnifiedGitPatchToDiffs(details.patch, filePath ? [{ path: filePath }] : undefined);
      if (parsed.length > 0) {
        return parsed.map((d) => ({
          ...d,
          path: filePath ?? d.path,
        }));
      }
    }
    if (filePath && Array.isArray(args?.edits)) {
      const diffs: NonNullable<ToolItem["diffs"]> = [];
      for (const e of args.edits) {
        if (isRec(e) && typeof e.newText === "string") {
          diffs.push({
            path: filePath,
            ...(typeof e.oldText === "string" ? { old_text: e.oldText } : {}),
            new_text: e.newText,
          });
        }
      }
      if (diffs.length > 0) return diffs;
    }
    if (filePath && typeof args?.newText === "string") {
      return [
        {
          path: filePath,
          ...(typeof args.oldText === "string" ? { old_text: args.oldText } : {}),
          new_text: args.newText,
        },
      ];
    }
  }

  if (lower === "write" && filePath && typeof args?.content === "string") {
    return [{ path: filePath, new_text: args.content }];
  }

  return undefined;
}

export function extractPiContentText(content: string | PiContentBlock[] | undefined): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const chunks: string[] = [];
  for (const block of content) {
    if (block.type === "text" && typeof block.text === "string") {
      chunks.push(block.text);
    } else if (block.type === "image") {
      chunks.push("[image]");
    }
  }
  return chunks.join("\n");
}

function userMessageToParts(msg: PiAgentMessage): ContentPart[] {
  const parts: ContentPart[] = [];
  if (typeof msg.content === "string") {
    if (msg.content.length > 0) parts.push({ type: "text", text: msg.content });
  } else if (Array.isArray(msg.content)) {
    for (const block of msg.content) {
      if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
        parts.push({ type: "text", text: block.text });
      } else if (block.type === "image") {
        const mime = typeof block.mimeType === "string" ? block.mimeType : "image/png";
        parts.push({ type: "text", text: `[Image attachment (${mime})]` });
      }
    }
  }
  return parts.length > 0 ? parts : [{ type: "text", text: "" }];
}

// ── Tree parsing & timeline projection ─────────────────────────────────────────────────────────────

interface NormalizedFileData {
  header: PiSessionHeader;
  entries: PiSessionEntry[];
  leafId: string | null;
}

function normalizeJsonlFile(filePath: string): NormalizedFileData | null {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
  const lines = stripBom(raw).split("\n");
  let header: PiSessionHeader | null = null;
  const entries: PiSessionEntry[] = [];
  const usedIds = new Set<string>();
  let prevId: string | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // Tolerate a trailing half-written line from a concurrent Pi CLI process.
      continue;
    }
    if (!isRec(parsed) || typeof parsed.type !== "string") continue;

    if (parsed.type === "session" && !header) {
      if (typeof parsed.id !== "string" || !parsed.id.trim()) continue;
      header = {
        type: "session",
        version: typeof parsed.version === "number" ? parsed.version : 1,
        id: parsed.id,
        timestamp: typeof parsed.timestamp === "string" ? parsed.timestamp : new Date().toISOString(),
        cwd: typeof parsed.cwd === "string" ? parsed.cwd : process.cwd(),
        ...(typeof parsed.parentSession === "string" ? { parentSession: parsed.parentSession } : {}),
      };
      continue;
    }

    // Normalize v1 linear entries (which lack `id`/`parentId`) into v3 tree entries.
    const id =
      typeof parsed.id === "string" && parsed.id.trim()
        ? parsed.id
        : generateEntryId(usedIds);
    usedIds.add(id);
    const parentId: string | null =
      parsed.parentId === null
        ? null
        : typeof parsed.parentId === "string"
          ? parsed.parentId
          : prevId;
    const timestamp =
      typeof parsed.timestamp === "string" ? parsed.timestamp : header?.timestamp ?? new Date().toISOString();

    const normalized: PiSessionEntry = {
      ...(parsed as Record<string, unknown>),
      type: parsed.type,
      id,
      parentId,
      timestamp,
    };

    // v2 -> v3 migration: `hookMessage` role became `custom`
    if (
      normalized.type === "message" &&
      isRec((normalized as PiSessionMessageEntry).message) &&
      (normalized as PiSessionMessageEntry).message.role === "hookMessage"
    ) {
      (normalized as PiSessionMessageEntry).message = {
        ...(normalized as PiSessionMessageEntry).message,
        role: "custom",
      };
    }

    entries.push(normalized);
    prevId = id;
  }

  if (!header) return null;
  const leafId = entries.length > 0 ? entries[entries.length - 1]!.id : null;
  return { header, entries, leafId };
}

export function getActiveBranch(entries: readonly PiSessionEntry[], leafId: string | null): PiSessionEntry[] {
  if (!leafId) return [];
  const byId = new Map<string, PiSessionEntry>();
  for (const e of entries) byId.set(e.id, e);

  const pathEntries: PiSessionEntry[] = [];
  const visited = new Set<string>();
  let cur: PiSessionEntry | undefined = byId.get(leafId);
  while (cur && !visited.has(cur.id)) {
    visited.add(cur.id);
    pathEntries.push(cur);
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  pathEntries.reverse();
  return pathEntries;
}

function addUsageTotals(
  acc: { input: number; output: number; cost: number; hasTokens: boolean; hasCost: boolean },
  u: PiUsage | undefined,
): void {
  if (!u) return;
  const inp = (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
  const out = u.output ?? 0;
  if (inp > 0 || out > 0) {
    acc.input += inp;
    acc.output += out;
    acc.hasTokens = true;
  }
  const cost = u.cost?.total;
  if (typeof cost === "number" && Number.isFinite(cost) && cost >= 0) {
    acc.cost += cost;
    acc.hasCost = true;
  }
}

function contextTokensOfUsage(u: PiUsage | undefined): number | undefined {
  if (!u) return undefined;
  const total =
    typeof u.totalTokens === "number" && u.totalTokens > 0
      ? u.totalTokens
      : (u.input ?? 0) + (u.output ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
  return total > 0 ? Math.trunc(total) : undefined;
}

/**
 * Parses a Pi JSONL session file into a complete AAP timeline projection and metadata summary.
 * Returns `null` if the file is not a valid Pi session.
 */
export function parsePiSessionFile(
  filePath: string,
  options?: { knownContextWindow?: (provider: string, modelId: string) => number | undefined },
): PiParsedSession | null {
  let st;
  try {
    st = statSync(filePath);
    if (!st.isFile()) return null;
  } catch {
    return null;
  }

  const normalized = normalizeJsonlFile(filePath);
  if (!normalized) return null;

  const { header, entries, leafId } = normalized;
  const activePath = getActiveBranch(entries, leafId);
  const cwd = tryCanonicalizePath(header.cwd);

  // Extract latest explicit session name across entries (SessionInfoEntry) and active model/thinking.
  let explicitName: string | undefined;
  for (const e of entries) {
    if (e.type === "session_info") {
      const info = e as PiSessionInfoEntry;
      if (typeof info.name === "string" && info.name.trim()) {
        explicitName = info.name.trim();
      } else if (info.name === undefined || info.name === "") {
        explicitName = undefined;
      }
    }
  }

  let modelProvider: string | undefined;
  let modelId: string | undefined;
  let thinkingLevel: string | undefined;
  let firstUserText: string | undefined;

  const usageTotals = { input: 0, output: 0, cost: 0, hasTokens: false, hasCost: false };
  let lastContextTokens: number | undefined;

  const turns: Turn[] = [];
  const lastEntryIdByTurn = new Map<string, string>();
  const firstEntryIdByTurn = new Map<string, string>();

  let currentTurn: Turn | null = null;
  let nextTurnSeq = 1;
  let nextItemSeq = 1;
  const toolItemsByCallId = new Map<string, { turn: Turn; index: number; item: ToolItem }>();

  const finishTurn = (endedAt?: string, error?: { code: string; message: string; retryable: boolean }, status?: Turn["status"]) => {
    if (!currentTurn) return;
    currentTurn.status = status ?? (error ? "error" : "completed");
    currentTurn.ended_at = endedAt ?? currentTurn.ended_at;
    if (error) currentTurn.error = error;
    currentTurn = null;
  };

  const ensureTurn = (entry: PiSessionEntry): Turn => {
    if (!currentTurn) {
      const seq = nextTurnSeq++;
      const turnId = `turn_${entry.id}`;
      nextItemSeq = 1;
      currentTurn = {
        id: turnId,
        stable_id: entry.id,
        seq,
        status: "completed",
        started_at: entry.timestamp,
        ended_at: entry.timestamp,
        items: [],
        ext: {
          "pi/first_entry_id": entry.id,
          "pi/last_entry_id": entry.id,
        },
      };
      turns.push(currentTurn);
      firstEntryIdByTurn.set(turnId, entry.id);
      lastEntryIdByTurn.set(turnId, entry.id);
    }
    return currentTurn;
  };

  const trackEntryOnTurn = (turn: Turn, entry: PiSessionEntry) => {
    lastEntryIdByTurn.set(turn.id, entry.id);
    turn.ended_at = entry.timestamp;
    turn.ext = { ...(turn.ext ?? {}), "pi/last_entry_id": entry.id };
  };

  for (const entry of activePath) {
    if (entry.type === "model_change") {
      const mc = entry as PiModelChangeEntry;
      modelProvider = mc.provider;
      modelId = mc.modelId;
      continue;
    }
    if (entry.type === "thinking_level_change") {
      thinkingLevel = (entry as PiThinkingLevelChangeEntry).thinkingLevel;
      continue;
    }
    if (entry.type === "usage") {
      addUsageTotals(usageTotals, (entry as PiUsageEntry).usage);
      continue;
    }
    if (entry.type === "session_info" || entry.type === "label" || entry.type === "context_edit") {
      continue;
    }
    if (entry.type === "custom") {
      const ce = entry as PiCustomEntry;
      if (ce.customType === AA_REWIND_CUSTOM_TYPE) continue;
      continue;
    }

    if (entry.type === "compaction") {
      const comp = entry as PiCompactionEntry;
      addUsageTotals(usageTotals, comp.usage);
      lastContextTokens = undefined;
      const turn = ensureTurn(entry);
      const notice: NoticeTimelineItem = {
        id: `cmp_${entry.id}`,
        stable_id: entry.id,
        seq: nextItemSeq++,
        type: "notice",
        kind: "compaction",
        title: "Context compacted",
        ...(comp.summary ? { detail: comp.summary } : {}),
        ext: {
          "aap/status": "completed",
          "aap/compaction_trigger": comp.fromHook ? "auto" : "auto",
          ...(typeof comp.tokensBefore === "number" ? { "aap/tokens_before": Math.round(comp.tokensBefore) } : {}),
          ...(typeof comp.estimatedTokensAfter === "number"
            ? { "aap/tokens_after": Math.round(comp.estimatedTokensAfter) }
            : {}),
          "pi/first_kept_entry_id": comp.firstKeptEntryId,
        },
      };
      turn.items.push(notice);
      trackEntryOnTurn(turn, entry);
      continue;
    }

    if (entry.type === "branch_summary") {
      const bs = entry as PiBranchSummaryEntry;
      addUsageTotals(usageTotals, bs.usage);
      const turn = ensureTurn(entry);
      turn.items.push({
        id: `bs_${entry.id}`,
        stable_id: entry.id,
        seq: nextItemSeq++,
        type: "notice",
        kind: "info",
        title: "Branch summary",
        detail: bs.summary,
        ext: { "pi/from_id": bs.fromId },
      });
      trackEntryOnTurn(turn, entry);
      continue;
    }

    if (entry.type === "custom_message") {
      const cm = entry as PiCustomMessageEntry;
      if (cm.display === false) continue;
      const turn = ensureTurn(entry);
      turn.items.push({
        id: `cm_${entry.id}`,
        stable_id: entry.id,
        seq: nextItemSeq++,
        type: "custom:pi_extension",
        title: cm.customType || "Extension message",
        data: extractPiContentText(cm.content),
        ext: { "pi/custom_type": cm.customType },
      });
      trackEntryOnTurn(turn, entry);
      continue;
    }

    if (entry.type !== "message") continue;
    const msg = (entry as PiSessionMessageEntry).message;
    if (!msg || typeof msg.role !== "string") continue;

    if (msg.role === "system") continue;

    if (msg.role === "user") {
      // Every user message starts a clean turn for deterministic rewind/fork boundaries.
      finishTurn();
      const turn = ensureTurn(entry);
      const parts = userMessageToParts(msg);
      if (!firstUserText) {
        const text = extractPiContentText(msg.content).trim();
        if (text) firstUserText = text;
      }
      turn.items.push({
        id: `usr_${entry.id}`,
        stable_id: entry.id,
        seq: nextItemSeq++,
        type: "user",
        parts,
      });
      trackEntryOnTurn(turn, entry);
      continue;
    }

    if (msg.role === "bashExecution") {
      const turn = ensureTurn(entry);
      const command = typeof msg.command === "string" ? msg.command : "bash";
      const outputObj = {
        output: typeof msg.output === "string" ? msg.output : "",
        ...(typeof msg.exitCode === "number" ? { exit_code: msg.exitCode } : {}),
        ...(msg.cancelled ? { cancelled: true } : {}),
        ...(msg.truncated ? { truncated: true } : {}),
      };
      const failed = Boolean(msg.cancelled) || (typeof msg.exitCode === "number" && msg.exitCode !== 0);
      turn.items.push({
        id: `bash_${entry.id}`,
        stable_id: entry.id,
        seq: nextItemSeq++,
        type: "tool",
        title: `! ${command}`,
        kind: "execute",
        status: failed ? "failed" : "completed",
        input: { command, ...(msg.excludeFromContext ? { excludeFromContext: true } : {}) },
        output: outputObj,
        ext: { "pi/user_bash": true },
      });
      trackEntryOnTurn(turn, entry);
      continue;
    }

    if (msg.role === "assistant") {
      if (typeof msg.provider === "string" && typeof msg.model === "string") {
        modelProvider = msg.provider;
        modelId = msg.model;
      }
      if (typeof msg.thinkingLevel === "string") {
        thinkingLevel = msg.thinkingLevel;
      }
      addUsageTotals(usageTotals, msg.usage);
      const ctxTok = contextTokensOfUsage(msg.usage);
      if (ctxTok !== undefined && msg.stopReason !== "aborted" && msg.stopReason !== "error") {
        lastContextTokens = ctxTok;
      }

      const turn = ensureTurn(entry);
      const blocks = Array.isArray(msg.content) ? msg.content : [];
      let textPartIdx = 0;
      let thinkPartIdx = 0;

      for (const block of blocks) {
        if (block.type === "thinking" && typeof block.thinking === "string") {
          const idx = thinkPartIdx++;
          turn.items.push({
            id: `thk_${entry.id}_${idx}`,
            stable_id: `${entry.id}:thinking:${idx}`,
            seq: nextItemSeq++,
            type: "thinking",
            text: block.thinking,
            ...(block.redacted ? { redacted: true } : {}),
          });
        } else if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
          const idx = textPartIdx++;
          turn.items.push({
            id: `msg_${entry.id}_${idx}`,
            stable_id: `${entry.id}:text:${idx}`,
            seq: nextItemSeq++,
            type: "message",
            parts: [{ type: "text", text: block.text }],
          });
        } else if (block.type === "toolCall" && typeof block.id === "string" && typeof block.name === "string") {
          const args = isRec(block.arguments) ? block.arguments : undefined;
          const toolItem: ToolItem = {
            id: block.id,
            stable_id: block.id,
            seq: nextItemSeq++,
            type: "tool",
            title: formatPiToolTitle(block.name, args),
            kind: mapPiToolKind(block.name),
            status: "completed",
            ...(args ? { input: args } : {}),
            ...(extractPiToolLocations(block.name, args, undefined, cwd)
              ? { locations: extractPiToolLocations(block.name, args, undefined, cwd) }
              : {}),
            ...(extractPiToolDiffs(block.name, args, undefined, cwd)
              ? { diffs: extractPiToolDiffs(block.name, args, undefined, cwd) }
              : {}),
            ext: { "pi/tool_name": block.name },
          };
          const index = turn.items.length;
          turn.items.push(toolItem);
          toolItemsByCallId.set(block.id, { turn, index, item: toolItem });
        }
      }

      trackEntryOnTurn(turn, entry);
      if (msg.stopReason === "aborted") {
        turn.status = "interrupted";
      } else if (msg.stopReason === "error") {
        turn.status = "error";
        turn.error = {
          code: "provider_error",
          message: typeof msg.errorMessage === "string" && msg.errorMessage.trim() ? msg.errorMessage : "Pi turn failed",
          retryable: true,
        };
      }
      continue;
    }

    if (msg.role === "toolResult") {
      const callId = typeof msg.toolCallId === "string" ? msg.toolCallId : undefined;
      const toolName = typeof msg.toolName === "string" ? msg.toolName : "tool";
      const details = isRec(msg.details) ? msg.details : undefined;
      const outputText = extractPiContentText(msg.content);
      const matched = callId ? toolItemsByCallId.get(callId) : undefined;

      if (matched) {
        const args = isRec(matched.item.input) ? matched.item.input : undefined;
        const diffs = extractPiToolDiffs(toolName, args, details, cwd) ?? matched.item.diffs;
        const locations = extractPiToolLocations(toolName, args, details, cwd) ?? matched.item.locations;
        const updated: ToolItem = {
          ...matched.item,
          status: msg.isError ? "failed" : "completed",
          ...(outputText.length > 0 ? { output: outputText } : {}),
          ...(diffs && diffs.length > 0 ? { diffs } : {}),
          ...(locations && locations.length > 0 ? { locations } : {}),
        };
        matched.item = updated;
        matched.turn.items[matched.index] = updated;
        trackEntryOnTurn(matched.turn, entry);
      } else {
        const turn = ensureTurn(entry);
        turn.items.push({
          id: callId ?? `tr_${entry.id}`,
          stable_id: callId ?? entry.id,
          seq: nextItemSeq++,
          type: "tool",
          title: toolName,
          kind: mapPiToolKind(toolName),
          status: msg.isError ? "failed" : "completed",
          ...(outputText.length > 0 ? { output: outputText } : {}),
        });
        trackEntryOnTurn(turn, entry);
      }
      continue;
    }

    if (msg.role === "custom" && msg.display !== false) {
      const turn = ensureTurn(entry);
      turn.items.push({
        id: `cm_${entry.id}`,
        stable_id: entry.id,
        seq: nextItemSeq++,
        type: "custom:pi_extension",
        title: typeof msg.customType === "string" ? msg.customType : "Extension",
        data: extractPiContentText(msg.content),
      });
      trackEntryOnTurn(turn, entry);
    }
  }

  if (currentTurn) {
    // Keep final turn status (completed / interrupted / error)
    currentTurn = null;
  }

  const lastTimestamp =
    entries.length > 0
      ? entries[entries.length - 1]!.timestamp
      : header.timestamp;
  const mtimeIso = new Date(st.mtimeMs).toISOString();
  const updatedAt = lastTimestamp > mtimeIso ? lastTimestamp : mtimeIso;
  const createdAt = header.timestamp <= updatedAt ? header.timestamp : updatedAt;
  // A `session_info` name is the user's own title; the first user message stands in for it.
  const title = resolveSessionTitle({ explicit: explicitName, derived: [firstUserText], fallback: "Untitled session" }).title;

  const contextLimit =
    modelProvider && modelId ? options?.knownContextWindow?.(modelProvider, modelId) : undefined;

  let usage: UsageSummary | undefined;
  if (
    usageTotals.hasTokens ||
    usageTotals.hasCost ||
    lastContextTokens !== undefined ||
    contextLimit !== undefined
  ) {
    usage = {
      ...(lastContextTokens !== undefined ? { context_used_tokens: lastContextTokens } : {}),
      ...(contextLimit !== undefined && contextLimit > 0 ? { context_limit_tokens: Math.trunc(contextLimit) } : {}),
      ...(usageTotals.hasTokens ? { input_tokens: Math.trunc(usageTotals.input), output_tokens: Math.trunc(usageTotals.output) } : {}),
      ...(usageTotals.hasCost ? { cost_usd: Number(usageTotals.cost.toFixed(6)) } : {}),
    };
  }

  return {
    meta: {
      sessionId: header.id,
      filePath,
      cwd,
      title,
      hasExplicitName: Boolean(explicitName),
      createdAt,
      updatedAt,
      mtimeMs: st.mtimeMs,
      size: st.size,
      ...(header.parentSession ? { parentSession: header.parentSession } : {}),
      ...(modelProvider ? { modelProvider } : {}),
      ...(modelId ? { modelId } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
      turnCount: turns.length,
    },
    header,
    entries,
    activePath,
    leafId,
    turns,
    ...(usage ? { usage } : {}),
    lastEntryIdByTurn,
    firstEntryIdByTurn,
  };
}

// ── Native JSONL Mutations (Zero-Process Compatible with Pi CLI) ───────────────────────────────────

/** Creates an empty valid v3 Pi session JSONL file so `pi --mode rpc --session <file>` opens it directly. */
export function createEmptyPiSessionFile(options: {
  cwd: string;
  agentDir: string;
  sessionId?: string;
  title?: string;
  env?: NodeJS.ProcessEnv;
  explicitSessionDir?: string;
}): { sessionId: string; filePath: string; createdAt: string } {
  const sessionId = options.sessionId ?? randomUUID();
  const createdAt = new Date().toISOString();
  const fileTimestamp = createdAt.replace(/[:.]/gu, "-");
  const dir = resolveSessionTargetDir(options.cwd, options.agentDir, options.env, options.explicitSessionDir);
  mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `${fileTimestamp}_${sessionId}.jsonl`);

  const lines: string[] = [
    JSON.stringify({
      type: "session",
      version: PI_CURRENT_SESSION_VERSION,
      id: sessionId,
      timestamp: createdAt,
      cwd: path.resolve(options.cwd),
    }),
  ];
  if (options.title?.trim()) {
    lines.push(
      JSON.stringify({
        type: "session_info",
        id: randomBytes(4).toString("hex"),
        parentId: null,
        timestamp: createdAt,
        name: options.title.trim(),
      }),
    );
  }
  writeFileSync(filePath, `${lines.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
  return { sessionId, filePath, createdAt };
}

/** Appends a native `session_info` rename entry to an existing Pi JSONL file. */
export function appendPiSessionName(filePath: string, title: string): void {
  const normalized = normalizeJsonlFile(filePath);
  if (!normalized) throw new Error(`Invalid Pi session file: ${filePath}`);
  const usedIds = new Set(normalized.entries.map((e) => e.id));
  const entry: PiSessionInfoEntry = {
    type: "session_info",
    id: generateEntryId(usedIds),
    parentId: normalized.leafId,
    timestamp: new Date().toISOString(),
    name: title.trim(),
  };
  appendFileSync(filePath, `${JSON.stringify(entry)}\n`, "utf8");
}

/**
 * Non-destructive tree rewind compatible with Pi's `SessionManager.open()`:
 * appends an `aa:rewind` custom entry whose `parentId` is `targetEntryId` (or `null` for empty reset).
 * Because Pi sets `leafId` to the last entry on open and skips `custom` entries when building LLM context,
 * both AA and Pi CLI resume cleanly at `targetEntryId` without deleting abandoned branches!
 */
export function appendPiRewindMarker(filePath: string, targetEntryId: string | null): string {
  const normalized = normalizeJsonlFile(filePath);
  if (!normalized) throw new Error(`Invalid Pi session file: ${filePath}`);
  const usedIds = new Set(normalized.entries.map((e) => e.id));
  if (targetEntryId !== null && !usedIds.has(targetEntryId)) {
    throw new Error(`Target entry ${targetEntryId} not found in ${filePath}`);
  }
  const id = generateEntryId(usedIds);
  const marker: PiCustomEntry = {
    type: "custom",
    id,
    parentId: targetEntryId,
    timestamp: new Date().toISOString(),
    customType: AA_REWIND_CUSTOM_TYPE,
    data: {
      fromId: normalized.leafId,
      targetId: targetEntryId,
      resetToRoot: targetEntryId === null,
    },
  };
  appendFileSync(filePath, `${JSON.stringify(marker)}\n`, "utf8");
  return id;
}

/**
 * Creates a branched Pi v3 session file containing the active path up to `uptoEntryId` (inclusive),
 * following Pi's `SessionManager.createBranchedSession()` semantics:
 * - Re-chains parent pointers when compacting labels
 * - Strips trailing dangling `toolCall` blocks on the final assistant message if their `toolResult`s are excluded
 * - Sets `parentSession` in the header and optionally writes a `session_info` title entry
 */
export function forkPiSessionFile(options: {
  sourceFilePath: string;
  uptoEntryId?: string | null;
  title?: string;
  agentDir: string;
  env?: NodeJS.ProcessEnv;
  explicitSessionDir?: string;
}): { sessionId: string; filePath: string; createdAt: string; cwd: string } {
  const normalized = normalizeJsonlFile(options.sourceFilePath);
  if (!normalized) throw new Error(`Invalid Pi session file: ${options.sourceFilePath}`);

  const targetLeaf = options.uptoEntryId !== undefined ? options.uptoEntryId : normalized.leafId;
  const branch = targetLeaf ? getActiveBranch(normalized.entries, targetLeaf) : [];

  // Re-chain labels like Pi's `createBranchedSession`
  const resolvedLabels = new Map<string, string>();
  for (const e of normalized.entries) {
    if (e.type === "label") {
      const le = e as PiLabelEntry;
      if (le.label) resolvedLabels.set(le.targetId, le.label);
      else resolvedLabels.delete(le.targetId);
    }
  }

  const keptEntries: PiSessionEntry[] = [];
  const replacementByLabelId = new Map<string, string>();
  const pendingLabelIds: string[] = [];
  let pathParentId: string | null = null;

  for (const rawEntry of branch) {
    if (rawEntry.type === "label") {
      pendingLabelIds.push(rawEntry.id);
      continue;
    }
    for (const lid of pendingLabelIds) replacementByLabelId.set(lid, rawEntry.id);
    pendingLabelIds.length = 0;

    let next: PiSessionEntry;
    if (rawEntry.type === "compaction") {
      const comp = rawEntry as PiCompactionEntry;
      next = {
        ...comp,
        parentId: pathParentId,
        firstKeptEntryId:
          comp.firstKeptEntryId === comp.id
            ? comp.id
            : (replacementByLabelId.get(comp.firstKeptEntryId) ?? comp.firstKeptEntryId),
      };
    } else {
      next = { ...rawEntry, parentId: pathParentId };
    }
    keptEntries.push(next);
    pathParentId = next.id;
  }

  // Ensure the final entry does not leave dangling toolCall blocks without toolResults
  if (keptEntries.length > 0) {
    const last = keptEntries[keptEntries.length - 1]!;
    if (last.type === "message") {
      const msgEntry = last as PiSessionMessageEntry;
      if (msgEntry.message?.role === "assistant" && Array.isArray(msgEntry.message.content)) {
        const hasToolCalls = msgEntry.message.content.some((b) => b.type === "toolCall");
        if (hasToolCalls) {
          keptEntries[keptEntries.length - 1] = {
            ...msgEntry,
            message: {
              ...msgEntry.message,
              content: msgEntry.message.content.filter((b) => b.type !== "toolCall"),
            },
          };
        }
      }
    }
  }

  const usedIds = new Set(keptEntries.map((e) => e.id));
  const createdAt = new Date().toISOString();

  // Re-emit labels targeting kept entries
  for (const e of keptEntries) {
    const label = resolvedLabels.get(e.id);
    if (label) {
      const id = generateEntryId(usedIds);
      usedIds.add(id);
      keptEntries.push({
        type: "label",
        id,
        parentId: pathParentId,
        timestamp: createdAt,
        targetId: e.id,
        label,
      } satisfies PiLabelEntry);
      pathParentId = id;
    }
  }

  if (options.title?.trim()) {
    const id = generateEntryId(usedIds);
    usedIds.add(id);
    keptEntries.push({
      type: "session_info",
      id,
      parentId: pathParentId,
      timestamp: createdAt,
      name: options.title.trim(),
    } satisfies PiSessionInfoEntry);
    pathParentId = id;
  }

  const newSessionId = randomUUID();
  const fileTimestamp = createdAt.replace(/[:.]/gu, "-");
  const targetDir = resolveSessionTargetDir(
    normalized.header.cwd,
    options.agentDir,
    options.env,
    options.explicitSessionDir,
  );
  mkdirSync(targetDir, { recursive: true });
  const newFilePath = path.join(targetDir, `${fileTimestamp}_${newSessionId}.jsonl`);
  const tmpPath = `${newFilePath}.${process.pid}.tmp`;

  const header: PiSessionHeader = {
    type: "session",
    version: PI_CURRENT_SESSION_VERSION,
    id: newSessionId,
    timestamp: createdAt,
    cwd: normalized.header.cwd,
    parentSession: options.sourceFilePath,
  };

  const lines = [JSON.stringify(header), ...keptEntries.map((e) => JSON.stringify(e))];
  try {
    writeFileSync(tmpPath, `${lines.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(tmpPath, newFilePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }

  return {
    sessionId: newSessionId,
    filePath: newFilePath,
    createdAt,
    cwd: tryCanonicalizePath(normalized.header.cwd),
  };
}

export function deletePiSessionFile(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }
}
