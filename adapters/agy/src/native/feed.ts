import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import type { Backend, Payload } from "./connect.js";
import { readView, type RecordView } from "./handoff.js";

// StepsUpdate contains complete replacements at the specified indices.
// Validate the entire patch before mutating the subscription's private array.
export function patchList<T>(list: T[], patch: Payload, field: string): number[] {
  const { indices = [], totalLength = 0 } = patch;
  const values = patch[field] ?? [];
  const growth = totalLength - list.length;
  const unique = new Set<number>(indices);
  if (!Number.isSafeInteger(totalLength) || growth < 0 || growth > unique.size ||
      !Array.isArray(values) || values.length !== indices.length || unique.size !== values.length ||
      indices.some((n: number) => !Number.isSafeInteger(n) || n < 0 || n >= totalLength)) {
    throw Error("Invalid Antigravity patch");
  }
  for (let i = list.length; i < totalLength; i++) if (!unique.has(i)) throw Error("Missing Antigravity step");
  for (const [i, index] of indices.entries()) list[index] = values[i];
  return indices;
}

export async function* followSteps(server: Backend, id: string, initial: RecordView, signal: AbortSignal,
  onEvent?: (update: Payload, first: boolean) => void) {
  let view = { ...initial, steps: initial.steps.slice() };
  let delay = 200, failures = 0;
  while (!signal.aborted) {
    const ctrl = new AbortController();
    try {
      let first = true;
      const startIndex = view.startIndex ?? 0;
      const req: Payload = {
        conversationId: id,
        subscriberId: randomUUID(),
        trajectoryVerbosity: "CLIENT_TRAJECTORY_VERBOSITY_PROD_UI",
        ...(startIndex > 0
          ? {
              initialStepsPageBounds: { startIndex, endIndexExclusive: Math.max(view.steps.length, startIndex) + 1000 },
              initialGeneratorMetadatasPageBounds: { startIndex: 0, endIndexExclusive: 1 },
              initialExecutorMetadatasPageBounds: { startIndex: 0, endIndexExclusive: 1 },
            }
          : {}),
      };
      for await (const { update } of server.stream("StreamAgentStateUpdates",
        req, AbortSignal.any([signal, ctrl.signal]))) {
        signal.throwIfAborted();
        if (!update) continue;
        if (update.conversationId !== id || update.trajectoryId !== view.track) throw Error("Trajectory changed");
        const patch = update.mainTrajectoryUpdate?.stepsUpdate;
        const indices = patch ? patchList(view.steps, patch, "steps") : [];
        const idle = (update.fullyIdle || update.status === "CASCADE_RUN_STATUS_IDLE") &&
          view.steps.every(step => !step || /_(DONE|ERROR|CANCELED|SKIPPED|CLEARED)$/.test(step.status));
        onEvent?.(update, first);
        first = false;
        delay = 200;
        if (indices.length || idle !== view.idle || update.contextWindowUsage || update.pendingAgentMessagesUpdate) {
          view = { ...view, idle, context: update.contextWindowUsage ?? view.context };
          yield { view, indices };
        }
      }
    } catch { signal.throwIfAborted(); }
    finally { ctrl.abort(); }
    // A lost feed can also lose the last completion. Recover once per
    // reconnect, backing off for old hosts that do not support streaming.
    await wait(delay, undefined, { signal });
    delay = Math.min(5000, delay * 2);
    try {
      view = await readView(server, id, signal);
      if (view.track !== initial.track) throw Error("Antigravity history changed");
      failures = 0;
      yield { view, indices: undefined };
      view = { ...view, steps: view.steps.slice() };
    } catch (err) {
      if (++failures >= 3) throw err;
    }
  }
}
