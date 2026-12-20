import * as fs from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  AapError,
  cap,
  type AuthMethod,
  type ChecklistEntry,
  type Command,
  type CommandInvocation,
  type ContentPart,
  type DomainError,
  type Interaction,
  type InteractionAction,
  type Selection,
  type SelectionOption,
  type SelectionValue,
  type SessionAction,
  type SessionCapabilities,
  type Tone,
  type ToolItem,
  type ToolKind,
  type ToolStatus,
} from "@anywhere-labs/aap";
import {
  classifyAcpLikeDomainError,
  formatSlashCommandLine,
  mapAcpLikeErrorToAapError,
  mapElicitationFields,
  normalizeCommandName,
  parseUnifiedGitPatchToDiffs,
} from "@anywhere-labs/aap/adapters";

import type { AgyPermissionPreset } from "./store.js";
import type {
  AgyAuthMethod,
  AgyAvailableCommand,
  AgyConfigSelectGroup,
  AgyConfigSelectOption,
  AgyContentBlock,
  AgyCustomAgentEntry,
  AgyElicitationParams,
  AgyModelFamily,
  AgyPlanEntry,
  AgyRequestPermissionParams,
  AgySessionConfigOption,
  AgySessionModeState,
  AgyToolCall,
} from "./types.js";

const VALID_TOOL_KINDS = new Set<ToolKind>([
  "read",
  "edit",
  "write",
  "delete",
  "execute",
  "search",
  "fetch",
  "mcp",
  "other",
]);

const THOUGHT_LEVEL_ORDER = ["off", "none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

function thoughtLevelRank(value: string): number {
  const idx = THOUGHT_LEVEL_ORDER.indexOf(value.toLowerCase() as (typeof THOUGHT_LEVEL_ORDER)[number]);
  return idx === -1 ? THOUGHT_LEVEL_ORDER.length : idx;
}

function sortThoughtLevels(levels: readonly string[]): string[] {
  return [...levels].sort((a, b) => thoughtLevelRank(a) - thoughtLevelRank(b));
}

const THOUGHT_LEVEL_LABELS: Record<string, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra",
  max: "Max",
};

/**
 * Antigravity App's four Local Permission presets, in its own words.
 * Plan is a slash command (`/plan`) rather than a permission level.
 */
export const DEFAULT_AGY_MODES: ReadonlyArray<{
  value: AgyPermissionPreset;
  label: string;
  description: string;
  tone?: Tone;
}> = [
  {
    value: "request-review",
    label: "Request Review",
    description: "Every command requires approval.",
  },
  {
    value: "default",
    label: "Default",
    description: "Ask before sensitive operations.",
  },
  {
    value: "auto",
    label: "Auto",
    description: "Automatically decide if commands run.",
    tone: "warning",
  },
  {
    value: "turbo",
    label: "Turbo",
    description: "Run all commands without restrictions.",
    tone: "danger",
  },
];

/** Maps an Antigravity App permission preset to the closest `agy acp` session execution mode. */
export function acpModeForPreset(preset: AgyPermissionPreset): string {
  switch (preset) {
    case "auto":
      return "auto";
    case "turbo":
      return "accept-edits";
    case "request-review":
    case "default":
      return "default";
  }
}

export const BUILTIN_AGY_COMMAND_NAMES = new Set<string>([
  "compact",
  "goal",
  "schedule",
  "browser",
  "plan",
  "grill-me",
  "teamwork",
  "learn",
  "boost",
  "swarm",
]);

export const DEFAULT_AGY_COMMANDS: readonly Command[] = [
  {
    id: "compact",
    name: "compact",
    description: "Compact the conversation now (summarize history to free up the context window).",
    source: "builtin",
    execution: "turn",
    args: { mode: "optional", placeholder: "Optional focus instructions" },
  },
  {
    id: "plan",
    name: "plan",
    description: "Plan carefully before executing a task.",
    source: "builtin",
    execution: "turn",
    args: { mode: "optional", placeholder: "Task to plan" },
  },
  {
    id: "goal",
    name: "goal",
    description: "Run until the specified goal is completely finished.",
    source: "builtin",
    execution: "turn",
    args: { mode: "optional", placeholder: "Goal description" },
  },
  {
    id: "boost",
    name: "boost",
    description: "Invoke the Boost multi-agent orchestrator for complex tasks.",
    source: "builtin",
    execution: "turn",
    args: { mode: "optional", placeholder: "Task for Boost" },
  },
  {
    id: "grill-me",
    name: "grill-me",
    description: "Interview me to align on a plan.",
    source: "builtin",
    execution: "turn",
    args: { mode: "optional", placeholder: "Topic to align on" },
  },
  {
    id: "teamwork",
    name: "teamwork",
    description: "Invoke a team of agents to autonomously tackle large projects.",
    source: "builtin",
    execution: "turn",
    args: { mode: "optional", placeholder: "Project brief" },
  },
  {
    id: "swarm",
    name: "swarm",
    description: "Run parallel agents collaborating through a shared message board.",
    source: "builtin",
    execution: "turn",
    args: { mode: "optional", placeholder: "Swarm objective" },
  },
  {
    id: "browser",
    name: "browser",
    description: "Invoke a browser agent for web tasks.",
    source: "builtin",
    execution: "turn",
    args: { mode: "optional", placeholder: "Web task or URL" },
  },
  {
    id: "schedule",
    name: "schedule",
    description: "Run an instruction on a recurring schedule or as a one-time timer.",
    source: "builtin",
    execution: "turn",
    args: { mode: "optional", placeholder: "Schedule instruction" },
  },
  {
    id: "learn",
    name: "learn",
    description: "Reflect on recent successes or corrections to capture reusable skills or rules.",
    source: "builtin",
    execution: "turn",
    args: { mode: "optional", placeholder: "Optional focus" },
  },
];

export function mapAgyToolKind(kind?: string | null): ToolKind {
  if (!kind) return "other";
  if (VALID_TOOL_KINDS.has(kind as ToolKind)) return kind as ToolKind;
  if (kind === "move") return "write";
  return "other";
}

export function mapAgyToolStatus(status?: string | null): ToolStatus {
  if (status === "pending" || status === "in_progress" || status === "completed" || status === "failed") {
    return status;
  }
  return "in_progress";
}

/**
 * Converts AAP ContentParts (local FS paths, zero Base64 over AAP) into Antigravity ACP ContentBlocks.
 */
export async function aapPartsToAgyPrompt(
  parts: readonly ContentPart[],
  command: CommandInvocation | undefined,
  options: { inlineImageBytes?: boolean; inlineAudioBytes?: boolean; native?: boolean } = { inlineImageBytes: true },
): Promise<AgyContentBlock[]> {
  const blocks: AgyContentBlock[] = [];

  if (command) {
    blocks.push({ type: "text", text: formatSlashCommandLine(command) });
  }

  for (const part of parts) {
    switch (part.type) {
      case "text":
        blocks.push({ type: "text", text: part.text });
        break;
      case "snippet":
        blocks.push({
          type: "resource",
          resource: {
            uri: part.source_path ? pathToFileURL(path.resolve(part.source_path)).href : "snippet://selection",
            text: part.text,
          },
        });
        break;
      case "file_ref": {
        const resolved = path.resolve(part.path);
        const lineSuffix =
          part.start_line !== undefined
            ? `#L${part.start_line}${part.end_line !== undefined ? `-${part.end_line}` : ""}`
            : "";
        blocks.push({
          type: "resource_link",
          uri: `${pathToFileURL(resolved).href}${lineSuffix}`,
          name: part.label ?? path.basename(resolved),
        });
        break;
      }
      case "attachment": {
        const resolved = path.resolve(part.path);
        const mime = part.media_type ?? "application/octet-stream";
        if (options.inlineImageBytes !== false && mime.startsWith("image/")) {
          const buf = await fs.readFile(resolved);
          blocks.push({
            type: "image",
            mimeType: mime,
            data: buf.toString("base64"),
            uri: pathToFileURL(resolved).href,
          });
        } else if (options.native && /^(audio\/|video\/|application\/pdf$)/.test(mime)) {
          blocks.push({ type: "resource", resource: { uri: pathToFileURL(resolved).href,
            mimeType: mime, blob: (await fs.readFile(resolved)).toString("base64") } });
        } else if (options.inlineAudioBytes && mime.startsWith("audio/")) {
          const buf = await fs.readFile(resolved);
          blocks.push({
            type: "audio",
            mimeType: mime,
            data: buf.toString("base64"),
          });
        } else {
          blocks.push({
            type: "resource_link",
            uri: pathToFileURL(resolved).href,
            name: part.name ?? path.basename(resolved),
            mimeType: mime,
            ...(part.size_bytes !== undefined ? { size: part.size_bytes } : {}),
          });
        }
        break;
      }
    }
  }

  return blocks;
}

export function agyBlockToAapPart(block: AgyContentBlock): ContentPart | null {
  switch (block.type) {
    case "text":
      return { type: "text", text: block.text };
    case "resource_link": {
      let fsPath = block.uri;
      if (block.uri.startsWith("file://")) {
        try {
          fsPath = fileURLToPath(new URL(block.uri.split("#")[0]!));
        } catch {
          fsPath = block.uri;
        }
      }
      return {
        type: "file_ref",
        path: fsPath,
        ...(block.name || block.title ? { label: block.title ?? block.name } : {}),
      };
    }
    case "resource":
      if (typeof block.resource.text === "string") {
        return {
          type: "snippet",
          text: block.resource.text,
          ...(block.resource.uri ? { source_path: block.resource.uri } : {}),
        };
      }
      return null;
    case "image":
    case "audio":
      if (block.type === "image" && block.uri) {
        let fsPath = block.uri;
        if (block.uri.startsWith("file://")) {
          try {
            fsPath = fileURLToPath(block.uri);
          } catch {
            fsPath = block.uri;
          }
        }
        return {
          type: "attachment",
          path: fsPath,
          media_type: block.mimeType,
        };
      }
      return null;
  }
}

function extractDiffsFromBlock(
  c: Extract<NonNullable<AgyToolCall["content"]>[number], { type: "diff" }>,
): NonNullable<ToolItem["diffs"]> {
  if (typeof c.path === "string" && c.path.length > 0 && typeof c.newText === "string") {
    return [{ path: c.path, ...(typeof c.oldText === "string" ? { old_text: c.oldText } : {}), new_text: c.newText }];
  }
  if (c.diff && typeof c.diff.path === "string" && c.diff.path.length > 0 && typeof c.diff.newText === "string") {
    return [
      {
        path: c.diff.path,
        ...(typeof c.diff.oldText === "string" ? { old_text: c.diff.oldText } : {}),
        new_text: c.diff.newText,
      },
    ];
  }
  const patchText =
    typeof c.patch === "string"
      ? c.patch
      : c.patch && typeof c.patch === "object" && typeof c.patch.text === "string"
        ? c.patch.text
        : undefined;
  if (patchText && patchText.trim().length > 0) {
    const parsed = parseUnifiedGitPatchToDiffs(patchText, c.changes);
    if (parsed.length > 0) return parsed;
  }
  if (Array.isArray(c.changes)) {
    return c.changes
      .filter((ch): ch is { path: string } => Boolean(ch && typeof ch.path === "string" && ch.path.length > 0))
      .map((ch) => ({ path: ch.path, new_text: "" }));
  }
  return [];
}

export function mergeAgyToolCallIntoItem(
  existing: ToolItem | undefined,
  patch: AgyToolCall,
  seq: number,
): ToolItem {
  const diffs: NonNullable<ToolItem["diffs"]> = [];
  const textOutputs: string[] = [];

  if (Array.isArray(patch.content)) {
    for (const c of patch.content) {
      if (c.type === "diff") {
        for (const d of extractDiffsFromBlock(c)) {
          if (typeof d.path === "string" && d.path.length > 0 && typeof d.new_text === "string") {
            diffs.push(d);
          }
        }
      } else if (c.type === "content" && c.content.type === "text") {
        textOutputs.push(c.content.text);
      } else if (c.type === "terminal" && c.output) {
        textOutputs.push(c.output);
      }
    }
  }

  const locations = Array.isArray(patch.locations)
    ? patch.locations
        .filter((loc) => Boolean(loc && typeof loc.path === "string" && loc.path.length > 0))
        .map((loc) => ({
          path: loc.path,
          ...(typeof loc.line === "number" && loc.line > 0 ? { start_line: loc.line } : {}),
          ...(typeof loc.endLine === "number" && loc.endLine > 0 ? { end_line: loc.endLine } : {}),
        }))
    : existing?.locations;

  const computedInput = patch.rawInput ?? patch.args ?? existing?.input;
  const computedOutput =
    patch.rawOutput !== undefined
      ? patch.rawOutput
      : textOutputs.length > 0
        ? textOutputs.join("\n")
        : existing?.output;

  return {
    id: patch.toolCallId,
    stable_id: patch.toolCallId,
    seq: existing?.seq ?? seq,
    type: "tool",
    title: patch.title ?? existing?.title ?? patch.name ?? patch.toolCallId,
    kind: patch.kind ? mapAgyToolKind(patch.kind) : (existing?.kind ?? "other"),
    status: patch.status ? mapAgyToolStatus(patch.status) : (existing?.status ?? "in_progress"),
    ...(computedInput !== undefined ? { input: computedInput } : {}),
    ...(computedOutput !== undefined ? { output: computedOutput } : {}),
    ...(locations && locations.length > 0 ? { locations } : {}),
    ...(diffs.length > 0 ? { diffs } : existing?.diffs ? { diffs: existing.diffs } : {}),
  };
}

// ── Selections, Commands, Actions, Auth ────────────────────────────────────────────────────────────────────────

function resolveConfigOptionId(opt: AgySessionConfigOption): string | undefined {
  return opt.configId ?? opt.id;
}

function inferSelectionRole(opt: AgySessionConfigOption): string {
  const cat = (opt.category ?? "").toLowerCase();
  const id = (resolveConfigOptionId(opt) ?? "").toLowerCase();
  if (cat === "model" || id === "model") return "model";
  if (cat === "thought_level" || id === "thought_level" || id.includes("effort") || id.includes("thinking")) {
    return "effort";
  }
  if (cat === "permission" || id.includes("permission") || id.includes("approval")) return "permission";
  if (id.includes("sandbox")) return "sandbox";
  if (cat === "mode" || id === "mode") return "mode";
  if (cat === "agent" || id === "agent") return "agent";
  return cat || "custom";
}

function inferOptionTone(role: string, value: string): Tone | undefined {
  if (role !== "permission" && role !== "sandbox" && role !== "mode") return undefined;
  const v = value.toLowerCase();
  if (v.includes("bypass") || v.includes("danger") || v.includes("never") || v.includes("yolo") || v.includes("turbo")) {
    return "danger";
  }
  if (v.includes("auto") || v.includes("accept")) {
    return "warning";
  }
  return undefined;
}

function buildPermissionModeSelection(preset: AgyPermissionPreset): Selection {
  const tone = inferOptionTone("mode", preset);
  return {
    id: "mode",
    kind: "single",
    role: "mode",
    label: "Local Permissions",
    placement: "primary",
    ...(tone ? { tone } : {}),
    value: preset,
    options: DEFAULT_AGY_MODES.map((m) => ({
      value: m.value,
      label: m.label,
      description: m.description,
      ...(m.tone ? { tone: m.tone } : {}),
    })),
  };
}

function isGroupOption(entry: AgyConfigSelectOption | AgyConfigSelectGroup): entry is AgyConfigSelectGroup {
  return "options" in entry && Array.isArray(entry.options);
}

const TRANSCRIPT_THOUGHT_SUFFIX_RE = /^(.*?)-(low|medium|high|xhigh|max|minimal)$/iu;

export function flattenConfigOptionValues(opt: AgySessionConfigOption): string[] {
  const values: string[] = [];
  for (const item of opt.options ?? []) {
    if (isGroupOption(item)) {
      for (const sub of item.options) values.push(sub.value);
    } else {
      values.push(item.value);
    }
  }
  return values;
}

/**
 * Maps a concrete Antigravity transcript model slug (e.g. `gemini-4-hydrogen-medium`,
 * `gemini-4-hydrogen-tiered-high`, `claude-sonnet-5-5-high`, `gemini-pro-orchestrator-neon`)
 * onto the `{ model, thought_level }` pair accepted by `agy acp`'s `configOptions`.
 */
export function parseAgyModelSlugForConfig(
  slug: string,
  configOptions: readonly AgySessionConfigOption[],
): { model?: string; thought_level?: string } {
  const trimmed = slug.trim();
  if (!trimmed) return {};
  const modelOpt = configOptions.find((opt) => resolveConfigOptionId(opt) === "model");
  if (!modelOpt) return {};
  const modelValues = flattenConfigOptionValues(modelOpt);
  if (modelValues.length === 0) return {};

  const exactFull = modelValues.find((v) => v.toLowerCase() === trimmed.toLowerCase());
  if (exactFull) return { model: exactFull };

  const suffix = TRANSCRIPT_THOUGHT_SUFFIX_RE.exec(trimmed);
  const rawBase = suffix ? suffix[1]!.trim() : trimmed;
  const thoughtLevel = suffix ? suffix[2]!.toLowerCase() : undefined;

  const findFamily = (candidate: string): string | undefined => {
    const lower = candidate.toLowerCase();
    const exact = modelValues.find((v) => v.toLowerCase() === lower);
    if (exact) return exact;
    const strippedTiered = lower.replace(/-tiered$/u, "");
    if (strippedTiered !== lower) {
      const exactStripped = modelValues.find((v) => v.toLowerCase() === strippedTiered);
      if (exactStripped) return exactStripped;
    }
    // Longest prefix match (e.g. `gemini-4-hydrogen-preview` -> `gemini-4-hydrogen`)
    let best: string | undefined;
    for (const v of modelValues) {
      const vl = v.toLowerCase();
      if (lower.startsWith(`${vl}-`) && (!best || v.length > best.length)) {
        best = v;
      }
    }
    return best;
  };

  const matchedModel = findFamily(rawBase);
  if (!matchedModel) return {};
  return {
    model: matchedModel,
    ...(thoughtLevel ? { thought_level: thoughtLevel } : {}),
  };
}

/**
 * Synthesizes `configOptions` for transcript-fallback sessions (when `agy acp` `session/load`
 * is blocked by the IDE lock or offline) using the cached model catalog and transcript's last model.
 */
export function buildFallbackConfigOptions(
  families: readonly AgyModelFamily[],
  lastModelSlug?: string,
): AgySessionConfigOption[] {
  if (families.length === 0) return [];
  const modelOpt: AgySessionConfigOption = {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: families[0]!.id,
    options: families.map((f) => ({ value: f.id, name: f.name })),
  };
  const parsed = lastModelSlug ? parseAgyModelSlugForConfig(lastModelSlug, [modelOpt]) : {};
  const selectedFamily = families.find((f) => f.id === parsed.model) ?? families[0]!;
  modelOpt.currentValue = selectedFamily.id;

  const result: AgySessionConfigOption[] = [modelOpt];
  if (selectedFamily.thoughtLevels.length > 0) {
    const orderedLevels = sortThoughtLevels(selectedFamily.thoughtLevels);
    const level =
      parsed.thought_level && orderedLevels.includes(parsed.thought_level)
        ? parsed.thought_level
        : selectedFamily.defaultThoughtLevel ?? orderedLevels[0]!;
    result.push({
      id: "thought_level",
      name: "Thinking Level",
      category: "thought_level",
      type: "select",
      currentValue: level,
      options: orderedLevels.map((lvl) => ({
        value: lvl,
        name: THOUGHT_LEVEL_LABELS[lvl] ?? lvl,
      })),
    });
  }
  return result;
}

export function mapLiveSelections(
  configOptions: readonly AgySessionConfigOption[] | null | undefined,
  _legacyModes?: AgySessionModeState | null,
  customAgents: readonly AgyCustomAgentEntry[] = [],
  currentAgentPersona?: string,
  permissionPreset: AgyPermissionPreset = "default",
): Selection[] {
  const selections: Selection[] = [];

  if (configOptions && configOptions.length > 0) {
    for (const opt of configOptions) {
      const optId = resolveConfigOptionId(opt);
      if (!optId) continue;
      const role = inferSelectionRole(opt);
      // Replace raw ACP execution modes with the canonical 4-level Antigravity Local Permissions picker.
      if (optId === "mode" || role === "mode") continue;
      const rawValue = opt.currentValue !== undefined ? opt.currentValue : opt.value;
      const isBoolean = opt.type === "boolean" || typeof rawValue === "boolean";

      if (isBoolean) {
        selections.push({
          id: optId,
          kind: "toggle",
          role,
          label: opt.name,
          placement: role === "model" || role === "permission" || role === "effort" ? "primary" : "overflow",
          value: Boolean(rawValue),
        });
        continue;
      }

      const currentStr = rawValue !== undefined ? String(rawValue) : "";
      const flatOptions: SelectionOption[] = [];
      for (const item of opt.options ?? []) {
        if (isGroupOption(item)) {
          for (const sub of item.options) {
            flatOptions.push({
              value: sub.value,
              label: sub.name,
              ...(sub.description ? { description: sub.description } : {}),
              group: item.name || item.group,
              ...(inferOptionTone(role, sub.value) ? { tone: inferOptionTone(role, sub.value) } : {}),
            });
          }
        } else {
          flatOptions.push({
            value: item.value,
            label: item.name,
            ...(item.description ? { description: item.description } : {}),
            ...(inferOptionTone(role, item.value) ? { tone: inferOptionTone(role, item.value) } : {}),
          });
        }
      }

      if (role === "effort" && flatOptions.length > 1) {
        flatOptions.sort((a, b) => thoughtLevelRank(a.value) - thoughtLevelRank(b.value));
      }

      selections.push({
        id: optId,
        kind: "single",
        role,
        label: opt.name,
        placement: role === "model" || role === "permission" || role === "effort" ? "primary" : "overflow",
        ...(inferOptionTone(role, currentStr) ? { tone: inferOptionTone(role, currentStr) } : {}),
        value: currentStr,
        options: flatOptions,
      });
    }
  }

  selections.push(buildPermissionModeSelection(permissionPreset));

  if (customAgents.length > 0 && !selections.some((s) => s.id === "agent")) {
    selections.push({
      id: "agent",
      kind: "single",
      role: "agent",
      label: "Agent",
      placement: "overflow",
      value: currentAgentPersona ?? "",
      options: [
        { value: "", label: "Default", description: "Standard Antigravity agent" },
        ...customAgents.map((a) => ({
          value: a.id,
          label: a.name,
          ...(a.description ? { description: a.description } : {}),
        })),
      ],
    });
  }

  return selections;
}

/**
 * Builds accurate pre-session `inspectContext` selections from `agy models` + `agy agents`
 * (or cached live `configOptions`), dynamically adjusting `thought_level` options to match
 * `draftSelections.model` (e.g. omitting `thought_level` for Orchestrator models, 3 levels for
 * Carbon/Claude, 4 levels for Neon/Hydrogen).
 */
export function buildPreSessionSelections(
  families: readonly AgyModelFamily[],
  customAgents: readonly AgyCustomAgentEntry[],
  draftSelections: Record<string, SelectionValue> = {},
  defaultPreset: AgyPermissionPreset = "default",
): Selection[] {
  const selections: Selection[] = [];

  if (families.length > 0) {
    const requestedModel = typeof draftSelections.model === "string" ? draftSelections.model : undefined;
    const selectedFamily = families.find((f) => f.id === requestedModel) ?? families.find(f => f.defaultModelId) ?? families[0]!;

    selections.push({
      id: "model",
      kind: "single",
      role: "model",
      label: "Model",
      placement: "primary",
      value: selectedFamily.id,
      options: families.map((f) => ({ value: f.id, label: f.name })),
    });

    if (selectedFamily.thoughtLevels.length > 0) {
      const orderedLevels = sortThoughtLevels(selectedFamily.thoughtLevels);
      const requestedEffort =
        typeof draftSelections.thought_level === "string" ? draftSelections.thought_level : undefined;
      const chosenEffort =
        requestedEffort && orderedLevels.includes(requestedEffort)
          ? requestedEffort
          : selectedFamily.defaultThoughtLevel ?? orderedLevels[0]!;

      selections.push({
        id: "thought_level",
        kind: "single",
        role: "effort",
        label: "Thinking Level",
        placement: "primary",
        value: chosenEffort,
        options: orderedLevels.map((lvl) => ({
          value: lvl,
          label: THOUGHT_LEVEL_LABELS[lvl] ?? lvl,
        })),
      });
    }
  }

  const requestedMode = typeof draftSelections.mode === "string" ? draftSelections.mode : undefined;
  const matched = DEFAULT_AGY_MODES.find((m) => m.value === requestedMode)?.value;
  const chosenMode: AgyPermissionPreset = matched ?? defaultPreset;
  selections.push(buildPermissionModeSelection(chosenMode));

  if (customAgents.length > 0) {
    const requestedAgent = typeof draftSelections.agent === "string" ? draftSelections.agent : "";
    const chosenAgent = customAgents.some((a) => a.id === requestedAgent) ? requestedAgent : "";
    selections.push({
      id: "agent",
      kind: "single",
      role: "agent",
      label: "Agent",
      placement: "overflow",
      value: chosenAgent,
      options: [
        { value: "", label: "Default", description: "Standard Antigravity agent" },
        ...customAgents.map((a) => ({
          value: a.id,
          label: a.name,
          ...(a.description ? { description: a.description } : {}),
        })),
      ],
    });
  }

  return selections;
}

export function mapAgyCommands(commands: readonly AgyAvailableCommand[] | null | undefined): Command[] {
  if (!commands || commands.length === 0) return [...DEFAULT_AGY_COMMANDS];
  const mapped: Command[] = [];
  const seen = new Set<string>();

  for (const cmd of commands) {
    const cleanName = normalizeCommandName(cmd.name);
    if (!cleanName || seen.has(cleanName)) continue;
    seen.add(cleanName);
    const isBuiltin = cmd.builtin ?? BUILTIN_AGY_COMMAND_NAMES.has(cleanName);
    const defaultMatch = DEFAULT_AGY_COMMANDS.find((c) => c.name === cleanName);
    const placeholder =
      cmd.input?.hint ??
      defaultMatch?.args?.placeholder ??
      (cleanName === "compact" ? "Optional focus instructions" : undefined);

    mapped.push({
      id: cleanName,
      name: cleanName,
      ...(cmd.description ? { description: cmd.description } : defaultMatch?.description ? { description: defaultMatch.description } : {}),
      source: isBuiltin ? "builtin" : "skill",
      execution: "turn",
      args: {
        mode: "optional",
        ...(placeholder ? { placeholder } : {}),
      },
    });
  }

  return mapped;
}

export function mapAgyAuthMethods(methods: readonly AgyAuthMethod[] | undefined): AuthMethod[] {
  if (!methods) return [];
  const mapped: AuthMethod[] = [];
  for (const m of methods) {
    const id = m.methodId ?? m.id;
    if (!id) continue;
    if (id === "gemini-api-key") {
      mapped.push({
        id,
        kind: "api_key",
        label: m.name || "Gemini API key",
        fields: [
          {
            id: "api_key",
            label: "GEMINI_API_KEY",
            description: m.description ?? "API key for Gemini Developer API",
            required: true,
            input: { type: "text", secret: true, placeholder: "AIza..." },
          },
        ],
      });
    } else if (m.type === "terminal" || id === "terminal-login") {
      const hint = "agy login";
      mapped.push({
        id,
        kind: "external_cli",
        label: m.name || "Log in from the terminal",
        command_hint: hint,
      });
    } else {
      mapped.push({
        id,
        kind: "oauth_url",
        label: m.name,
        ...(m.description ? { description: m.description } : {}),
      });
    }
  }
  return mapped;
}

export function mapAgyPlanEntries(entries: readonly AgyPlanEntry[] | undefined): ChecklistEntry[] {
  if (!entries) return [];
  return entries.map((e, idx) => ({
    id: e.id ?? `step_${idx + 1}`,
    text: e.content,
    status: e.status,
  }));
}

export function isAgyUpdateStepsTool(nameOrTitle: string | undefined): boolean {
  if (!nameOrTitle) return false;
  return /^(?:run\s+)?update_steps$/iu.test(nameOrTitle.trim());
}

function mapAgyStepStatus(raw: unknown): ChecklistEntry["status"] {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (value === "done" || value === "completed" || value === "complete") return "completed";
  if (value === "in_progress" || value === "running" || value === "active") return "in_progress";
  if (value === "skipped" || value === "cancelled" || value === "canceled") return "skipped";
  if (value === "failed" || value === "error") return "failed";
  return "pending";
}

/**
 * Extracts structured checklist entries from Antigravity's `update_steps` tool input.
 * Accepts both ACP wire objects (`{ steps: [...] }`) and on-disk transcript strings (`{ steps: "[...]" }`).
 */
export function parseAgyUpdateStepsInput(input: unknown): ChecklistEntry[] | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  let rawSteps = (input as Record<string, unknown>).steps;
  if (typeof rawSteps === "string") {
    try {
      rawSteps = JSON.parse(rawSteps);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(rawSteps)) return null;
  const out: ChecklistEntry[] = [];
  for (let i = 0; i < rawSteps.length; i++) {
    const entry = rawSteps[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const rawText =
      typeof rec.title === "string"
        ? rec.title
        : typeof rec.content === "string"
          ? rec.content
          : typeof rec.text === "string"
            ? rec.text
            : "";
    const text = rawText.trim();
    if (!text) continue;
    const id = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : `step_${out.length + 1}`;
    out.push({
      id,
      text,
      status: mapAgyStepStatus(rec.status),
    });
  }
  return out;
}

export function buildAgyCapabilities(flags: {
  running: boolean;
  supportsImage: boolean;
  supportsAudio: boolean;
  supportsFork?: boolean;
}): SessionCapabilities {
  const supportsFork = flags.supportsFork !== false;
  return {
    send: flags.running ? cap(true, false, "turn_running") : cap(true, true),
    steer: flags.running ? cap(true, true) : cap(true, false, "no_active_turn"),
    queue: flags.running ? cap(true, true) : cap(true, false, "session_idle"),
    interrupt: flags.running ? cap(true, true) : cap(true, false, "no_active_turn"),
    rename: cap(true, true),
    delete: flags.running ? cap(true, false, "turn_running") : cap(true, true),
    fork: supportsFork
      ? flags.running
        ? cap(true, false, "turn_running")
        : cap(true, true)
      : cap(false),
    rewind: cap(false),
    set_selections: cap(true, true),
    run_command: flags.running ? cap(true, false, "turn_running") : cap(true, true),
    input_image: flags.supportsImage ? cap(true, true) : cap(false),
    input_audio: flags.supportsAudio ? cap(true, true) : cap(false),
    input_file: cap(true, true),
  };
}

export function buildAgySessionActions(flags: {
  running: boolean;
  isPrimaryCliDir: boolean;
  hasPrecompactBackup: boolean;
}): SessionAction[] {
  const busyReason = flags.running ? "turn_running" : undefined;
  const actions: SessionAction[] = [
    {
      id: "compact_context",
      label: "Compact context",
      description: "Summarize conversation history into a checkpoint via /compact",
      kind: "text_input",
      placeholder: "Optional focus instructions...",
      ...(flags.running ? { disabled: true, disabled_reason: busyReason } : {}),
    },
  ];

  if (flags.isPrimaryCliDir) {
    actions.push({
      id: "compact_db",
      label: "Shrink database on disk",
      description: "Deduplicate metadata and vacuum storage via agy conversations compact (keeps backup)",
      kind: "button",
      ...(flags.running ? { disabled: true, disabled_reason: busyReason } : {}),
    });
    if (flags.hasPrecompactBackup) {
      actions.push(
        {
          id: "undo_compact_db",
          label: "Restore pre-compact backup",
          description: "Restore original database snapshot from before compaction",
          kind: "button",
          tone: "warning",
          confirm: "Restore the pre-compact backup? Any turns added after compaction will be discarded.",
          ...(flags.running ? { disabled: true, disabled_reason: busyReason } : {}),
        },
        {
          id: "delete_compact_backup",
          label: "Delete pre-compact backup",
          description: "Permanently delete the backup snapshot to reclaim disk space",
          kind: "button",
          tone: "danger",
          confirm: "Permanently delete the pre-compact backup? Compaction can no longer be undone.",
          ...(flags.running ? { disabled: true, disabled_reason: busyReason } : {}),
        },
      );
    }
  }

  actions.push({
    id: "archive",
    label: "Archive conversation",
    description: "Mark conversation archived in Antigravity annotations",
    kind: "button",
    ...(flags.running ? { disabled: true, disabled_reason: busyReason } : {}),
  });

  return actions;
}

// ── Interactions (Permission Requests & Elicitation Forms) ─────────────────────────────────────────────────────

export function mapPermissionRequestToInteraction(
  interactionId: string,
  params: AgyRequestPermissionParams,
  context: { slotId?: string; turnId?: string },
): Interaction {
  const actions: InteractionAction[] = params.options.map((opt) => {
    if (opt.optionId === "deny_instruction") return {
      id: opt.optionId, kind: "text_input", label: opt.name, submit_label: "Deny", multiline: true,
    };
    let tone: Tone = "default";
    if (opt.kind === "allow_once") tone = "accent";
    else if (opt.kind === "allow_always") tone = "warning";
    else if (opt.kind?.startsWith("reject")) tone = "danger";
    return {
      id: opt.optionId,
      kind: "button",
      label: opt.name,
      tone,
    };
  });

  const subjectObj =
    params.subject && typeof params.subject === "object" ? params.subject : undefined;
  const toolCall = params.toolCall ?? subjectObj?.toolCall;

  const title = params.title ?? toolCall?.title ?? subjectObj?.title ?? "Permission required";
  const summaryParts: string[] = [];
  if (typeof params.description === "string" && params.description.trim()) {
    summaryParts.push(params.description.trim());
  }
  if (typeof params.subject === "string" && params.subject.trim()) {
    summaryParts.push(params.subject.trim());
  } else if (subjectObj) {
    const subText =
      (typeof subjectObj.description === "string" && subjectObj.description.trim()) ||
      (typeof subjectObj.summary === "string" && subjectObj.summary.trim()) ||
      (typeof toolCall?.title === "string" && toolCall.title.trim() !== title ? toolCall.title.trim() : "");
    if (subText && !summaryParts.includes(subText)) {
      summaryParts.push(subText);
    }
  }
  const summary = summaryParts.length > 0 ? summaryParts.join("\n") : undefined;

  const ext: Record<string, unknown> = {};
  if (subjectObj) ext["agy/subject"] = subjectObj;
  else if (toolCall) ext["agy/tool_call"] = toolCall;

  return {
    id: interactionId,
    role: "permission",
    blocking: true,
    title,
    ...(summary ? { summary } : {}),
    ...(context.slotId ? { slot_id: context.slotId } : {}),
    ...(context.turnId ? { turn_id: context.turnId } : {}),
    ...(toolCall?.toolCallId ? { item_id: toolCall.toolCallId } : {}),
    actions,
    created_at: new Date().toISOString(),
    ...(Object.keys(ext).length > 0 ? { ext } : {}),
  };
}

export function mapElicitationToInteraction(
  interactionId: string,
  params: AgyElicitationParams,
  context: { slotId?: string; turnId?: string },
): Interaction {
  if (params.mode === "url" && params.url) {
    return {
      id: interactionId,
      role: "external_action",
      blocking: true,
      title: params.message,
      ...(context.slotId ? { slot_id: context.slotId } : {}),
      ...(context.turnId ? { turn_id: context.turnId } : {}),
      actions: [
        { id: "accept", kind: "open_url", label: "Open & Authorize", url: params.url, confirm_label: "Done" },
        { id: "decline", kind: "button", label: "Cancel", tone: "danger" },
      ],
      created_at: new Date().toISOString(),
    };
  }

  const fields = mapElicitationFields(params.requestedSchema);

  return {
    id: interactionId,
    role: "question",
    blocking: true,
    title: params.message,
    ...(context.slotId ? { slot_id: context.slotId } : {}),
    ...(context.turnId ? { turn_id: context.turnId } : {}),
    ...(params.toolCallId ? { item_id: params.toolCallId } : {}),
    actions: [
      { id: "accept", kind: "form", label: "Submit", fields, submit_label: "Submit" },
      { id: "decline", kind: "button", label: "Decline" },
    ],
    created_at: new Date().toISOString(),
  };
}

// ── Errors & App-Data-Dir Routing Extraction ───────────────────────────────────────────────────────────────────

const OTHER_APP_DATA_DIR_RE = /belongs to another app\s*\(app data dir\s*"([^"]+)"\)/iu;

export function extractBelongsToAppDataDir(err: unknown): string | undefined {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  const match = OTHER_APP_DATA_DIR_RE.exec(msg);
  return match?.[1]?.trim() || undefined;
}

export function agyErrorToAapError(err: unknown): AapError {
  return mapAcpLikeErrorToAapError(err);
}

export function classifyAgyDomainError(err: unknown): DomainError {
  return classifyAcpLikeDomainError(err);
}
