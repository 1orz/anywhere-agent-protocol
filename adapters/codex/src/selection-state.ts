import { AapError, type SelectionValue } from "@anywhere-labs/aap";
import { CODEX_MODES, type CodexCatalog } from "./mapper.js";

type Model = CodexCatalog["models"][number];

const EFFORT_ORDER = ["off", "none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

function sortEfforts(efforts: string[]): string[] {
  return [...efforts].sort((a, b) => {
    const ai = EFFORT_ORDER.indexOf(a.toLowerCase() as (typeof EFFORT_ORDER)[number]);
    const bi = EFFORT_ORDER.indexOf(b.toLowerCase() as (typeof EFFORT_ORDER)[number]);
    return (ai === -1 ? EFFORT_ORDER.length : ai) - (bi === -1 ? EFFORT_ORDER.length : bi);
  });
}

export function normalizeModels(rows: any[], config: Record<string, unknown> = {}) {
  const preferred = rows.find(m => m.id === config.model || (config.model && m.model === config.model))
    ?? rows.find(m => m.isDefault) ?? rows[0];
  const models: Model[] = rows.map(m => {
    const efforts: string[] = sortEfforts((m.supportedReasoningEfforts ?? []).map((e: any) => e.reasoningEffort));
    const configured = config.model_reasoning_effort;
    const effort = m === preferred && typeof configured === "string" && efforts.includes(configured)
      ? configured : m.defaultReasoningEffort;
    return { id: m.id, displayName: m.displayName ?? m.id, description: m.description ?? "", efforts,
      defaultEffort: efforts.includes(effort) ? effort : efforts[0] ?? "" };
  });
  return { models, defaultModel: preferred?.id as string | undefined };
}

// A restored thread may use a model that model/list currently hides.
export function withCurrentModel(catalog: CodexCatalog, id?: string, effort?: string): CodexCatalog {
  if (!id || catalog.models.some(m => m.id === id)) return catalog;
  return { ...catalog, models: [...catalog.models, {
    id, displayName: id, description: "", efforts: effort ? [effort] : [], defaultEffort: effort ?? "",
  }] };
}

export function resolveSelections(catalog: CodexCatalog, modes: { mode: string }[],
  values: Record<string, SelectionValue>, previous: { model?: string; effort?: string } = {}) {
  for (const [key, value] of Object.entries(values)) {
    if (typeof value !== "string" || !["model", "effort", "mode", "collaboration"].includes(key))
      throw new AapError("invalid_argument", "Invalid selection: " + key);
  }
  const { model, effort, mode, collaboration } = values as Record<string, string>;
  const id = model ?? previous.model ?? catalog.defaultModel ?? catalog.models[0]?.id;
  const entry = catalog.models.find(m => m.id === id);
  if (model !== undefined && !entry) throw new AapError("invalid_argument", "Unknown model: " + model);
  if (effort !== undefined && !entry?.efforts.includes(effort))
    throw new AapError("invalid_argument", "Unknown effort level: " + effort);
  if (mode !== undefined && !CODEX_MODES.some(m => m.value === mode))
    throw new AapError("invalid_argument", "Unknown permission mode: " + mode);
  if (collaboration !== undefined && !modes.some(m => m.mode === collaboration))
    throw new AapError("invalid_argument", "Unknown collaboration mode");
  const fallback = previous.effort && entry?.efforts.includes(previous.effort) ? previous.effort : entry?.defaultEffort;
  return { model, effort: effort ?? (model !== undefined ? fallback || undefined : previous.effort), mode, collaboration };
}
