import { AapError, type Selection } from "@anywhere-labs/aap";
import type { AgyPermissionPreset } from "../store.js";
import type { Backend, Payload } from "./connect.js";

const presets = {
  default: "AGENT_PERMISSION_PRESET_UNSPECIFIED",
  "request-review": "AGENT_PERMISSION_PRESET_REQUEST_REVIEW",
  auto: "AGENT_PERMISSION_PRESET_AUTO",
  turbo: "AGENT_PERMISSION_PRESET_TURBO",
};
const keys = Object.keys(presets) as AgyPermissionPreset[];

export function nativePreset(value?: string): AgyPermissionPreset | undefined {
  if (!value) return "default";
  if (value === "AGENT_PERMISSION_PRESET_DEFAULT") return "request-review";
  return keys.find(key => presets[key] === value);
}

export function allowedModes(policy: Payload): AgyPermissionPreset[] {
  const controls = policy.agentControls;
  if (controls?.permissionPresetLocked || controls?.permissionPresetFrozen) return [];
  if (!policy.adminControlsApplicable && !controls?.maxPermissionPreset) return keys;
  const max = nativePreset(controls?.maxPermissionPreset);
  return max && max !== "default" ? keys.slice(0, keys.indexOf(max) + 1) : ["default", "request-review"];
}

export function modeSelection(value: AgyPermissionPreset, allowed: AgyPermissionPreset[]): Selection {
  if (!allowed.includes(value)) value = allowed.includes("default") ? "default" : allowed[0] ?? "default";
  return { id: "mode", kind: "single", label: "Conversation permissions", placement: "primary", role: "mode",
    value, ...(value === "auto" ? { tone: "warning" as const } : value === "turbo" ? { tone: "danger" as const } : {}),
    options: [
      { value: "default", label: "Use host settings" },
      { value: "request-review", label: "Request Review", description: "Ask before operations outside the sandbox." },
      { value: "auto", label: "Auto", tone: "warning" as const },
      { value: "turbo", label: "Turbo", tone: "danger" as const, description: "Allow unrestricted commands and file access." },
    ].filter(option => allowed.includes(option.value as AgyPermissionPreset)) };
}

export async function policyFor(server: Backend, signal?: AbortSignal) {
  if (server.supportsPolicy === false) return [];
  try { return allowedModes(await server.call("FetchAdminControls", {}, signal)); }
  catch { signal?.throwIfAborted(); return []; }
}

export async function readMode(server: Backend, id: string, signal?: AbortSignal) {
  const rows = await server.call("GetAllCascadeTrajectories", {}, signal);
  const row = rows.trajectorySummaries?.[id];
  return row ? nativePreset(row.annotations?.permissionPreset) : undefined;
}

export async function changeMode(server: Backend, id: string, value: AgyPermissionPreset, signal?: AbortSignal) {
  const allowed = await policyFor(server, signal);
  if (!allowed.includes(value)) throw new AapError("unsupported_capability", "Permission preset unavailable under host policy");
  await server.call("UpdateConversationAnnotations", {
    cascadeId: id, annotations: { permissionPreset: presets[value] }, mergeAnnotations: true,
  }, signal);
  if (await readMode(server, id, signal) !== value) throw new AapError("busy", "Antigravity did not confirm the permission change");
  return allowed;
}
