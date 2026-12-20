import { AapError } from "@anywhere-labs/aap";
import type { AgyModelFamily, AgySessionSetupResult } from "../types.js";
import type { Payload } from "./connect.js";

type Catalog = NonNullable<AgySessionSetupResult["models"]>;
type Entry = NonNullable<Catalog["availableModels"]>[number];

const EFFORT_ORDER = ["off", "none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

function effortRank(level: string): number {
  const idx = EFFORT_ORDER.indexOf(level.toLowerCase() as (typeof EFFORT_ORDER)[number]);
  return idx === -1 ? EFFORT_ORDER.length : idx;
}

function sortEfforts(levels: string[]): string[] {
  return levels.sort((a, b) => effortRank(a) - effortRank(b));
}

export function modelEntries(data: Payload): Entry[] {
  const bySlug = new Map<string, Partial<Entry>>();
  for (const [family, group] of Object.entries<Payload>(data.groupedModels ?? {})) {
    for (const level of group.supportedThinkingLevels ?? []) {
      bySlug.set(family + "-" + level.thinkingSuffix, {
        family, familyName: group.displayName, effort: level.thinkingSuffix, effortName: level.thinkingDisplayName,
      });
    }
  }
  return (data.clientModelConfigs ?? []).flatMap((entry: Payload) => {
    const modelId = entry.modelOrAlias?.model;
    if (entry.disabled || !modelId) return [];
    const remaining = entry.quotaInfo?.remainingFraction;
    const reset = entry.quotaInfo?.resetTime;
    const description = typeof remaining === "number"
      ? Math.round(remaining * 100) + "% remaining" + (reset ? " · Resets " + reset : "") : undefined;
    return [{ modelId, name: entry.label ?? modelId, ...bySlug.get(entry.modelId), description,
      mimeTypes: Object.keys(entry.supportedMimeTypes ?? {}) }];
  });
}

export function families(entries: readonly Entry[], preferred?: string): AgyModelFamily[] {
  const groups = new Map<string, AgyModelFamily>();
  for (const entry of entries) {
    const id = entry.family || entry.modelId;
    const group = groups.get(id) ?? { id, name: entry.familyName || entry.name, thoughtLevels: [] as string[] };
    if (preferred === entry.modelId) group.defaultModelId = preferred;
    if (entry.effort) {
      if (!group.thoughtLevels.includes(entry.effort)) group.thoughtLevels.push(entry.effort);
      if (preferred === entry.modelId) group.defaultThoughtLevel = entry.effort;
    }
    groups.set(id, group);
  }
  for (const group of groups.values()) {
    sortEfforts(group.thoughtLevels);
  }
  return [...groups.values()];
}

export function selectedModel(catalog: Catalog, key: string, value: string) {
  const entries = catalog.availableModels ?? [];
  const current = entries.find(e => e.modelId === catalog.currentModelId);
  if (key === "thought_level" && current?.family) {
    return entries.find(e => e.family === current.family && e.effort === value)?.modelId;
  }
  if (key !== "model") return;
  return entries.find(e => e.modelId === value)?.modelId ??
    entries.find(e => e.family === value && e.effort === current?.effort)?.modelId ??
    entries.find(e => e.family === value)?.modelId;
}

export function selectCreationModel(catalog: Catalog, draft: Payload) {
  for (const key of Object.keys(draft)) {
    if (!["model", "thought_level", "mode"].includes(key) || typeof draft[key] !== "string")
      throw new AapError("invalid_argument", "Invalid Antigravity selection: " + key);
  }
  for (const key of ["model", "thought_level"]) {
    if (draft[key] === undefined) continue;
    const selected = selectedModel(catalog, key, draft[key]);
    if (!selected) throw new AapError("invalid_argument", "Invalid Antigravity selection: " + key);
    catalog.currentModelId = selected;
  }
}

export function setup(id: string, catalog: Catalog): AgySessionSetupResult {
  const entries = catalog.availableModels ?? [];
  const current = entries.find(e => e.modelId === catalog.currentModelId)
    ?? entries.find(e => e.modelId === catalog.defaultModelId) ?? entries[0];
  if (current) catalog = { ...catalog, currentModelId: current.modelId };
  const groups = families(entries, catalog.currentModelId);
  const configOptions: AgySessionSetupResult["configOptions"] = [];
  if (entries.length) configOptions.push({
    id: "model", category: "model", name: "Model", type: "select", currentValue: current?.family ?? catalog.currentModelId,
    options: groups.map(g => ({
      value: g.id, name: g.name,
      description: (current?.family === g.id ? current.description : undefined) ??
        entries.find(e => (e.modelId === g.id || e.family === g.id) && e.description)?.description,
    })),
  });
  if (current?.family && current.effort) configOptions.push({
    id: "thought_level", category: "thought_level", name: "Thinking Level", type: "select", currentValue: current.effort,
    options: entries.filter(e => e.family === current.family && e.effort)
      .sort((a, b) => effortRank(a.effort!) - effortRank(b.effort!))
      .map(e => ({ value: e.effort!, name: e.effortName ?? e.effort!, description: e.description })),
  });
  return { sessionId: id, models: catalog, configOptions, mimeTypes: current?.mimeTypes };
}
