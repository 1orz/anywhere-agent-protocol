import { existsSync, readdirSync, readFileSync, statSync, watch, type FSWatcher } from "node:fs";
import * as fs from "node:fs/promises";
import os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import {
  AapError,
  type ContentPart,
  type SlotSummary,
  type TimelineItem,
  type ToolItem,
  type ToolKind,
  type Turn,
} from "@anywhere-labs/aap";

import type { AgyAnnotation, AgyStoredSummary } from "./types.js";

export const DEFAULT_PRIMARY_APP_DATA_DIR = "antigravity-cli";
export const DEFAULT_SECONDARY_APP_DATA_DIR = "antigravity";

const MAX_LOG_SLOT_BYTES = 64 * 1024;
const MAX_DOC_SLOT_BYTES = 512 * 1024;

// ── Protobuf Text (`annotations/<id>.pbtxt`) Parser & Atomic Writer ────────────────────────────────────────────

/**
 * Decodes a protobuf text-format string literal body (without outer quotes),
 * supporting both UTF-8 text and Go `prototext` octal UTF-8 byte escapes (`\344\270\255`).
 */
export function decodePbtxtString(raw: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === "\\" && i + 1 < raw.length) {
      const next = raw[i + 1]!;
      if (next >= "0" && next <= "7") {
        let oct = next;
        let advance = 1;
        for (let j = 2; j <= 3 && i + j < raw.length; j++) {
          const d = raw[i + j]!;
          if (d >= "0" && d <= "7") {
            oct += d;
            advance = j;
          } else {
            break;
          }
        }
        bytes.push(Number.parseInt(oct, 8) & 0xff);
        i += advance;
        continue;
      }
      if (next === "x" && i + 3 < raw.length) {
        const hex = raw.slice(i + 2, i + 4);
        if (/^[0-9a-fA-F]{2}$/u.test(hex)) {
          bytes.push(Number.parseInt(hex, 16) & 0xff);
          i += 3;
          continue;
        }
      }
      i += 1;
      switch (next) {
        case "n":
          bytes.push(0x0a);
          break;
        case "r":
          bytes.push(0x0d);
          break;
        case "t":
          bytes.push(0x09);
          break;
        case '"':
          bytes.push(0x22);
          break;
        case "'":
          bytes.push(0x27);
          break;
        case "\\":
          bytes.push(0x5c);
          break;
        default:
          for (const b of Buffer.from(next, "utf8")) bytes.push(b);
          break;
      }
    } else {
      for (const b of Buffer.from(ch, "utf8")) bytes.push(b);
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

export function encodePbtxtString(value: string): string {
  return value
    .replace(/\\/gu, "\\\\")
    .replace(/"/gu, '\\"')
    .replace(/\r/gu, "\\r")
    .replace(/\n/gu, "\\n")
    .replace(/\t/gu, "\\t");
}

export function parsePbtxtAnnotation(text: string): AgyAnnotation {
  const out: AgyAnnotation = {};
  const titleMatch = /(?:^|[\s\n])title\s*:\s*"((?:\\.|[^"\\])*)"/u.exec(text);
  if (titleMatch) {
    out.title = decodePbtxtString(titleMatch[1]!);
  }
  const archivedMatch = /(?:^|[\s\n])archived\s*:\s*(true|false)\b/u.exec(text);
  if (archivedMatch) {
    out.archived = archivedMatch[1] === "true";
  }
  const pinnedMatch = /(?:^|[\s\n])pinned\s*:\s*(true|false)\b/u.exec(text);
  if (pinnedMatch) {
    out.pinned = pinnedMatch[1] === "true";
  }
  const planMatch = /(?:^|[\s\n])plan_execute\s*:\s*(true|false)\b/u.exec(text);
  if (planMatch) {
    out.planExecute = planMatch[1] === "true";
  }
  return out;
}

/**
 * Updates `title` and/or `archived` fields inside an Antigravity `annotations/<id>.pbtxt` file
 * while preserving all unrelated fields (such as `last_user_view_time`, `plan_execute`, `pinned`).
 */
export function patchPbtxtAnnotation(
  existing: string,
  patch: { title?: string; archived?: boolean },
): string {
  let content = existing.trim();

  if (patch.title !== undefined) {
    const encoded = `title:"${encodePbtxtString(patch.title)}"`;
    if (/(?:^|[\s\n])title\s*:\s*"(?:\\.|[^"\\])*"/u.test(content)) {
      content = content.replace(/(^|[\s\n])title\s*:\s*"(?:\\.|[^"\\])*"/u, `$1${encoded}`);
    } else {
      content = content ? `${encoded} ${content}` : encoded;
    }
  }

  if (patch.archived !== undefined) {
    if (/(?:^|[\s\n])archived\s*:\s*(?:true|false)\b/u.test(content)) {
      content = content.replace(/(^|[\s\n])archived\s*:\s*(?:true|false)\b/u, `$1archived:${patch.archived}`);
    } else if (patch.archived) {
      content = content ? `${content} archived:true` : "archived:true";
    }
  }

  return content;
}

export function readAnnotationSync(geminiDir: string, appDataDir: string, sessionId: string): AgyAnnotation | null {
  const file = path.join(geminiDir, appDataDir, "annotations", `${sessionId}.pbtxt`);
  try {
    const raw = readFileSync(file, "utf8");
    return parsePbtxtAnnotation(raw);
  } catch {
    return null;
  }
}

export async function writeAnnotationPatch(
  geminiDir: string,
  appDataDir: string,
  sessionId: string,
  patch: { title?: string; archived?: boolean },
): Promise<AgyAnnotation> {
  const dir = path.join(geminiDir, appDataDir, "annotations");
  await fs.mkdir(dir, { recursive: true });
  const target = path.join(dir, `${sessionId}.pbtxt`);
  let existing = "";
  try {
    existing = await fs.readFile(target, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const next = patchPbtxtAnnotation(existing, patch);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, next, "utf8");
  await fs.rename(tmp, target);
  return parsePbtxtAnnotation(next);
}

// ── CLI Permission Settings (`settings.json`) ──────────────────────────────────────────────────────────────────

export type AgyPermissionPreset = "request-review" | "default" | "auto" | "turbo";

const VALID_AGY_PRESETS = new Set<string>(["request-review", "default", "auto", "turbo"]);

export function isAgyPermissionPreset(value: unknown): value is AgyPermissionPreset {
  return typeof value === "string" && VALID_AGY_PRESETS.has(value);
}

/**
 * Infers the Antigravity App permission preset (`Request Review` / `Default` / `Auto` / `Turbo`)
 * from Antigravity CLI's `settings.json` keys and optional `agy acp` CLI flags.
 */
export function permissionPresetFromSettings(
  raw: Record<string, unknown> | null | undefined,
  acpArgs?: readonly string[],
): AgyPermissionPreset {
  if (acpArgs?.some((arg) => arg === "--dangerously-skip-permissions")) return "turbo";
  const toolPerm = typeof raw?.toolPermission === "string" ? raw.toolPermission : "";
  const agentMode = typeof raw?.agentMode === "string" ? raw.agentMode : "";
  const sandbox = raw?.enableTerminalSandbox === true || Boolean(acpArgs?.includes("--sandbox"));
  if (toolPerm === "always-proceed") return "turbo";
  if (toolPerm === "strict") return "request-review";
  if (agentMode === "auto") return "auto";
  if (toolPerm === "request-review") return "request-review";
  if (toolPerm === "proceed-in-sandbox" || sandbox) return "default";
  return "default";
}

export function agySettingsPath(geminiDir: string, appDataDir: string): string {
  return path.join(geminiDir, appDataDir, "settings.json");
}

export function readAgySettingsPresetSync(
  geminiDir: string,
  appDataDir: string,
  acpArgs?: readonly string[],
): AgyPermissionPreset {
  const file = agySettingsPath(geminiDir, appDataDir);
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    const obj = parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
    return permissionPresetFromSettings(obj, acpArgs);
  } catch {
    return permissionPresetFromSettings(null, acpArgs);
  }
}

const PRESET_SETTINGS_PATCH: Record<
  AgyPermissionPreset,
  {
    toolPermission: string;
    enableTerminalSandbox: boolean;
    agentMode: string;
    allowNonWorkspaceAccess: boolean;
  }
> = {
  "request-review": {
    toolPermission: "request-review",
    enableTerminalSandbox: false,
    agentMode: "",
    allowNonWorkspaceAccess: false,
  },
  default: {
    toolPermission: "proceed-in-sandbox",
    enableTerminalSandbox: true,
    agentMode: "",
    allowNonWorkspaceAccess: false,
  },
  auto: {
    toolPermission: "proceed-in-sandbox",
    enableTerminalSandbox: true,
    agentMode: "auto",
    allowNonWorkspaceAccess: false,
  },
  turbo: {
    toolPermission: "always-proceed",
    enableTerminalSandbox: false,
    agentMode: "accept-edits",
    allowNonWorkspaceAccess: true,
  },
};

/**
 * Persists a permission preset to `<geminiDir>/<appDataDir>/settings.json` atomically while
 * preserving all unrelated user preferences (editor, notifications, trustedWorkspaces, etc.).
 */
export async function writeAgySettingsPreset(
  geminiDir: string,
  appDataDir: string,
  preset: AgyPermissionPreset,
): Promise<void> {
  const dir = path.join(geminiDir, appDataDir);
  await fs.mkdir(dir, { recursive: true });
  const target = agySettingsPath(geminiDir, appDataDir);
  let existing: Record<string, unknown> = {};
  try {
    const raw = await fs.readFile(target, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      existing = parsed as Record<string, unknown>;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      // Corrupt or unreadable settings file: overwrite cleanly rather than failing permission changes.
      existing = {};
    }
  }
  const next = {
    ...existing,
    ...PRESET_SETTINGS_PATCH[preset],
  };
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await fs.rename(tmp, target);
}

// ── Summaries DB & Pre-Compact Backups ─────────────────────────────────────────────────────────────────────────

function parseSqliteTimestamp(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("0001-01-01")) return undefined;
  // Convert Go sqlite format "2026-10-17 17:51:29.575522+00:00" to ISO-8601
  const normalized = trimmed.includes("T") ? trimmed : trimmed.replace(" ", "T");
  const parsed = Date.parse(normalized);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return new Date(parsed).toISOString();
}

function parseFirstWorkspaceCwd(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  try {
    const arr = JSON.parse(raw) as unknown;
    if (!Array.isArray(arr)) return undefined;
    for (const item of arr) {
      if (typeof item !== "string" || !item.trim()) continue;
      if (item.startsWith("file://")) {
        try {
          return fileURLToPath(new URL(item));
        } catch {
          return item.slice("file://".length);
        }
      }
      return item;
    }
  } catch {
    // ignore malformed json
  }
  return undefined;
}

/**
 * Whether a conversation has history to replay: a transcript, an artifact or task logs under its brain dir.
 * Antigravity leaves summary rows behind for sessions it never used (a new-session slot it closed, a subagent), and
 * older ones keep a conversation file that its ACP `session/load` replays as nothing — listing either only shows an
 * "Untitled session" that opens empty.
 */
export function hasSessionContentSync(
  geminiDir: string,
  appDataDirs: string | readonly string[],
  sessionId: string,
): boolean {
  // A brain dir sits under the app data dir, or directly under ~/.gemini for the default layout.
  const dirs = typeof appDataDirs === "string" ? [appDataDirs] : appDataDirs;
  const brains = [path.join(geminiDir, "brain", sessionId), ...dirs.map((dir) => path.join(geminiDir, dir, "brain", sessionId))];
  for (const brain of brains) {
    if (existsSync(path.join(brain, ".system_generated", "logs", "transcript.jsonl"))) return true;
    try {
      if (readdirSync(brain).some((name) => name.endsWith(".md"))) return true;
    } catch {
      // no brain dir
    }
    try {
      if (readdirSync(path.join(brain, ".system_generated", "tasks")).length > 0) return true;
    } catch {
      // no tasks
    }
  }
  return false;
}

export function hasConversationFileSync(
  geminiDir: string,
  appDataDir: string,
  sessionId: string,
): boolean {
  const convDir = path.join(geminiDir, appDataDir, "conversations");
  return (
    existsSync(path.join(convDir, `${sessionId}.db`)) ||
    existsSync(path.join(convDir, `${sessionId}.pb`)) ||
    existsSync(path.join(convDir, `${sessionId}.sqlite`))
  );
}

/**
 * Returns the app data dir that actually holds the conversation trajectory file
 * (`conversations/<id>.{db,pb,sqlite}`), checking `preferredDirs` in order.
 * Unlike `inferSessionAppDataDir`, this ignores brain/annotation-only directories so a synced
 * summary row or orphaned brain dir cannot misroute `session/load` to the wrong `agy acp` worker.
 */
export function findConversationFileAppDataDir(
  geminiDir: string,
  sessionId: string,
  preferredDirs: readonly string[] = [DEFAULT_PRIMARY_APP_DATA_DIR, DEFAULT_SECONDARY_APP_DATA_DIR],
): string | undefined {
  for (const dir of preferredDirs) {
    if (hasConversationFileSync(geminiDir, dir, sessionId)) return dir;
  }
  return undefined;
}

/**
 * Whether any known app data dir already contains persisted conversation trajectory files on disk.
 * Used to distinguish orphaned real-disk summaries (e.g. deleted `.db` with leftover `brain/`) from
 * synthetic in-memory/test workers that never create `conversations/` files on disk.
 */
export function hasAnyConversationFilesOnDiskSync(
  geminiDir: string,
  appDataDirs: readonly string[] = [DEFAULT_PRIMARY_APP_DATA_DIR, DEFAULT_SECONDARY_APP_DATA_DIR],
): boolean {
  for (const dir of appDataDirs) {
    try {
      const entries = readdirSync(path.join(geminiDir, dir, "conversations"));
      if (entries.some((name) => /\.(?:db|pb|sqlite)$/iu.test(name))) return true;
    } catch {
      // directory absent
    }
  }
  return false;
}

export function hasPrecompactBackupSync(geminiDir: string, appDataDir: string, sessionId: string): boolean {
  const dir = path.join(geminiDir, appDataDir, "conversations_precompact");
  try {
    const entries = readdirSync(dir);
    return entries.some((name) => name === sessionId || name.startsWith(`${sessionId}.`));
  } catch {
    return false;
  }
}

function listPrecompactEntriesSync(geminiDir: string, appDataDir: string): string[] {
  try {
    return readdirSync(path.join(geminiDir, appDataDir, "conversations_precompact"));
  } catch {
    return [];
  }
}

function hasPrecompactEntry(entries: readonly string[], sessionId: string): boolean {
  if (entries.length === 0) return false;
  const prefix = `${sessionId}.`;
  return entries.some((name) => name === sessionId || name.startsWith(prefix));
}

/**
 * Stable fallback time for a conversation whose summary row has no `last_modified_time` (a session that never ran a
 * turn): the mtime of its conversation file. Unlike `now`, it does not change between listings. The file can live in
 * another app data dir than the one the row names (summaries are copied between dirs, conversation files are not),
 * so every known dir is searched after the row's own.
 */
function conversationFileMtime(
  geminiDir: string,
  appDataDirs: readonly string[],
  sessionId: string,
  knownFilePath?: string,
): string | undefined {
  if (knownFilePath) {
    try {
      return statSync(knownFilePath).mtime.toISOString();
    } catch {
      // fall through
    }
  }
  for (const appDataDir of appDataDirs) {
    for (const ext of ["db", "pb", "sqlite"] as const) {
      try {
        const stat = statSync(path.join(geminiDir, appDataDir, "conversations", `${sessionId}.${ext}`));
        return stat.mtime.toISOString();
      } catch {
        // not this extension
      }
    }
  }
  return undefined;
}

export interface StoreIndexSnapshot {
  summaries: Map<string, AgyStoredSummary>;
  parentByChild: Map<string, string>;
  childrenByParent: Map<string, Set<string>>;
}

interface DiskConversationFileInfo {
  dir: string;
  filePath: string;
}

function readSingleDbSummaries(
  geminiDir: string,
  appDataDir: string,
  out: StoreIndexSnapshot,
  searchDirs: readonly string[],
  diskFilesById: ReadonlyMap<string, DiskConversationFileInfo>,
  precompactByDir: Map<string, string[]>,
  ownerDbMatched: Set<string>,
): void {
  const dbPath = path.join(geminiDir, appDataDir, "conversation_summaries.db");
  if (!existsSync(dbPath)) return;

  const getPrecompactEntries = (dir: string): string[] => {
    let entries = precompactByDir.get(dir);
    if (!entries) {
      entries = listPrecompactEntriesSync(geminiDir, dir);
      precompactByDir.set(dir, entries);
    }
    return entries;
  };

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { open: true, readOnly: true });
    try {
      const parentRows = db
        .prepare("SELECT conversation_id, parent_id FROM conversation_parents")
        .all() as Array<{ conversation_id?: unknown; parent_id?: unknown }>;
      for (const row of parentRows) {
        if (typeof row.conversation_id === "string" && typeof row.parent_id === "string" && row.parent_id) {
          out.parentByChild.set(row.conversation_id, row.parent_id);
          let set = out.childrenByParent.get(row.parent_id);
          if (!set) {
            set = new Set();
            out.childrenByParent.set(row.parent_id, set);
          }
          set.add(row.conversation_id);
        }
      }
    } catch {
      // conversation_parents table may not exist in older schemas
    }

    const rows = db
      .prepare(
        `SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
                parent_conversation_id, nesting_depth, not_fully_idle, killed, app_data_dir
         FROM conversation_summaries`,
      )
      .all() as Array<Record<string, unknown>>;

    for (const row of rows) {
      const sessionId = typeof row.conversation_id === "string" ? row.conversation_id.trim() : "";
      if (!sessionId) continue;

      const rowAppDir =
        typeof row.app_data_dir === "string" && row.app_data_dir.trim() ? row.app_data_dir.trim() : appDataDir;
      const diskInfo = diskFilesById.get(sessionId);
      // Antigravity Desktop syncs summaries from `antigravity-cli` into its own DB while stamping
      // `app_data_dir = "antigravity"` on every row. The trajectory file on disk is the source of truth
      // for which `agy acp` worker actually owns the conversation.
      const effectiveAppDir = diskInfo?.dir ?? rowAppDir;
      const isOwnerDb = diskInfo ? appDataDir === diskInfo.dir : rowAppDir === appDataDir;

      const parentId =
        typeof row.parent_conversation_id === "string" && row.parent_conversation_id.trim()
          ? row.parent_conversation_id.trim()
          : out.parentByChild.get(sessionId);

      if (parentId) {
        out.parentByChild.set(sessionId, parentId);
        let set = out.childrenByParent.get(parentId);
        if (!set) {
          set = new Set();
          out.childrenByParent.set(parentId, set);
        }
        set.add(sessionId);
      }

      const ann = readAnnotationSync(geminiDir, effectiveAppDir, sessionId);
      const rawTitle = typeof row.title === "string" && row.title.trim() ? row.title.trim() : undefined;
      const preview = typeof row.preview === "string" && row.preview.trim() ? row.preview.trim() : undefined;
      const updatedAt =
        parseSqliteTimestamp(row.last_modified_time) ??
        conversationFileMtime(geminiDir, [effectiveAppDir, ...searchDirs], sessionId, diskInfo?.filePath);
      const cwd = parseFirstWorkspaceCwd(row.workspace_uris);

      const summary: AgyStoredSummary = {
        sessionId,
        appDataDir: effectiveAppDir,
        title: ann?.title ?? rawTitle,
        preview,
        cwd,
        updatedAt,
        stepCount: typeof row.step_count === "number" ? row.step_count : 0,
        ...(parentId ? { parentConversationId: parentId } : {}),
        nestingDepth: typeof row.nesting_depth === "number" ? row.nesting_depth : parentId ? 1 : 0,
        notFullyIdle: Boolean(row.not_fully_idle),
        killed: Boolean(row.killed),
        archived: ann?.archived === true,
        hasPrecompactBackup: hasPrecompactEntry(getPrecompactEntries(effectiveAppDir), sessionId),
      };

      const existing = out.summaries.get(sessionId);
      if (!existing) {
        out.summaries.set(sessionId, summary);
        if (isOwnerDb) ownerDbMatched.add(sessionId);
      } else if (isOwnerDb && !ownerDbMatched.has(sessionId)) {
        out.summaries.set(sessionId, {
          ...summary,
          title: summary.title ?? existing.title,
          preview: summary.preview ?? existing.preview,
          cwd: summary.cwd ?? existing.cwd,
          updatedAt: summary.updatedAt ?? existing.updatedAt,
        });
        ownerDbMatched.add(sessionId);
      } else if (!isOwnerDb && ownerDbMatched.has(sessionId)) {
        // Do not let a cross-dir synced copy overwrite the owning DB's appDataDir, timestamp, or title.
        const mergedTitle = existing.title ?? summary.title;
        const mergedPreview = existing.preview ?? summary.preview;
        const mergedCwd = existing.cwd ?? summary.cwd;
        if (mergedTitle !== existing.title || mergedPreview !== existing.preview || mergedCwd !== existing.cwd) {
          out.summaries.set(sessionId, {
            ...existing,
            title: mergedTitle,
            preview: mergedPreview,
            cwd: mergedCwd,
          });
        }
      } else if (summary.updatedAt && (!existing.updatedAt || summary.updatedAt > existing.updatedAt)) {
        out.summaries.set(sessionId, {
          ...summary,
          title: summary.title ?? existing.title,
          preview: summary.preview ?? existing.preview,
          cwd: summary.cwd ?? existing.cwd,
        });
      }
    }
  } catch {
    // Graceful fallback if DB is temporarily busy or unavailable
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
  }
}

export function readStoreIndex(
  geminiDir: string = path.join(os.homedir(), ".gemini"),
  appDataDirs: readonly string[] = [DEFAULT_PRIMARY_APP_DATA_DIR, DEFAULT_SECONDARY_APP_DATA_DIR],
): StoreIndexSnapshot {
  const index: StoreIndexSnapshot = {
    summaries: new Map(),
    parentByChild: new Map(),
    childrenByParent: new Map(),
  };

  // Pre-scan real trajectory files on disk once per appDataDir so cross-dir summary copies cannot
  // misattribute a session to the wrong worker.
  const diskFilesById = new Map<string, DiskConversationFileInfo>();
  for (const dir of appDataDirs) {
    const convDir = path.join(geminiDir, dir, "conversations");
    try {
      for (const file of readdirSync(convDir)) {
        const match = /^([0-9a-f-]{8,})\.(?:pb|sqlite|db)$/iu.exec(file);
        if (!match) continue;
        const sessionId = match[1]!;
        if (!diskFilesById.has(sessionId)) {
          diskFilesById.set(sessionId, { dir, filePath: path.join(convDir, file) });
        }
      }
    } catch {
      // directory absent
    }
  }

  const precompactByDir = new Map<string, string[]>();
  const ownerDbMatched = new Set<string>();
  for (const dir of appDataDirs) {
    readSingleDbSummaries(geminiDir, dir, index, appDataDirs, diskFilesById, precompactByDir, ownerDbMatched);
  }

  // Fallback discovery from conversations/ for conversations not yet indexed in SQLite
  for (const [sessionId, info] of diskFilesById) {
    if (index.summaries.has(sessionId)) continue;
    try {
      const stat = statSync(info.filePath);
      const ann = readAnnotationSync(geminiDir, info.dir, sessionId);
      const parentId = index.parentByChild.get(sessionId);
      let precompactEntries = precompactByDir.get(info.dir);
      if (!precompactEntries) {
        precompactEntries = listPrecompactEntriesSync(geminiDir, info.dir);
        precompactByDir.set(info.dir, precompactEntries);
      }
      index.summaries.set(sessionId, {
        sessionId,
        appDataDir: info.dir,
        title: ann?.title,
        updatedAt: stat.mtime.toISOString(),
        stepCount: 0,
        ...(parentId ? { parentConversationId: parentId } : {}),
        nestingDepth: parentId ? 1 : 0,
        notFullyIdle: false,
        killed: false,
        archived: ann?.archived === true,
        hasPrecompactBackup: hasPrecompactEntry(precompactEntries, sessionId),
      });
    } catch {
      // file disappeared mid-scan
    }
  }

  return index;
}

/**
 * Fast targeted lookup of child subagent conversation IDs for a single parent session, avoiding a
 * full `readStoreIndex()` scan of every conversation on disk during session hydration.
 */
export function readChildConversationIdsSync(
  geminiDir: string,
  appDataDirs: readonly string[],
  parentSessionId: string,
): Set<string> {
  const children = new Set<string>();
  for (const dir of appDataDirs) {
    const dbPath = path.join(geminiDir, dir, "conversation_summaries.db");
    if (!existsSync(dbPath)) continue;
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(dbPath, { open: true, readOnly: true });
      try {
        const rows = db
          .prepare("SELECT conversation_id FROM conversation_parents WHERE parent_id = ?")
          .all(parentSessionId) as Array<{ conversation_id?: unknown }>;
        for (const row of rows) {
          if (typeof row.conversation_id === "string" && row.conversation_id.trim()) {
            children.add(row.conversation_id.trim());
          }
        }
      } catch {
        // conversation_parents table may not exist
      }
      try {
        const rows = db
          .prepare("SELECT conversation_id FROM conversation_summaries WHERE parent_conversation_id = ?")
          .all(parentSessionId) as Array<{ conversation_id?: unknown }>;
        for (const row of rows) {
          if (typeof row.conversation_id === "string" && row.conversation_id.trim()) {
            children.add(row.conversation_id.trim());
          }
        }
      } catch {
        // schema fallback
      }
    } catch {
      // DB busy or unavailable
    } finally {
      try {
        db?.close();
      } catch {
        // ignore close errors
      }
    }
  }
  return children;
}

export function inferSessionAppDataDir(
  geminiDir: string,
  sessionId: string,
  preferredDirs: readonly string[] = [DEFAULT_PRIMARY_APP_DATA_DIR, DEFAULT_SECONDARY_APP_DATA_DIR],
): string | undefined {
  // Prefer a directory that actually holds the conversation trajectory file before falling back
  // to brain/annotations directories.
  const convDir = findConversationFileAppDataDir(geminiDir, sessionId, preferredDirs);
  if (convDir) return convDir;
  for (const dir of preferredDirs) {
    const base = path.join(geminiDir, dir);
    if (
      existsSync(path.join(base, "brain", sessionId)) ||
      existsSync(path.join(base, "annotations", `${sessionId}.pbtxt`))
    ) {
      return dir;
    }
  }
  return undefined;
}

export async function deleteIdleConversationFiles(
  geminiDir: string,
  appDataDir: string,
  sessionId: string,
  childIds: readonly string[] = [],
): Promise<void> {
  const index = readStoreIndex(geminiDir, [appDataDir]);
  const subtree = [...childIds, sessionId];
  for (const id of subtree) {
    const summary = index.summaries.get(id);
    if (summary?.notFullyIdle) {
      throw new AapError("busy", `Conversation ${id} is currently active in Antigravity (${appDataDir})`, {
        retryable: true,
      });
    }
  }

  const base = path.join(geminiDir, appDataDir);
  let removedAny = false;
  for (const id of subtree) {
    for (const sub of ["conversations", "conversations_precompact"] as const) {
      const folder = path.join(base, sub);
      try {
        const files = await fs.readdir(folder);
        for (const name of files) {
          if (name === id || name.startsWith(`${id}.`)) {
            await fs.rm(path.join(folder, name), { force: true });
            removedAny = true;
          }
        }
      } catch {
        // folder may not exist
      }
    }
    const annFile = path.join(base, "annotations", `${id}.pbtxt`);
    try {
      await fs.rm(annFile, { force: true });
      removedAny = true;
    } catch {
      // ignore
    }
  }

  if (!removedAny && !index.summaries.has(sessionId)) {
    throw new AapError("not_found", `Conversation not found: ${sessionId}`);
  }
}

// ── Transcript Fallback & Subagent Parser (`brain/<id>/.system_generated/logs/transcript.jsonl`) ───────────────

interface TranscriptToolCall {
  name?: string;
  args?: Record<string, unknown>;
}

interface TranscriptStep {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  model?: string;
  input_tokens?: number;
  cache_read_tokens?: number;
  output_tokens?: number;
  thinking?: string;
  content?: string;
  response?: string;
  error?: string;
  tool_calls?: TranscriptToolCall[];
  media?: Array<{ mime_type?: string; uri?: string }>;
  exit_code?: number;
}

export interface DiscoveredSubagentRef {
  slotId: string;
  childSessionId: string;
  title: string;
  role?: string;
  typeName?: string;
  /** 0-based index among non-empty USER_INPUT turns where this subagent was invoked (-1 if before any user turn). */
  userTurnIndex?: number;
  /** Cleaned text of the preceding USER_INPUT turn, if any. */
  precedingUserText?: string;
  /** Cleaned text of the next non-empty USER_INPUT turn after this subagent invocation, if any. */
  followingUserText?: string;
}

export interface TranscriptCheckpoint {
  stepIndex: number;
  /** 0-based index among non-empty USER_INPUT turns preceding this checkpoint (-1 if before any user turn). */
  userTurnIndex: number;
  /** Cleaned text of the preceding USER_INPUT turn, if any. */
  precedingUserText?: string;
  /** Cleaned text of the next non-empty USER_INPUT turn after this checkpoint, if any. */
  followingUserText?: string;
  createdAt?: string;
  summary?: string;
  /** Raw Antigravity transcript step status (e.g. `DONE`, `ERROR`, `CANCELED`, `INTERRUPTED`). */
  status?: string;
  /** Approximate pre-compaction context tokens recorded on the checkpoint step (`input_tokens + cache_read_tokens`). */
  preTokens?: number;
}

export interface ParsedTranscriptResult {
  turns: Turn[];
  subagents: DiscoveredSubagentRef[];
  checkpoints: TranscriptCheckpoint[];
  /** Last non-empty model slug observed in `transcript.jsonl` (e.g. `gemini-4-hydrogen-medium`). */
  lastModel?: string;
}

/**
 * Extracts a human-readable summary from an Antigravity `CHECKPOINT` step.
 * Antigravity wraps the generated progress summary inside `<summary>...</summary>` surrounded by
 * internal resumption instructions; prefer the inner `<summary>` body when present.
 */
export function extractAgyCompactionSummary(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const match = /<summary>\s*([\s\S]*?)\s*<\/summary>/iu.exec(trimmed);
  if (match && match[1]?.trim()) {
    return match[1].trim().slice(0, 4000);
  }
  return trimmed.slice(0, 4000);
}

export function cleanUserRequestWrapper(raw: string): string {
  const reqMatch = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/u.exec(raw);
  if (reqMatch) {
    return reqMatch[1]!.trim();
  }
  return raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gu, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gu, "")
    .trim();
}

function transcriptMedia(step: TranscriptStep): ContentPart[] {
  const parts: ContentPart[] = [];
  if (Array.isArray(step.media)) for (const media of step.media) {
    if (typeof media?.uri !== "string") continue;
    try {
      const file = media.uri.startsWith("file:") ? fileURLToPath(media.uri) : media.uri;
      if (path.isAbsolute(file)) parts.push({
        type: "attachment", path: file, ...(typeof media.mime_type === "string" ? { media_type: media.mime_type } : {}),
      });
    } catch { /* Skip only the malformed reference. */ }
  }
  return parts;
}

function unquoteArg(val: unknown): string | undefined {
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      return JSON.parse(trimmed) as string;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function inferTranscriptToolKind(toolName: string): ToolKind {
  const lower = toolName.toLowerCase();
  if (lower.includes("read") || lower.includes("view") || lower.includes("list_dir")) return "read";
  if (lower.includes("edit") || lower.includes("replace")) return "edit";
  if (lower.includes("write") || lower.includes("create")) return "write";
  if (lower.includes("delete") || lower.includes("remove")) return "delete";
  if (lower.includes("command") || lower.includes("exec") || lower.includes("shell") || lower.includes("terminal")) {
    return "execute";
  }
  if (lower.includes("grep") || lower.includes("find") || lower.includes("search")) return "search";
  if (lower.includes("web") || lower.includes("url") || lower.includes("fetch")) return "fetch";
  if (lower.includes("mcp")) return "mcp";
  return "other";
}

function extractSubagentIdFromOutput(output: string): string | undefined {
  const jsonMatch = /"conversationId"\s*:\s*"([0-9a-f-]{8,})"/iu.exec(output);
  if (jsonMatch) return jsonMatch[1];
  const labelMatch = /conversationId[:=\s]+([0-9a-f-]{8,})/iu.exec(output);
  if (labelMatch) return labelMatch[1];
  return undefined;
}

export function parseTranscriptJsonl(rawJsonl: string, fallbackTimestamp = new Date().toISOString()): ParsedTranscriptResult {
  const turns: Turn[] = [];
  const subagents: DiscoveredSubagentRef[] = [];
  const checkpoints: TranscriptCheckpoint[] = [];
  const seenSubagents = new Set<string>();

  let currentTurn: Turn | null = null;
  let nextItemSeq = 0;
  let pendingTools: Array<{ item: ToolItem; isSubagent: boolean; role?: string; typeName?: string }> = [];
  let lastModel: string | undefined;
  let userTurnIndex = -1;
  let lastUserStepIndex: number | null = null;
  let lastUserText: string | undefined;

  const ensureTurn = (startedAt: string): Turn => {
    if (currentTurn) return currentTurn;
    const seq = turns.length + 1;
    currentTurn = {
      id: `turn_${seq}`,
      seq,
      status: "completed",
      started_at: startedAt,
      ended_at: startedAt,
      items: [],
    };
    nextItemSeq = 0;
    pendingTools = [];
    turns.push(currentTurn);
    return currentTurn;
  };

  for (const line of rawJsonl.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let step: TranscriptStep;
    try {
      step = JSON.parse(trimmed) as TranscriptStep;
    } catch {
      continue;
    }

    const ts = typeof step.created_at === "string" && step.created_at ? step.created_at : fallbackTimestamp;
    const stepIdx = typeof step.step_index === "number" ? step.step_index : turns.length;
    if (typeof step.model === "string" && step.model.trim()) {
      lastModel = step.model.trim();
    }

    if (step.type === "USER_INPUT") {
      const text = cleanUserRequestWrapper(typeof step.content === "string" ? step.content : "");
      const parts = transcriptMedia(step);
      if (text) parts.unshift({ type: "text", text });
      if (!parts.length) continue;
      // Antigravity appends a second USER_INPUT line with the same `step_index` when a queued
      // prompt is edited in place. Update the active user turn instead of double-counting it.
      if (typeof step.step_index === "number" && lastUserStepIndex === step.step_index && currentTurn) {
        const firstUser = currentTurn.items.find((it) => it.type === "user");
        if (firstUser && firstUser.type === "user") {
          firstUser.parts = parts;
        }
        for (let i = checkpoints.length - 1; i >= 0; i--) {
          const cp = checkpoints[i]!;
          if (cp.userTurnIndex === userTurnIndex - 1 && cp.followingUserText === lastUserText) {
            cp.followingUserText = text;
          } else {
            break;
          }
        }
        for (let i = subagents.length - 1; i >= 0; i--) {
          const sub = subagents[i]!;
          if (sub.userTurnIndex === userTurnIndex - 1 && sub.followingUserText === lastUserText) {
            sub.followingUserText = text;
          } else {
            break;
          }
        }
        lastUserText = text;
        currentTurn.ended_at = ts;
        continue;
      }
      for (let i = checkpoints.length - 1; i >= 0 && checkpoints[i]!.followingUserText === undefined; i--) {
        checkpoints[i]!.followingUserText = text;
      }
      for (let i = subagents.length - 1; i >= 0 && subagents[i]!.followingUserText === undefined; i--) {
        subagents[i]!.followingUserText = text;
      }
      userTurnIndex += 1;
      lastUserStepIndex = typeof step.step_index === "number" ? step.step_index : null;
      lastUserText = text;
      if (currentTurn) {
        currentTurn.ended_at = currentTurn.ended_at ?? ts;
      }
      const seq = turns.length + 1;
      currentTurn = {
        id: `turn_${seq}`,
        seq,
        status: "completed",
        started_at: ts,
        ended_at: ts,
        items: [
          {
            id: `u_${stepIdx}`,
            seq: 0,
            type: "user",
            parts,
          },
        ],
      };
      nextItemSeq = 1;
      pendingTools = [];
      turns.push(currentTurn);
      continue;
    }

    if (step.type === "CHECKPOINT") {
      const turn = ensureTurn(ts);
      turn.ended_at = ts;
      const summary = extractAgyCompactionSummary(step.content);
      checkpoints.push({
        stepIndex: stepIdx,
        userTurnIndex,
        ...(lastUserText !== undefined ? { precedingUserText: lastUserText } : {}),
        createdAt: ts,
        ...(summary ? { summary } : {}),
      });
      turn.items.push({
        id: `cp_${stepIdx}`,
        seq: nextItemSeq++,
        type: "notice",
        kind: "compaction",
        title: "Conversation compacted",
        ...(summary ? { detail: summary } : {}),
      });
      continue;
    }

    if (step.type === "ERROR_MESSAGE") {
      const turn = ensureTurn(ts);
      turn.ended_at = ts;
      const errText = typeof step.error === "string" && step.error ? step.error : step.content || "Agent error";
      turn.items.push({
        id: `err_${stepIdx}`,
        seq: nextItemSeq++,
        type: "notice",
        kind: "error",
        title: "Error",
        detail: errText,
      });
      continue;
    }

    if (step.type === "PLANNER_RESPONSE") {
      const turn = ensureTurn(ts);
      turn.ended_at = ts;
      if (
        typeof step.input_tokens === "number" ||
        typeof step.output_tokens === "number" ||
        typeof step.cache_read_tokens === "number"
      ) {
        const prev = (turn.ext?.["agy/usage"] as Record<string, number> | undefined) ?? {};
        turn.ext = {
          ...(turn.ext ?? {}),
          "agy/usage": {
            input_tokens: (prev.input_tokens ?? 0) + (step.input_tokens ?? 0),
            output_tokens: (prev.output_tokens ?? 0) + (step.output_tokens ?? 0),
            cache_read_tokens: (prev.cache_read_tokens ?? 0) + (step.cache_read_tokens ?? 0),
          },
        };
      }

      if (typeof step.thinking === "string" && step.thinking.trim()) {
        turn.items.push({
          id: `think_${stepIdx}`,
          seq: nextItemSeq++,
          type: "thinking",
          text: step.thinking,
        });
      }

      if (Array.isArray(step.tool_calls)) {
        for (let i = 0; i < step.tool_calls.length; i++) {
          const tc = step.tool_calls[i]!;
          const toolName = typeof tc.name === "string" && tc.name ? tc.name : "tool";
          const args = tc.args ?? {};
          const pathArg = unquoteArg(args.Path ?? args.path ?? args.AbsolutePath);
          const summaryArg = unquoteArg(args.toolSummary ?? args.Role ?? args.CommandLine);
          const title = summaryArg ? `${toolName}: ${summaryArg}` : pathArg ? `${toolName} ${path.basename(pathArg)}` : toolName;
          const item: ToolItem = {
            id: `tc_${stepIdx}_${i}`,
            seq: nextItemSeq++,
            type: "tool",
            title,
            kind: inferTranscriptToolKind(toolName),
            status: "completed",
            ...(Object.keys(args).length > 0 ? { input: args } : {}),
            ...(pathArg ? { locations: [{ path: pathArg }] } : {}),
          };
          turn.items.push(item);
          pendingTools.push({
            item,
            isSubagent: toolName === "invoke_subagent",
            role: unquoteArg(args.Role),
            typeName: unquoteArg(args.TypeName),
          });
        }
      }

      const replyText =
        (typeof step.response === "string" && step.response) ||
        (typeof step.content === "string" && step.content) ||
        "";
      if (replyText.trim()) {
        turn.items.push({
          id: `msg_${stepIdx}`,
          seq: nextItemSeq++,
          type: "message",
          parts: [{ type: "text", text: replyText }],
        });
      }
      continue;
    }

    if (step.type === "GENERIC" && pendingTools.length > 0) {
      const pending = pendingTools.shift()!;
      const output = typeof step.content === "string" ? step.content : "";
      if (step.status === "ERROR" || step.status === "CANCELED" || step.error) pending.item.status = "failed";
      if (typeof step.exit_code === "number" && pending.item.kind === "execute") {
        pending.item.output = { output, exit_code: step.exit_code, ...(step.error ? { error: step.error } : {}) };
      } else if (output || step.error) pending.item.output = step.error || output;
      if (pending.isSubagent) {
        const childId = extractSubagentIdFromOutput(output);
        if (childId && !seenSubagents.has(childId)) {
          seenSubagents.add(childId);
          const slotId = `subagent:${childId}`;
          const title = pending.role || pending.typeName || `Subagent ${childId.slice(0, 8)}`;
          subagents.push({
            slotId,
            childSessionId: childId,
            title,
            ...(pending.role ? { role: pending.role } : {}),
            ...(pending.typeName ? { typeName: pending.typeName } : {}),
            userTurnIndex,
            ...(lastUserText !== undefined ? { precedingUserText: lastUserText } : {}),
          });
          const turn = ensureTurn(ts);
          turn.items.push({
            id: `slotref_${childId}`,
            seq: nextItemSeq++,
            type: "slot_ref",
            slot_id: slotId,
            title,
            ...(pending.role ? { role: pending.role } : {}),
          });
        }
      }
    }
  }

  return { turns, subagents, checkpoints, ...(lastModel ? { lastModel } : {}) };
}

function candidateTranscriptPaths(
  geminiDir: string,
  appDataDir: string,
  sessionId: string,
  extraAppDataDirs: readonly string[] = [],
): string[] {
  const dirs = [appDataDir, ...extraAppDataDirs.filter((d) => d && d !== appDataDir)];
  const paths: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string) => {
    if (!seen.has(candidate)) {
      seen.add(candidate);
      paths.push(candidate);
    }
  };
  for (const dir of dirs) {
    add(path.join(geminiDir, dir, "brain", sessionId, ".system_generated", "logs", "transcript.jsonl"));
  }
  add(path.join(geminiDir, "brain", sessionId, ".system_generated", "logs", "transcript.jsonl"));
  return paths;
}

export function hasTranscriptFileSync(
  geminiDir: string,
  appDataDir: string,
  sessionId: string,
  extraAppDataDirs: readonly string[] = [],
): boolean {
  for (const transcriptPath of candidateTranscriptPaths(geminiDir, appDataDir, sessionId, extraAppDataDirs)) {
    if (existsSync(transcriptPath)) return true;
  }
  return false;
}

export function resolveTranscriptPathSync(
  geminiDir: string,
  appDataDir: string,
  sessionId: string,
  extraAppDataDirs: readonly string[] = [],
): string | null {
  for (const transcriptPath of candidateTranscriptPaths(geminiDir, appDataDir, sessionId, extraAppDataDirs)) {
    if (existsSync(transcriptPath)) return transcriptPath;
  }
  return null;
}

export function readTranscriptFileSizeSync(transcriptPath: string | null): number {
  if (!transcriptPath) return 0;
  try {
    return statSync(transcriptPath).size;
  } catch {
    return 0;
  }
}

function checkpointPreTokens(step: TranscriptStep): number | undefined {
  const input = typeof step.input_tokens === "number" && Number.isFinite(step.input_tokens) ? Math.max(0, Math.trunc(step.input_tokens)) : 0;
  const cached =
    typeof step.cache_read_tokens === "number" && Number.isFinite(step.cache_read_tokens)
      ? Math.max(0, Math.trunc(step.cache_read_tokens))
      : 0;
  const total = input + cached;
  return total > 0 ? total : undefined;
}

/**
 * Incrementally reads newly appended newline-terminated `CHECKPOINT` steps from `transcript.jsonl`
 * starting at `fromOffset` bytes. Avoids re-reading multi-megabyte transcripts during live turns.
 */
export async function readTranscriptCheckpointsTail(
  transcriptPath: string,
  fromOffset: number,
  fallbackTimestamp = new Date().toISOString(),
): Promise<{ nextOffset: number; checkpoints: TranscriptCheckpoint[] }> {
  let fileSize = 0;
  try {
    const st = await fs.stat(transcriptPath);
    fileSize = st.size;
  } catch {
    return { nextOffset: fromOffset, checkpoints: [] };
  }
  const start = fileSize < fromOffset ? 0 : Math.max(0, fromOffset);
  if (fileSize <= start) {
    return { nextOffset: start, checkpoints: [] };
  }

  const MAX_TAIL_CHUNK = 4 * 1024 * 1024;
  const toRead = Math.min(fileSize - start, MAX_TAIL_CHUNK);
  const fh = await fs.open(transcriptPath, "r");
  let bytesRead = 0;
  const buf = Buffer.allocUnsafe(toRead);
  try {
    const res = await fh.read(buf, 0, toRead, start);
    bytesRead = res.bytesRead;
  } finally {
    await fh.close();
  }
  if (bytesRead <= 0) {
    return { nextOffset: start, checkpoints: [] };
  }

  const slice = buf.subarray(0, bytesRead);
  const lastNewline = slice.lastIndexOf(0x0a);
  if (lastNewline < 0) {
    // Line is still being flushed; wait until newline arrives.
    return { nextOffset: start, checkpoints: [] };
  }

  const chunk = slice.subarray(0, lastNewline).toString("utf8");
  const nextOffset = start + lastNewline + 1;
  const checkpoints: TranscriptCheckpoint[] = [];
  for (const rawLine of chunk.split("\n")) {
    const line = rawLine.trim();
    if (!line || !line.includes('"CHECKPOINT"')) continue;
    let step: TranscriptStep;
    try {
      step = JSON.parse(line) as TranscriptStep;
    } catch {
      continue;
    }
    if (step.type !== "CHECKPOINT") continue;
    const ts = typeof step.created_at === "string" && step.created_at ? step.created_at : fallbackTimestamp;
    const stepIdx = typeof step.step_index === "number" ? step.step_index : checkpoints.length;
    const summary = extractAgyCompactionSummary(step.content);
    const status = typeof step.status === "string" && step.status.trim() ? step.status.trim().toUpperCase() : undefined;
    const preTokens = checkpointPreTokens(step);
    checkpoints.push({
      stepIndex: stepIdx,
      userTurnIndex: -1,
      createdAt: ts,
      ...(summary ? { summary } : {}),
      ...(status ? { status } : {}),
      ...(preTokens !== undefined ? { preTokens } : {}),
    });
  }
  return { nextOffset, checkpoints };
}

export interface ParsedTranscriptMetadata {
  subagents: DiscoveredSubagentRef[];
  checkpoints: TranscriptCheckpoint[];
  lastModel?: string;
}

/**
 * Lightweight scan of `transcript.jsonl` that extracts only compaction checkpoints, subagent
 * references, and the last concrete model slug — skipping `JSON.parse` on bulk tool outputs and
 * normal planner responses that `session/load` has already replayed.
 */
export function parseTranscriptMetadataJsonl(
  rawJsonl: string,
  fallbackTimestamp = new Date().toISOString(),
): ParsedTranscriptMetadata {
  const subagents: DiscoveredSubagentRef[] = [];
  const checkpoints: TranscriptCheckpoint[] = [];
  const seenSubagents = new Set<string>();
  const lines = rawJsonl.split("\n");

  let lastModel: string | undefined;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!line || !line.includes('"model"')) continue;
    try {
      const step = JSON.parse(line) as { model?: unknown };
      if (typeof step.model === "string" && step.model.trim()) {
        lastModel = step.model.trim();
        break;
      }
    } catch {
      // skip malformed line
    }
  }

  let userTurnIndex = -1;
  let lastUserStepIndex: number | null = null;
  let lastUserText: string | undefined;
  let pendingTools: Array<{ isSubagent: boolean; role?: string; typeName?: string }> = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;

    const isUser = line.includes('"USER_INPUT"');
    const isCheckpoint = !isUser && line.includes('"CHECKPOINT"');
    const isInvokeSubagent = !isUser && !isCheckpoint && line.includes('"invoke_subagent"') && line.includes('"PLANNER_RESPONSE"');
    const isGenericWithPending =
      !isUser && !isCheckpoint && !isInvokeSubagent && pendingTools.length > 0 && line.includes('"GENERIC"');

    if (!isUser && !isCheckpoint && !isInvokeSubagent && !isGenericWithPending) continue;

    if (isGenericWithPending) {
      const pending = pendingTools.shift()!;
      if (!pending.isSubagent) continue;
      let step: TranscriptStep;
      try {
        step = JSON.parse(line) as TranscriptStep;
      } catch {
        continue;
      }
      if (step.type !== "GENERIC") continue;
      const output = typeof step.content === "string" ? step.content : "";
      const childId = extractSubagentIdFromOutput(output);
      if (childId && !seenSubagents.has(childId)) {
        seenSubagents.add(childId);
        const slotId = `subagent:${childId}`;
        const title = pending.role || pending.typeName || `Subagent ${childId.slice(0, 8)}`;
        subagents.push({
          slotId,
          childSessionId: childId,
          title,
          ...(pending.role ? { role: pending.role } : {}),
          ...(pending.typeName ? { typeName: pending.typeName } : {}),
          userTurnIndex,
          ...(lastUserText !== undefined ? { precedingUserText: lastUserText } : {}),
        });
      }
      continue;
    }

    let step: TranscriptStep;
    try {
      step = JSON.parse(line) as TranscriptStep;
    } catch {
      continue;
    }

    if (step.type === "USER_INPUT") {
      const text = cleanUserRequestWrapper(typeof step.content === "string" ? step.content : "");
      if (!text && !transcriptMedia(step).length) continue;
      if (typeof step.step_index === "number" && lastUserStepIndex === step.step_index) {
        for (let j = checkpoints.length - 1; j >= 0; j--) {
          const cp = checkpoints[j]!;
          if (cp.userTurnIndex === userTurnIndex - 1 && cp.followingUserText === lastUserText) {
            cp.followingUserText = text;
          } else {
            break;
          }
        }
        for (let j = subagents.length - 1; j >= 0; j--) {
          const sub = subagents[j]!;
          if (sub.userTurnIndex === userTurnIndex - 1 && sub.followingUserText === lastUserText) {
            sub.followingUserText = text;
          } else {
            break;
          }
        }
        lastUserText = text;
        continue;
      }
      for (let j = checkpoints.length - 1; j >= 0 && checkpoints[j]!.followingUserText === undefined; j--) {
        checkpoints[j]!.followingUserText = text;
      }
      for (let j = subagents.length - 1; j >= 0 && subagents[j]!.followingUserText === undefined; j--) {
        subagents[j]!.followingUserText = text;
      }
      userTurnIndex += 1;
      lastUserStepIndex = typeof step.step_index === "number" ? step.step_index : null;
      lastUserText = text;
      pendingTools = [];
      continue;
    }

    if (step.type === "CHECKPOINT") {
      const ts = typeof step.created_at === "string" && step.created_at ? step.created_at : fallbackTimestamp;
      const stepIdx = typeof step.step_index === "number" ? step.step_index : checkpoints.length;
      const summary = extractAgyCompactionSummary(step.content);
      const status = typeof step.status === "string" && step.status.trim() ? step.status.trim().toUpperCase() : undefined;
      const preTokens = checkpointPreTokens(step);
      checkpoints.push({
        stepIndex: stepIdx,
        userTurnIndex,
        ...(lastUserText !== undefined ? { precedingUserText: lastUserText } : {}),
        createdAt: ts,
        ...(summary ? { summary } : {}),
        ...(status ? { status } : {}),
        ...(preTokens !== undefined ? { preTokens } : {}),
      });
      continue;
    }

    if (step.type === "PLANNER_RESPONSE" && Array.isArray(step.tool_calls)) {
      for (const tc of step.tool_calls) {
        const toolName = typeof tc.name === "string" && tc.name ? tc.name : "tool";
        const args = tc.args ?? {};
        pendingTools.push({
          isSubagent: toolName === "invoke_subagent",
          role: unquoteArg(args.Role),
          typeName: unquoteArg(args.TypeName),
        });
      }
    }
  }

  return { subagents, checkpoints, ...(lastModel ? { lastModel } : {}) };
}

export async function readTranscriptMetadata(
  geminiDir: string,
  appDataDir: string,
  sessionId: string,
  extraAppDataDirs: readonly string[] = [],
): Promise<ParsedTranscriptMetadata | null> {
  for (const transcriptPath of candidateTranscriptPaths(geminiDir, appDataDir, sessionId, extraAppDataDirs)) {
    try {
      const [raw, stat] = await Promise.all([fs.readFile(transcriptPath, "utf8"), fs.stat(transcriptPath)]);
      return parseTranscriptMetadataJsonl(raw, stat.mtime.toISOString());
    } catch {
      // try next layout
    }
  }
  return null;
}

export async function readTranscriptFile(
  geminiDir: string,
  appDataDir: string,
  sessionId: string,
  extraAppDataDirs: readonly string[] = [],
): Promise<ParsedTranscriptResult | null> {
  for (const transcriptPath of candidateTranscriptPaths(geminiDir, appDataDir, sessionId, extraAppDataDirs)) {
    try {
      const [raw, stat] = await Promise.all([fs.readFile(transcriptPath, "utf8"), fs.stat(transcriptPath)]);
      return parseTranscriptJsonl(raw, stat.mtime.toISOString());
    } catch {
      // try next layout
    }
  }
  return null;
}

/**
 * Fast tail scan of `transcript.jsonl` to recover the last concrete model slug used in a conversation.
 * Needed because `agy acp`'s `session/load` resets `configOptions` to the process default (`gemini-4-neon-high`).
 */
export async function readTranscriptLastModel(
  geminiDir: string,
  appDataDir: string,
  sessionId: string,
  extraAppDataDirs: readonly string[] = [],
): Promise<string | undefined> {
  for (const transcriptPath of candidateTranscriptPaths(geminiDir, appDataDir, sessionId, extraAppDataDirs)) {
    let raw: string;
    try {
      raw = await fs.readFile(transcriptPath, "utf8");
    } catch {
      continue;
    }
    const lines = raw.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!.trim();
      if (!line || !line.includes('"model"')) continue;
      try {
        const step = JSON.parse(line) as { model?: unknown };
        if (typeof step.model === "string" && step.model.trim()) {
          return step.model.trim();
        }
      } catch {
        // skip malformed line
      }
    }
    return undefined;
  }
  return undefined;
}

// ── Polymorphic Brain Slots (Documents, Task Logs, Subagent Timelines) ─────────────────────────────────────────

export interface BrainDocumentSlot {
  summary: SlotSummary & { kind: "document" };
  mimeType: string;
  content: string;
}

export interface BrainLogSlot {
  summary: SlotSummary & { kind: "log" };
  text: string;
  truncated: boolean;
}

export interface BrainSubagentSlot {
  summary: SlotSummary & { kind: "timeline" };
  childSessionId: string;
  turns: Turn[];
}

export interface BrainSlotsSnapshot {
  documents: BrainDocumentSlot[];
  logs: BrainLogSlot[];
  subagents: BrainSubagentSlot[];
}

export interface BrainSlotSummaryDescriptor {
  summary: SlotSummary;
  filePath?: string;
  childSessionId?: string;
  subagentRef?: DiscoveredSubagentRef;
}

export interface BrainSlotSummariesSnapshot {
  documents: Array<BrainSlotSummaryDescriptor & { summary: SlotSummary & { kind: "document" }; filePath: string }>;
  logs: Array<BrainSlotSummaryDescriptor & { summary: SlotSummary & { kind: "log" }; filePath: string }>;
  subagents: Array<BrainSlotSummaryDescriptor & { summary: SlotSummary & { kind: "timeline" }; childSessionId: string }>;
}

/**
 * Fast metadata-only scan of brain slots (`*.md` artifacts, `.system_generated/tasks/*.log`, and
 * subagent children). Uses parallel `stat` calls without eagerly reading hundreds of task logs or
 * parsing child transcripts; individual slot bodies are loaded on demand via `readBrainDocumentSlot`,
 * `readBrainLogSlot`, and `readBrainSubagentSlot`.
 */
export async function readBrainSlotSummaries(
  geminiDir: string,
  appDataDir: string,
  sessionId: string,
  knownChildIds: ReadonlySet<string> = new Set(),
  subagentMeta: ReadonlyMap<string, DiscoveredSubagentRef> = new Map(),
): Promise<BrainSlotSummariesSnapshot> {
  const brainDir = path.join(geminiDir, appDataDir, "brain", sessionId);
  const tasksDir = path.join(brainDir, ".system_generated", "tasks");

  const [docEntries, logEntries] = await Promise.all([
    fs.readdir(brainDir, { withFileTypes: true }).catch(() => []),
    fs.readdir(tasksDir, { withFileTypes: true }).catch(() => []),
  ]);

  const docCandidates = docEntries.filter(
    (ent) => ent.isFile() && ent.name.endsWith(".md") && !ent.name.endsWith(".resolved") && !ent.name.includes(".metadata"),
  );
  const logCandidates = logEntries.filter((ent) => ent.isFile() && ent.name.endsWith(".log"));

  const [docResults, logResults] = await Promise.all([
    Promise.all(
      docCandidates.map(async (ent) => {
        const fullPath = path.join(brainDir, ent.name);
        const stat = await fs.stat(fullPath).catch(() => null);
        if (!stat || stat.size > MAX_DOC_SLOT_BYTES) return null;
        return {
          summary: {
            id: `artifact:${ent.name}`,
            kind: "document" as const,
            role: "artifact",
            title: ent.name,
            status: "ready" as const,
            summary: `${stat.size} bytes`,
            updated_at: stat.mtime.toISOString(),
          },
          filePath: fullPath,
        };
      }),
    ),
    Promise.all(
      logCandidates.map(async (ent) => {
        const fullPath = path.join(tasksDir, ent.name);
        const stat = await fs.stat(fullPath).catch(() => null);
        if (!stat) return null;
        const taskName = ent.name.replace(/\.log$/u, "");
        return {
          summary: {
            id: `task:${taskName}`,
            kind: "log" as const,
            role: "terminal",
            title: taskName,
            status: "completed" as const,
            summary: `${stat.size} bytes`,
            updated_at: stat.mtime.toISOString(),
          },
          filePath: fullPath,
        };
      }),
    ),
  ]);

  const documents = docResults.filter((item): item is NonNullable<typeof item> => item !== null);
  const logs = logResults.filter((item): item is NonNullable<typeof item> => item !== null);

  const childIds = new Set<string>(knownChildIds);
  for (const ref of subagentMeta.values()) {
    childIds.add(ref.childSessionId);
  }
  const subagents = await Promise.all(
    [...childIds].map(async (childId) => {
      const ann = readAnnotationSync(geminiDir, appDataDir, childId);
      const ref = subagentMeta.get(childId);
      const title = ref?.title ?? ann?.title ?? `Subagent ${childId.slice(0, 8)}`;
      const transcriptPath = path.join(geminiDir, appDataDir, "brain", childId, ".system_generated", "logs", "transcript.jsonl");
      const stat = await fs.stat(transcriptPath).catch(() => null);
      return {
        summary: {
          id: `subagent:${childId}`,
          kind: "timeline" as const,
          role: ref?.role ?? ref?.typeName ?? "subagent",
          title,
          status: "completed" as const,
          updated_at: stat ? stat.mtime.toISOString() : new Date().toISOString(),
        },
        childSessionId: childId,
        ...(ref ? { subagentRef: ref } : {}),
      };
    }),
  );

  return { documents, logs, subagents };
}

export async function readBrainDocumentSlot(
  filePath: string,
  name: string,
): Promise<BrainDocumentSlot | null> {
  const stat = await fs.stat(filePath).catch(() => null);
  if (!stat || stat.size > MAX_DOC_SLOT_BYTES) return null;
  const content = await fs.readFile(filePath, "utf8").catch(() => null);
  if (content === null) return null;
  const lines = content.split("\n").length;
  return {
    summary: {
      id: `artifact:${name}`,
      kind: "document",
      role: "artifact",
      title: name,
      status: "ready",
      summary: `${lines} lines`,
      updated_at: stat.mtime.toISOString(),
    },
    mimeType: "text/markdown",
    content,
  };
}

export async function readBrainLogSlot(
  filePath: string,
  taskName: string,
): Promise<BrainLogSlot | null> {
  const stat = await fs.stat(filePath).catch(() => null);
  if (!stat) return null;
  let text: string;
  let truncated = false;
  if (stat.size > MAX_LOG_SLOT_BYTES) {
    const fh = await fs.open(filePath, "r");
    try {
      const buf = Buffer.alloc(MAX_LOG_SLOT_BYTES);
      await fh.read(buf, 0, MAX_LOG_SLOT_BYTES, stat.size - MAX_LOG_SLOT_BYTES);
      text = buf.toString("utf8");
      truncated = true;
    } finally {
      await fh.close();
    }
  } else {
    text = await fs.readFile(filePath, "utf8").catch(() => "");
  }
  return {
    summary: {
      id: `task:${taskName}`,
      kind: "log",
      role: "terminal",
      title: taskName,
      status: "completed",
      summary: `${stat.size} bytes`,
      updated_at: stat.mtime.toISOString(),
    },
    text,
    truncated,
  };
}

export async function readBrainSubagentSlot(
  geminiDir: string,
  appDataDir: string,
  childId: string,
  ref?: DiscoveredSubagentRef,
): Promise<BrainSubagentSlot> {
  const childParsed = await readTranscriptFile(geminiDir, appDataDir, childId);
  const ann = readAnnotationSync(geminiDir, appDataDir, childId);
  const title = ref?.title ?? ann?.title ?? `Subagent ${childId.slice(0, 8)}`;
  const turns = childParsed?.turns ?? [];
  const lastTurn = turns[turns.length - 1];
  return {
    summary: {
      id: `subagent:${childId}`,
      kind: "timeline",
      role: ref?.role ?? ref?.typeName ?? "subagent",
      title,
      status: "completed",
      summary: `${turns.length} turn(s)`,
      updated_at: lastTurn?.ended_at ?? lastTurn?.started_at ?? new Date().toISOString(),
    },
    childSessionId: childId,
    turns,
  };
}

export async function readBrainSlots(
  geminiDir: string,
  appDataDir: string,
  sessionId: string,
  knownChildIds: ReadonlySet<string> = new Set(),
  subagentMeta: ReadonlyMap<string, DiscoveredSubagentRef> = new Map(),
): Promise<BrainSlotsSnapshot> {
  const summaries = await readBrainSlotSummaries(geminiDir, appDataDir, sessionId, knownChildIds, subagentMeta);
  const [docs, logs, subagents] = await Promise.all([
    Promise.all(summaries.documents.map((d) => readBrainDocumentSlot(d.filePath, d.summary.title))),
    Promise.all(summaries.logs.map((l) => readBrainLogSlot(l.filePath, l.summary.title))),
    Promise.all(summaries.subagents.map((s) => readBrainSubagentSlot(geminiDir, appDataDir, s.childSessionId, s.subagentRef))),
  ]);
  return {
    documents: docs.filter((item): item is BrainDocumentSlot => item !== null),
    logs: logs.filter((item): item is BrainLogSlot => item !== null),
    subagents,
  };
}

// ── Debounced Filesystem Watchers ──────────────────────────────────────────────────────────────────────────────

export function watchDirectoriesDebounced(
  dirs: readonly string[],
  onChange: () => void,
  debounceMs = 250,
): () => void {
  const watchers: FSWatcher[] = [];
  let timer: NodeJS.Timeout | null = null;
  let closed = false;

  const schedule = () => {
    if (closed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (!closed) onChange();
    }, debounceMs);
    timer.unref();
  };

  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    try {
      const watcher = watch(dir, { persistent: false }, schedule);
      watcher.on("error", () => {
        // ignore transient directory deletion/rename errors
      });
      watchers.push(watcher);
    } catch {
      // ignore unwatched dirs
    }
  }

  return () => {
    closed = true;
    if (timer) clearTimeout(timer);
    timer = null;
    for (const w of watchers) {
      try {
        w.close();
      } catch {
        // ignore
      }
    }
  };
}
