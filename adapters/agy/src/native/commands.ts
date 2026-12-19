import { AapError, type CommandInvocation } from "@anywhere-labs/aap";
import type { Backend, Payload } from "./connect.js";

/** The model-facing definition stays local. Only names and descriptions go into AAP. */
export async function commands(server: Backend, id: string, projectId: string, model?: string, signal?: AbortSignal) {
  const entries = new Map<string, Payload>();
  if (!model) return entries;
  const timeout = AbortSignal.timeout(3000);
  const data = await server.call("GetSlashCommands", {
    cascadeId: id, projectId, cascadeConfig: { plannerConfig: { planModel: model, requestedModel: { model } } },
  }, signal ? AbortSignal.any([signal, timeout]) : timeout).catch(() => undefined);
  signal?.throwIfAborted();
  for (const entry of data?.commands ?? []) {
    const info = entry.info;
    if (!info?.name || entry.arguments?.length || entries.has(info.name)) continue;
    if (info.type === "SLASH_COMMAND_TYPE_SKILL" || info.type === "SLASH_COMMAND_TYPE_SYSTEM") {
      entries.set(info.name, entry);
    }
  }
  return entries;
}

export function commandList(entries: Map<string, Payload>) {
  return [...entries.values()].map(entry => ({
    name: entry.info.name as string, description: entry.description ?? entry.title,
    builtin: entry.info.type === "SLASH_COMMAND_TYPE_SYSTEM",
  }));
}

export function commandItems(entries: Map<string, Payload>, invocation: CommandInvocation): Payload[] {
  const definition = entries.get(invocation.id);
  if (!definition || invocation.name !== invocation.id) {
    throw new AapError("unsupported_capability", "This command is unavailable for the current Antigravity project");
  }
  return [{ item: { slashCommand: { info: definition.info } } },
    ...(invocation.args?.trim() ? [{ text: invocation.args.trim() }] : [])];
}
