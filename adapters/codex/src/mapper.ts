import {
  cap,
  type Command,
  type Selection,
  type SelectionValue,
  type SessionCapabilities,
  type ToolItem,
  type ToolKind,
} from "@anywhere-labs/aap";

type ModeTone = "accent" | "warning" | "danger";

/**
 * The permission levels the Codex app offers, in its own words. Plan is a collaboration mode in Codex, not a
 * permission level, so it is not one of them.
 */
export const CODEX_MODES: ReadonlyArray<{ value: string; label: string; description: string; tone?: ModeTone }> = [
  { value: "default", label: "Ask for approval", description: "Always ask to edit external files and use the internet" },
  { value: "auto", label: "Approve for me", description: "Only ask for actions detected as potentially unsafe" },
  {
    value: "bypass",
    label: "Full access",
    description: "Unrestricted access to the internet and any file on your computer",
    tone: "danger",
  },
];

export const EFFORT_LABELS: Record<string, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
};

export interface CodexCatalog {
  defaultModel?: string;
  models: Array<{ id: string; displayName: string; description: string; efforts: string[]; defaultEffort: string }>;
  profiles: Array<{ id: string; description: string | null; allowed: boolean }>;
  /** The level the user's Codex config already sets (`sandbox_mode`, `approvals_reviewer`); used when none is picked. */
  defaultMode?: string;
}

export function buildCodexPreSessionSelections(
  catalog: CodexCatalog,
  draft: Record<string, SelectionValue> = {},
): Selection[] {
  const selections: Selection[] = [];
  if (catalog.models.length > 0) {
    const wanted = typeof draft.model === "string" ? draft.model : undefined;
    const selected = catalog.models.find((m) => m.id === wanted) ?? catalog.models.find(m => m.id === catalog.defaultModel) ?? catalog.models[0]!;
    selections.push({
      id: "model",
      kind: "single",
      role: "model",
      label: "Model",
      placement: "primary",
      value: selected.id,
      options: catalog.models.map((m) => ({
        value: m.id,
        label: m.displayName,
        ...(m.description ? { description: m.description } : {}),
      })),
    });
    if (selected.efforts.length > 0) {
      const wantedEffort = typeof draft.effort === "string" ? draft.effort : undefined;
      const chosen = wantedEffort && selected.efforts.includes(wantedEffort) ? wantedEffort : selected.defaultEffort;
      selections.push({
        id: "effort",
        kind: "single",
        role: "effort",
        label: "Effort",
        placement: "primary",
        value: chosen,
        options: selected.efforts.map((e) => ({ value: e, label: EFFORT_LABELS[e] ?? e })),
      });
    }
  }
  const wantedMode = typeof draft.mode === "string" ? draft.mode : undefined;
  const fallback = CODEX_MODES.some((m) => m.value === catalog.defaultMode) ? catalog.defaultMode! : "default";
  const mode = CODEX_MODES.some((m) => m.value === wantedMode) ? wantedMode! : fallback;
  selections.push({
    id: "mode",
    kind: "single",
    role: "mode",
    label: "Permissions",
    placement: "primary",
    value: mode,
    options: CODEX_MODES.map((m) => ({
      value: m.value,
      label: m.label,
      description: m.description,
      ...(m.tone ? { tone: m.tone } : {}),
    })),
  });
  return selections;
}

export const CODEX_LOCKED_REASON = "locked_by_other_writer";
export const CODEX_PROVIDER_UNAVAILABLE_REASON = "model_provider_not_configured";

export interface CodexModelProviderSummary {
  id: string;
  name: string;
}

export interface CodexProviderCatalog {
  defaultProviderId: string;
  providers: CodexModelProviderSummary[];
}

export function buildCodexCommands(flags: {
  running: boolean;
  exists?: boolean;
  locked?: boolean;
  providerUnavailable?: boolean;
}): Command[] {
  const disabled = Boolean(flags.locked || flags.providerUnavailable || flags.running || flags.exists === false);
  const disabledReason = flags.locked
    ? CODEX_LOCKED_REASON
    : flags.providerUnavailable
      ? CODEX_PROVIDER_UNAVAILABLE_REASON
      : flags.running
        ? "turn_running"
        : flags.exists === false
          ? "no_session"
          : undefined;
  return [
    {
      id: "compact",
      name: "compact",
      description: "Compact the conversation context.",
      source: "builtin",
      execution: "action",
      args: { mode: "none" },
      ...(disabled ? { disabled: true, ...(disabledReason ? { disabled_reason: disabledReason } : {}) } : {}),
    },
  ];
}

export function buildCodexCapabilities(flags: {
  noRevert?: boolean;
  running: boolean;
  locked?: boolean;
  providerUnavailable?: boolean;
}): SessionCapabilities {
  if (flags.locked) {
    const locked = cap(true, false, CODEX_LOCKED_REASON);
    return {
      send: locked,
      steer: locked,
      queue: locked,
      interrupt: cap(true, false, "no_active_turn"),
      rename: locked,
      delete: locked,
      fork: locked,
      rewind: flags.noRevert ? cap(false) : locked,
      set_selections: locked,
      run_command: locked,
      input_image: locked,
      input_audio: cap(false),
      input_file: locked,
    };
  }
  if (flags.providerUnavailable) {
    const unavailable = cap(true, false, CODEX_PROVIDER_UNAVAILABLE_REASON);
    return {
      send: unavailable,
      steer: unavailable,
      queue: unavailable,
      interrupt: cap(true, false, "no_active_turn"),
      rename: unavailable,
      delete: cap(true, true),
      fork: cap(true, true),
      rewind: flags.noRevert ? cap(false) : unavailable,
      set_selections: unavailable,
      run_command: unavailable,
      input_image: unavailable,
      input_audio: cap(false),
      input_file: unavailable,
    };
  }
  const busy = flags.running;
  return {
    send: busy ? cap(true, false, "turn_running") : cap(true, true),
    steer: busy ? cap(true, true) : cap(true, false, "no_active_turn"),
    queue: busy ? cap(true, true) : cap(true, false, "session_idle"),
    interrupt: busy ? cap(true, true) : cap(true, false, "no_active_turn"),
    rename: cap(true, true),
    delete: busy ? cap(true, false, "turn_running") : cap(true, true),
    fork: busy ? cap(true, false, "turn_running") : cap(true, true),
    rewind: flags.noRevert ? cap(false) : busy ? cap(true, false, "turn_running") : cap(true),
    set_selections: cap(true, true),
    run_command: busy ? cap(true, false, "turn_running") : cap(true, true),
    input_image: cap(true, true),
    input_audio: cap(false),
    input_file: cap(true, true),
  };
}

export function toolKind(name: string): ToolKind {
  if (name.startsWith("unified_exec") || name === "shell") return "execute";
  if (name.startsWith("fs_")) {
    if (name === "fs_readFile" || name === "fs_readDirectory" || name === "fs_getMetadata") return "read";
    if (name === "fs_writeFile" || name === "fs_createDirectory" || name === "fs_copy" || name === "fs_remove") return "write";
  }
  if (name.startsWith("web_")) return "fetch";
  return "other";
}

function clip(text: string, max = 120): string {
  const one = text.replace(/\s+/gu, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

export function toolTitle(name: string, args: unknown): string {
  const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  const a = isRec(args) ? args : {};
  const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
  if (name === "unified_exec" || name === "shell") return clip(str(a.command) ?? "Shell");
  if (name === "fs_readFile") return `Read ${str(a.path) ?? ""}`.trim();
  if (name === "fs_writeFile") return `Write ${str(a.path) ?? ""}`.trim();
  if (name === "fs_createDirectory") return `Mkdir ${str(a.path) ?? ""}`.trim();
  if (name === "fs_remove") return `Remove ${str(a.path) ?? ""}`.trim();
  if (name.startsWith("web_")) return clip(`Fetch ${str(a.url) ?? ""}`.trim());
  return name;
}
