import { readFile } from "node:fs/promises";
import { extname } from "node:path";

import {
  cap,
  type ChecklistEntry,
  type CommandInvocation,
  type ContentPart,
  type Selection,
  type SelectionValue,
  type SessionCapabilities,
  type ToolItem,
  type ToolKind,
  type Turn,
} from "@anywhere-labs/aap";
import { formatSlashCommandLine } from "@anywhere-labs/aap/adapters";
import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";

type ModeTone = "accent" | "warning" | "danger";

export const CLAUDE_MODES: ReadonlyArray<{ value: string; label: string; description: string; tone?: ModeTone }> = [
  { value: "default", label: "Ask", description: "Ask before editing files or running commands" },
  { value: "acceptEdits", label: "Accept edits", description: "Auto-accept file edits, ask for commands", tone: "accent" },
  { value: "plan", label: "Plan", description: "Read-only planning, no tool execution" },
  { value: "auto", label: "Auto", description: "A classifier approves or denies each call", tone: "warning" },
  { value: "dontAsk", label: "Don't ask", description: "Deny anything that is not pre-approved", tone: "warning" },
  { value: "bypassPermissions", label: "Bypass", description: "Skip all permission checks", tone: "danger" },
];

export const EFFORT_LABELS: Record<string, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

/**
 * A model as people say it: "Opus 5.5". The SDK names the family ("Opus") and the wire id names the version
 * (`claude-opus-5-5`), so the version comes from the id; a model without one keeps its display name.
 */
export function modelLabel(m: ModelInfo): string {
  const id = (m.resolvedModel ?? "").replace(/^claude-/u, "").replace(/-\d{8}$/u, "");
  const parts = id.split("-").filter(Boolean);
  const at = parts.findIndex((p) => /^\d/u.test(p));
  if (at > 0) {
    const family = parts
      .slice(0, at)
      .map((w) => `${w.charAt(0).toUpperCase()}${w.slice(1)}`)
      .join(" ");
    return `${family} ${parts.slice(at).join(".")}`;
  }
  return m.displayName;
}

/** Model, effort and mode pickers for a session that does not exist yet, straight from the SDK's initialize reply. */
export function buildPreSessionSelections(
  models: readonly ModelInfo[],
  draft: Record<string, SelectionValue> = {},
  defaultMode: string = "default",
): Selection[] {
  const selections: Selection[] = [];
  const pool = [...models];
  const wanted = typeof draft.model === "string" ? draft.model : undefined;
  const selected = pool.find(m => m.value === wanted) ?? pool.find(m => m.value === "default");
  if (pool.length > 0) {
    selections.push({
      id: "model",
      kind: "single",
      role: "model",
      label: "Model",
      placement: "primary",
      ...(selected ? { value: selected.value } : {}),
      options: pool.map((m) => ({
        value: m.value,
        label: m.value === "default" ? m.displayName : modelLabel(m),
        ...(m.description ? { description: m.description } : {}),
      })),
    });
    const EFFORT_ORDER = ["off", "none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
    const rawLevels = selected?.supportsEffort ? (selected.supportedEffortLevels ?? []) : [];
    const levels = [...rawLevels].sort((a, b) => {
      const ai = EFFORT_ORDER.indexOf(a.toLowerCase() as (typeof EFFORT_ORDER)[number]);
      const bi = EFFORT_ORDER.indexOf(b.toLowerCase() as (typeof EFFORT_ORDER)[number]);
      return (ai === -1 ? EFFORT_ORDER.length : ai) - (bi === -1 ? EFFORT_ORDER.length : bi);
    });
    if (levels.length > 0) {
      // The SDK advertises supported levels, but no default. Leave the flag unset when Claude decides.
      const wantedEffort = draft.effort ?? draft.thought_level;
      const chosen = levels.find(level => level === wantedEffort);
      selections.push({
        id: "effort",
        kind: "single",
        role: "effort",
        label: "Effort",
        placement: "primary",
        ...(chosen ? { value: chosen } : {}),
        options: levels.map((l) => ({ value: l, label: EFFORT_LABELS[l] ?? l })),
      });
    }
  }
  const wantedMode = typeof draft.mode === "string" ? draft.mode : undefined;
  const fallbackMode = CLAUDE_MODES.some((m) => m.value === defaultMode) ? defaultMode : "default";
  const mode = CLAUDE_MODES.some((m) => m.value === wantedMode) ? wantedMode! : fallbackMode;
  selections.push({
    id: "mode",
    kind: "single",
    role: "mode",
    label: "Permissions",
    placement: "primary",
    value: mode,
    options: CLAUDE_MODES.map((m) => ({
      value: m.value,
      label: m.label,
      description: m.description,
      ...(m.tone ? { tone: m.tone } : {}),
    })),
  });
  return selections;
}

export function buildClaudeCapabilities(flags: { running: boolean; checkpointing: boolean }): SessionCapabilities {
  const busy = flags.running;
  return {
    send: busy ? cap(true, false, "turn_running") : cap(true, true),
    steer: busy ? cap(true, true) : cap(true, false, "no_active_turn"),
    queue: busy ? cap(true, true) : cap(true, false, "session_idle"),
    interrupt: busy ? cap(true, true) : cap(true, false, "no_active_turn"),
    rename: cap(true, true),
    delete: busy ? cap(true, false, "turn_running") : cap(true, true),
    fork: busy ? cap(true, false, "turn_running") : cap(true, true),
    rewind: flags.checkpointing ? cap(true, !busy, busy ? "turn_running" : undefined) : cap(false),
    set_selections: cap(true, true),
    run_command: busy ? cap(true, false, "turn_running") : cap(true, true),
    input_image: cap(true, true),
    input_audio: cap(false),
    input_file: cap(true, true),
  };
}

// ── Tools ──────────────────────────────────────────────────────────────────────────────────────────

type Rec = Record<string, unknown>;

export function isRec(v: unknown): v is Rec {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function clip(text: string, max = 120): string {
  const one = text.replace(/\s+/gu, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

export const AGENT_TOOL_NAMES: ReadonlySet<string> = new Set(["Agent", "Task"]);

export function toolKind(name: string): ToolKind {
  if (name.startsWith("mcp__")) return "mcp";
  switch (name) {
    case "Read":
    case "NotebookRead":
      return "read";
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return "edit";
    case "Write":
      return "write";
    case "Bash":
    case "BashOutput":
    case "KillShell":
    case "KillBash":
      return "execute";
    case "Grep":
    case "Glob":
    case "LS":
    case "ToolSearch":
      return "search";
    case "WebFetch":
    case "WebSearch":
      return "fetch";
    default:
      return "other";
  }
}

export function toolTitle(name: string, input: unknown): string {
  const i = isRec(input) ? input : {};
  if (name.startsWith("mcp__")) {
    const [, server, ...rest] = name.split("__");
    return `${server ?? "mcp"}: ${rest.join("__") || name}`;
  }
  switch (name) {
    case "Bash":
      return clip(str(i.description) ?? str(i.command) ?? "Bash");
    case "Read":
    case "Edit":
    case "MultiEdit":
    case "Write":
      return `${name} ${str(i.file_path) ?? ""}`.trim();
    case "NotebookEdit":
      return `Edit ${str(i.notebook_path) ?? "notebook"}`;
    case "Grep":
    case "Glob":
      return clip(`${name} ${str(i.pattern) ?? ""}`.trim());
    case "WebFetch":
      return clip(`Fetch ${str(i.url) ?? ""}`.trim());
    case "WebSearch":
      return clip(`Search ${str(i.query) ?? ""}`.trim());
    case "Agent":
    case "Task":
      return clip(`${str(i.subagent_type) ?? "Agent"}: ${str(i.description) ?? ""}`.replace(/: $/u, ""));
    case "TodoWrite":
      return "Update todos";
    case "ExitPlanMode":
      return "Present plan";
    case "AskUserQuestion":
      return "Ask a question";
    case "Skill":
      return clip(`Skill ${str(i.skill) ?? ""}`.trim());
    default:
      return name;
  }
}

export function toolLocations(input: unknown): ToolItem["locations"] {
  const i = isRec(input) ? input : {};
  const path = str(i.file_path) ?? str(i.notebook_path);
  return path ? [{ path }] : undefined;
}

export function toolDiffs(name: string, input: unknown): ToolItem["diffs"] {
  const i = isRec(input) ? input : {};
  const path = str(i.file_path);
  if (!path) return undefined;
  if (name === "Edit" && typeof i.new_string === "string") {
    return [{ path, ...(typeof i.old_string === "string" ? { old_text: i.old_string } : {}), new_text: i.new_string }];
  }
  if (name === "Write" && typeof i.content === "string") return [{ path, new_text: i.content }];
  if (name === "MultiEdit" && Array.isArray(i.edits)) {
    const diffs = i.edits.flatMap((e) =>
      isRec(e) && typeof e.new_string === "string"
        ? [{ path, ...(typeof e.old_string === "string" ? { old_text: e.old_string } : {}), new_text: e.new_string }]
        : [],
    );
    return diffs.length > 0 ? diffs : undefined;
  }
  return undefined;
}

export function buildToolItem(
  id: string,
  seq: number,
  name: string,
  input: unknown,
  status: ToolItem["status"],
): ToolItem {
  const locations = toolLocations(input);
  const diffs = toolDiffs(name, input);
  return {
    id,
    seq,
    type: "tool",
    title: toolTitle(name, input),
    kind: toolKind(name),
    status,
    ...(input !== undefined ? { input } : {}),
    ...(locations ? { locations } : {}),
    ...(diffs ? { diffs } : {}),
    ext: { "claude/tool": name },
  };
}

/** Text of a `tool_result` block's content (a string, or an array of text / image blocks). */
export function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => (isRec(b) && b.type === "text" && typeof b.text === "string" ? b.text : isRec(b) && b.type === "image" ? "[image]" : ""))
    .filter(Boolean)
    .join("\n");
}

export function todosToEntries(input: unknown): ChecklistEntry[] {
  const todos = isRec(input) && Array.isArray(input.todos) ? input.todos : [];
  return todos.flatMap((t, idx) => {
    if (!isRec(t) || typeof t.content !== "string") return [];
    const status = t.status === "completed" ? "completed" : t.status === "in_progress" ? "in_progress" : "pending";
    const text = status === "in_progress" && typeof t.activeForm === "string" ? t.activeForm : t.content;
    return [{ id: `todo_${idx}`, text, status } as ChecklistEntry];
  });
}

// ── Prompt content ─────────────────────────────────────────────────────────────────────────────────

const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

/** AAP parts → Messages API user content. Images are inlined (the only place base64 exists); other files are @-mentioned. */
export async function partsToClaudeContent(parts: readonly ContentPart[], command?: CommandInvocation): Promise<unknown[]> {
  const blocks: unknown[] = [];
  const text: string[] = [];
  if (command) text.push(formatSlashCommandLine(command));
  for (const part of parts) {
    if (part.type === "text") text.push(part.text);
    else if (part.type === "snippet") {
      text.push(`${part.source_path ? `${part.source_path}\n` : ""}\`\`\`${part.language ?? ""}\n${part.text}\n\`\`\``);
    } else if (part.type === "file_ref") {
      const range = part.start_line ? `#L${part.start_line}${part.end_line ? `-${part.end_line}` : ""}` : "";
      text.push(`@${part.path}${range}`);
    } else {
      const media = part.media_type ?? IMAGE_TYPES[extname(part.path).toLowerCase()];
      if (media && media.startsWith("image/")) {
        const data = (await readFile(part.path)).toString("base64");
        blocks.push({ type: "image", source: { type: "base64", media_type: media, data } });
      } else text.push(`@${part.path}`);
    }
  }
  const joined = text.join("\n").trim();
  if (joined || blocks.length === 0) blocks.push({ type: "text", text: joined });
  return blocks;
}

// ── History ────────────────────────────────────────────────────────────────────────────────────────

const COMMAND_NAME_RE = /<command-name>([\s\S]*?)<\/command-name>/u;
const COMMAND_ARGS_RE = /<command-args>([\s\S]*?)<\/command-args>/u;
const LOCAL_CMD_OUT_RE = /<local-command-(?:stdout|stderr)>([\s\S]*?)<\/local-command-(?:stdout|stderr)>/gu;
const HIDDEN_USER_RE = /^\s*<(local-command-caveat|local-command-stdout|local-command-stderr|system-reminder|task-notification|bash-stdout|bash-stderr)>/u;

/** Extracts visible output from a stored Claude `system/local_command` record (e.g. `<local-command-stdout>...</local-command-stdout>`). */
export function localCommandOutputText(content: unknown): string | null {
  const raw =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.flatMap((b) => (isRec(b) && b.type === "text" && typeof b.text === "string" ? [b.text] : [])).join("\n")
        : "";
  if (!raw.trim()) return null;
  const matches = [...raw.matchAll(LOCAL_CMD_OUT_RE)].map((m) => m[1]!.trim()).filter(Boolean);
  if (matches.length > 0) return matches.join("\n\n");
  if (/<local-command-(?:stdout|stderr)>/u.test(raw)) return null;
  return raw.trim();
}

/** What a stored user message shows as: `null` for bookkeeping entries the CLI wrote on the user's behalf. */
export function userTextToParts(content: unknown): ContentPart[] | null {
  const texts: string[] = [];
  let images = 0;
  if (typeof content === "string") texts.push(content);
  else if (Array.isArray(content)) {
    for (const b of content) {
      if (!isRec(b)) continue;
      if (b.type === "text" && typeof b.text === "string") texts.push(b.text);
      else if (b.type === "image") images += 1;
    }
  }
  const visible = texts.filter((t) => !HIDDEN_USER_RE.test(t));
  let text = visible.join("\n").trim();
  const cmd = COMMAND_NAME_RE.exec(text);
  if (cmd) {
    const args = COMMAND_ARGS_RE.exec(text)?.[1]?.trim();
    text = `${cmd[1]!.trim()}${args ? ` ${args}` : ""}`;
  }
  if (!text && images === 0) return null;
  const parts: ContentPart[] = [];
  if (text) parts.push({ type: "text", text });
  for (let i = 0; i < images; i += 1) parts.push({ type: "text", text: "[image]" });
  return parts;
}

/** How Claude Code opens the summary it writes for a compacted conversation. */
export const COMPACTION_MARKER = "This session is being continued from a previous conversation";

/** The summary part of a compaction message, without Claude's boilerplate intro; `null` for anything else. */
export function compactSummaryText(content: unknown): string | null {
  const parts = userTextToParts(content);
  const text = parts?.map((p) => (p.type === "text" ? p.text : "")).join("\n").trim() ?? "";
  if (!text.startsWith(COMPACTION_MARKER)) return null;
  const idx = text.search(/\nSummary:/u);
  return (idx >= 0 ? text.slice(idx + 1) : text).trim();
}

export interface HistoryMessage {
  type: "user" | "assistant" | "system";
  subtype?: string;
  uuid: string;
  message: unknown;
  parent_tool_use_id: string | null;
  /** A compaction summary Claude wrote after compacting the conversation; shown as a compaction notice, not a prompt. */
  compact?: boolean;
}

export interface BuiltHistory {
  turns: Turn[];
  todos: ChecklistEntry[] | null;
  plan: string | null;
  /** Agent tool calls by `tool_use` id, to title and anchor subagent slots. */
  agentCalls: Map<string, { turnId: string; description: string; prompt: string; subagentType?: string }>;
}

/** Rebuilds turns from a stored transcript. A turn starts at each real user prompt and takes that message's uuid as its id. */
export function buildHistory(messages: readonly HistoryMessage[], at: string): BuiltHistory {
  const turns: Turn[] = [];
  const tools = new Map<string, ToolItem>();
  const agentCalls: BuiltHistory["agentCalls"] = new Map();
  let todos: ChecklistEntry[] | null = null;
  let plan: string | null = null;
  let cur: Turn | null = null;

  const open = (id: string, userUuid?: string): Turn => {
    const turn: Turn = {
      id,
      seq: turns.length + 1,
      status: "completed",
      started_at: at,
      ended_at: at,
      checkpoint: { files_restorable: Boolean(userUuid) },
      items: [],
      ext: { "claude/last_uuid": id, ...(userUuid ? { "claude/user_uuid": userUuid } : {}) },
    };
    turns.push(turn);
    return turn;
  };

  for (const msg of messages) {
    if (msg.parent_tool_use_id) continue;
    const body = isRec(msg.message) ? msg.message : {};
    const content = body.content;
    if (msg.type === "user") {
      if (Array.isArray(content)) {
        for (const b of content) {
          if (!isRec(b) || b.type !== "tool_result" || typeof b.tool_use_id !== "string") continue;
          const tool = tools.get(b.tool_use_id);
          if (!tool) continue;
          tool.status = b.is_error === true ? "failed" : "completed";
          const out = toolResultText(b.content);
          if (out) tool.output = out;
        }
      }
      const hasToolResult = Array.isArray(content) && content.some((b) => isRec(b) && b.type === "tool_result");
      if (msg.compact) {
        // The summary Claude wrote for the compacted part: a notice on the timeline, not a prompt from the user.
        cur = open(msg.uuid);
        const summary = compactSummaryText(content);
        cur.items.push({
          id: `cmp_${msg.uuid}`,
          seq: 0,
          type: "notice",
          kind: "compaction",
          title: "Context compacted",
          ...(summary ? { detail: summary } : {}),
        });
      } else {
        const parts = hasToolResult ? null : userTextToParts(content);
        if (parts) {
          cur = open(msg.uuid, msg.uuid);
          cur.items.push({ id: `u_${msg.uuid}`, seq: 0, type: "user", parts });
        }
      }
    } else if (msg.type === "assistant" && Array.isArray(content)) {
      cur ??= open(msg.uuid);
      content.forEach((b, idx) => {
        if (!isRec(b) || !cur) return;
        const seq = cur.items.length;
        if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
          cur.items.push({ id: `m_${msg.uuid}_${idx}`, seq, type: "message", parts: [{ type: "text", text: b.text }] });
        } else if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim()) {
          cur.items.push({ id: `th_${msg.uuid}_${idx}`, seq, type: "thinking", text: b.thinking });
        } else if (b.type === "redacted_thinking") {
          cur.items.push({ id: `th_${msg.uuid}_${idx}`, seq, type: "thinking", text: "", redacted: true });
        } else if (b.type === "tool_use" && typeof b.id === "string" && typeof b.name === "string") {
          const item = buildToolItem(b.id, seq, b.name, b.input, "failed");
          tools.set(b.id, item);
          cur.items.push(item);
          if (b.name === "TodoWrite") todos = todosToEntries(b.input);
          if (b.name === "ExitPlanMode" && isRec(b.input) && typeof b.input.plan === "string") plan = b.input.plan;
          if (AGENT_TOOL_NAMES.has(b.name) && isRec(b.input)) {
            agentCalls.set(b.id, {
              turnId: cur.id,
              description: str(b.input.description) ?? "Subagent",
              prompt: str(b.input.prompt) ?? "",
              ...(str(b.input.subagent_type) ? { subagentType: str(b.input.subagent_type)! } : {}),
            });
          }
        }
      });
    } else if (msg.type === "system" && msg.subtype === "local_command") {
      const text = localCommandOutputText(content);
      if (text) {
        cur ??= open(msg.uuid);
        cur.items.push({ id: `m_${msg.uuid}`, seq: cur.items.length, type: "message", parts: [{ type: "text", text }] });
      }
    }
    if (cur && msg.type !== "system") (cur.ext as Rec)["claude/last_uuid"] = msg.uuid;
  }
  return { turns, todos, plan, agentCalls };
}
