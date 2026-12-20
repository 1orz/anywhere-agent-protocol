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

import type {
  AcpAuthMethod,
  AcpAvailableCommand,
  AcpConfigSelectGroup,
  AcpConfigSelectOption,
  AcpContentBlock,
  AcpElicitationParams,
  AcpPlanEntry,
  AcpRequestPermissionParams,
  AcpSessionConfigOption,
  AcpSessionModeState,
  AcpSessionModelState,
  AcpToolCall,
} from "./acp-types.js";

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

export function mapAcpToolKind(kind?: string | null): ToolKind {
  if (!kind) return "other";
  if (VALID_TOOL_KINDS.has(kind as ToolKind)) return kind as ToolKind;
  if (kind === "move") return "write";
  return "other";
}

export function mapAcpToolStatus(status?: string | null): ToolStatus {
  if (status === "pending" || status === "in_progress" || status === "completed" || status === "failed") {
    return status;
  }
  return "in_progress";
}

/**
 * Converts AAP ContentParts (strictly FS `path`, zero Base64) into ACP ContentBlocks.
 * If the underlying ACP agent requires inline image/audio bytes and does not accept `resource_link`,
 * the local adapter reads `part.path` from disk on the agent host without ever exposing Base64 over AAP.
 */
export async function aapPartsToAcpPrompt(
  parts: readonly ContentPart[],
  command: CommandInvocation | undefined,
  options: { inlineImageBytes?: boolean; inlineAudioBytes?: boolean } = {},
): Promise<AcpContentBlock[]> {
  const blocks: AcpContentBlock[] = [];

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
        if (options.inlineImageBytes && mime.startsWith("image/")) {
          const buf = await fs.readFile(resolved);
          blocks.push({
            type: "image",
            mimeType: mime,
            data: buf.toString("base64"),
            uri: pathToFileURL(resolved).href,
          });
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

/**
 * Maps an inbound ACP ContentBlock into an AAP ContentPart (never emitting Base64).
 */
export function acpBlockToAapPart(block: AcpContentBlock): ContentPart | null {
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

function extractDiffsFromAcpBlock(
  c: Extract<NonNullable<AcpToolCall["content"]>[number], { type: "diff" }>,
): NonNullable<ToolItem["diffs"]> {
  // 1. ACP v1 flat `{ type: "diff", path, oldText?, newText }`
  if (typeof c.path === "string" && c.path.length > 0 && typeof c.newText === "string") {
    return [
      {
        path: c.path,
        ...(typeof c.oldText === "string" ? { old_text: c.oldText } : {}),
        new_text: c.newText,
      },
    ];
  }
  // 2. Nested `{ type: "diff", diff: { path, oldText?, newText } }`
  if (c.diff && typeof c.diff.path === "string" && c.diff.path.length > 0 && typeof c.diff.newText === "string") {
    return [
      {
        path: c.diff.path,
        ...(typeof c.diff.oldText === "string" ? { old_text: c.diff.oldText } : {}),
        new_text: c.diff.newText,
      },
    ];
  }
  // 3. ACP v2 `{ type: "diff", changes?: [...], patch?: { format, text } | string }`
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
    const fallback: NonNullable<ToolItem["diffs"]> = [];
    for (const ch of c.changes) {
      if (ch && typeof ch.path === "string" && ch.path.length > 0) {
        fallback.push({ path: ch.path, new_text: "" });
      }
    }
    return fallback;
  }
  return [];
}

export function mergeToolCallIntoItem(
  existing: ToolItem | undefined,
  patch: AcpToolCall,
  seq: number,
): ToolItem {
  const diffs: NonNullable<ToolItem["diffs"]> = [];
  const textOutputs: string[] = [];

  if (Array.isArray(patch.content)) {
    for (const c of patch.content) {
      if (c.type === "diff") {
        for (const d of extractDiffsFromAcpBlock(c)) {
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
    title: patch.title ?? existing?.title ?? patch.toolCallId,
    kind: patch.kind ? mapAcpToolKind(patch.kind) : (existing?.kind ?? "other"),
    status: patch.status ? mapAcpToolStatus(patch.status) : (existing?.status ?? "in_progress"),
    ...(patch.rawInput !== undefined
      ? { input: patch.rawInput }
      : existing?.input !== undefined
        ? { input: existing.input }
        : {}),
    ...(computedOutput !== undefined ? { output: computedOutput } : {}),
    ...(locations && locations.length > 0 ? { locations } : {}),
    ...(diffs.length > 0 ? { diffs } : existing?.diffs ? { diffs: existing.diffs } : {}),
  };
}

const EFFORT_LEVEL_ORDER = ["off", "none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

function effortLevelRank(value: string): number {
  const idx = EFFORT_LEVEL_ORDER.indexOf(value.toLowerCase() as (typeof EFFORT_LEVEL_ORDER)[number]);
  return idx === -1 ? EFFORT_LEVEL_ORDER.length : idx;
}

function resolveConfigOptionId(opt: AcpSessionConfigOption): string | undefined {
  return opt.configId ?? opt.id;
}

export function inferSelectionRole(opt: AcpSessionConfigOption): string {
  const cat = (opt.category ?? "").toLowerCase();
  const id = (resolveConfigOptionId(opt) ?? "").toLowerCase();
  if (cat === "model" || id === "model") return "model";
  if (
    cat === "thought_level" ||
    cat === "reasoning" ||
    id.includes("effort") ||
    id.includes("thinking") ||
    id.includes("thought") ||
    id.includes("reasoning")
  ) {
    return "effort";
  }
  if (cat === "permission" || id.includes("permission") || id.includes("approval")) return "permission";
  if (id.includes("sandbox")) return "sandbox";
  if (cat === "mode" || id === "mode") return "mode";
  return cat || "custom";
}

function inferOptionTone(role: string, value: string): Tone | undefined {
  if (role !== "permission" && role !== "sandbox" && role !== "mode") return undefined;
  const v = value.toLowerCase();
  if (v.includes("bypass") || v.includes("danger") || v.includes("never") || v.includes("yolo")) {
    return "danger";
  }
  if (v.includes("auto") || v.includes("accept")) {
    return "warning";
  }
  return undefined;
}

function isGroupOption(entry: AcpConfigSelectOption | AcpConfigSelectGroup): entry is AcpConfigSelectGroup {
  return "options" in entry && Array.isArray(entry.options);
}

function extractConfigOptionDisabled(
  meta: Record<string, unknown> | null | undefined,
): { disabled: boolean; disabledReason?: string } {
  if (!meta || typeof meta !== "object") return { disabled: false };
  const qwenWorkflow = meta["qwen.workflowMode"];
  if (qwenWorkflow && typeof qwenWorkflow === "object" && !Array.isArray(qwenWorkflow)) {
    const rec = qwenWorkflow as Record<string, unknown>;
    if (rec.available === false) {
      return {
        disabled: true,
        ...(typeof rec.reason === "string" && rec.reason.trim() ? { disabledReason: rec.reason.trim() } : {}),
      };
    }
  }
  if (meta.disabled === true || meta.available === false) {
    const reason =
      typeof meta.disabledReason === "string"
        ? meta.disabledReason.trim()
        : typeof meta.reason === "string"
          ? meta.reason.trim()
          : "";
    return {
      disabled: true,
      ...(reason ? { disabledReason: reason } : {}),
    };
  }
  return { disabled: false };
}

export function mapAcpSelections(
  configOptions: readonly AcpSessionConfigOption[] | null | undefined,
  legacyModes?: AcpSessionModeState | null,
  legacyModels?: AcpSessionModelState | null,
): Selection[] {
  const selections: Selection[] = [];

  if (configOptions && configOptions.length > 0) {
    for (const opt of configOptions) {
      const optId = resolveConfigOptionId(opt);
      if (!optId) continue;
      const role = inferSelectionRole(opt);
      const rawValue = opt.currentValue !== undefined ? opt.currentValue : opt.value;
      const isBoolean = opt.type === "boolean" || typeof rawValue === "boolean";
      const availability = extractConfigOptionDisabled(opt._meta);

      if (isBoolean) {
        selections.push({
          id: optId,
          kind: "toggle",
          role,
          label: opt.name,
          placement: role === "model" || role === "mode" || role === "permission" || role === "effort" ? "primary" : "overflow",
          value: Boolean(rawValue),
          ...(availability.disabled ? { disabled: true } : {}),
          ...(availability.disabledReason ? { disabled_reason: availability.disabledReason } : {}),
        });
        continue;
      }

      const currentStr = rawValue !== undefined ? String(rawValue) : undefined;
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
        flatOptions.sort((a, b) => effortLevelRank(a.value) - effortLevelRank(b.value));
      }

      selections.push({
        id: optId,
        kind: "single",
        role,
        label: opt.name,
        placement: role === "model" || role === "mode" || role === "permission" || role === "effort" ? "primary" : "overflow",
        ...(currentStr !== undefined && inferOptionTone(role, currentStr) ? { tone: inferOptionTone(role, currentStr) } : {}),
        ...(currentStr !== undefined ? { value: currentStr } : {}),
        options: flatOptions,
        ...(availability.disabled ? { disabled: true } : {}),
        ...(availability.disabledReason ? { disabled_reason: availability.disabledReason } : {}),
      });
    }
  }

  // Legacy ACP v1 models fallback if not already covered by a `model` configOption
  if (
    legacyModels &&
    Array.isArray(legacyModels.availableModels) &&
    legacyModels.availableModels.length > 0 &&
    !selections.some((s) => s.id === "model" || s.role === "model")
  ) {
    selections.push({
      id: "model",
      kind: "single",
      role: "model",
      label: "Model",
      placement: "primary",
      value: legacyModels.currentModelId,
      options: legacyModels.availableModels.map((m) => ({
        value: m.modelId,
        label: m.name || m.modelId,
        ...(m.description ? { description: m.description } : {}),
      })),
      ext: { "acp/source": "legacy_models" },
    });
  }

  // Legacy ACP v1 modes fallback if not already covered by a `mode` configOption
  if (
    legacyModes &&
    Array.isArray(legacyModes.availableModes) &&
    legacyModes.availableModes.length > 0 &&
    !selections.some((s) => s.id === "mode" || s.role === "mode")
  ) {
    selections.push({
      id: "mode",
      kind: "single",
      role: "mode",
      label: "Mode",
      placement: "primary",
      ...(inferOptionTone("mode", legacyModes.currentModeId)
        ? { tone: inferOptionTone("mode", legacyModes.currentModeId) }
        : {}),
      value: legacyModes.currentModeId,
      options: legacyModes.availableModes.map((m) => ({
        value: m.id,
        label: m.name,
        ...(m.description ? { description: m.description } : {}),
        ...(inferOptionTone("mode", m.id) ? { tone: inferOptionTone("mode", m.id) } : {}),
      })),
      ext: { "acp/source": "legacy_modes" },
    });
  }

  return selections;
}

export function mapAcpCommands(commands: readonly AcpAvailableCommand[] | null | undefined): Command[] {
  if (!commands) return [];
  return commands.map((cmd) => {
    const cleanName = normalizeCommandName(cmd.name);
    return {
      id: cleanName,
      name: cleanName,
      ...(cmd.description ? { description: cmd.description } : {}),
      source: "builtin",
      execution: "turn",
      args: cmd.input?.hint
        ? { mode: "optional", placeholder: cmd.input.hint }
        : { mode: "none" },
    };
  });
}

export function mapAcpAuthMethods(methods: readonly AcpAuthMethod[] | undefined): AuthMethod[] {
  if (!methods) return [];
  const mapped: AuthMethod[] = [];
  for (const m of methods) {
    const id = m.methodId ?? m.id;
    if (!id) continue;
    if (m.type === "terminal") {
      mapped.push({
        id,
        kind: "external_cli",
        label: m.name,
        command_hint: m.args?.join(" ") || m.name,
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

export function mapAcpPlanEntries(entries: readonly AcpPlanEntry[] | undefined): ChecklistEntry[] {
  if (!entries) return [];
  return entries.map((e, idx) => ({
    id: e.id ?? `step_${idx + 1}`,
    text: e.content,
    status: e.status,
  }));
}

export function mapPermissionRequestToInteraction(
  interactionId: string,
  params: AcpRequestPermissionParams,
  context: { slotId?: string; turnId?: string },
): Interaction {
  const actions: InteractionAction[] = params.options.map((opt) => {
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
  if (subjectObj) {
    ext["acp/subject"] = subjectObj;
  } else if (toolCall) {
    ext["acp/tool_call"] = toolCall;
  }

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
  params: AcpElicitationParams,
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

export function buildDynamicSessionCapabilities(flags: {
  running: boolean;
  supportsSteer: boolean;
  supportsDelete: boolean;
  supportsRename: boolean;
  supportsFork: boolean;
  supportsImage: boolean;
  supportsAudio: boolean;
}): SessionCapabilities {
  return {
    send: flags.running ? cap(true, false, "turn_running") : cap(true, true),
    steer: flags.supportsSteer
      ? flags.running
        ? cap(true, true)
        : cap(true, false, "no_active_turn")
      : cap(false),
    queue: flags.running ? cap(true, true) : cap(true, false, "session_idle"),
    interrupt: flags.running ? cap(true, true) : cap(true, false, "no_active_turn"),
    rename: flags.supportsRename ? cap(true, true) : cap(false),
    delete: flags.supportsDelete
      ? flags.running
        ? cap(true, false, "turn_running")
        : cap(true, true)
      : cap(false),
    fork: flags.supportsFork
      ? flags.running
        ? cap(true, false, "turn_running")
        : cap(true, true)
      : cap(false),
    rewind: cap(false),
    set_selections: cap(true, true),
    run_command: cap(false),
    input_image: flags.supportsImage ? cap(true, true) : cap(false),
    input_audio: flags.supportsAudio ? cap(true, true) : cap(false),
    input_file: cap(true, true),
  };
}

export function acpErrorToAapError(err: unknown): AapError {
  return mapAcpLikeErrorToAapError(err);
}

export function classifyAcpDomainError(err: unknown): DomainError {
  return classifyAcpLikeDomainError(err);
}
