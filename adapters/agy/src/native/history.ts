import { AapError, type Turn } from "@anywhere-labs/aap";
import type { Payload } from "./connect.js";
import type { RecordView } from "./handoff.js";

// Compaction can retain an empty userInput object with no visible message.
// It is a step in the trajectory, but cannot anchor an AAP turn.
export function hasPrompt(step: Payload | undefined) {
  const input = step?.userInput;
  return !!(input?.userResponse || input?.items?.length || input?.images?.length || input?.media?.length);
}

/** Both native operations include the chosen step. Locate the first
 * subsequent user item, including when multiple steers share one turn. */
export function boundary(turns: Turn[], target: string, view: RecordView) {
  const i = turns.findIndex(t => t.id === target);
  if (i < 0) throw new AapError("not_found", "Unknown turn");
  const users = turns.flatMap(t => t.items.filter(item => item.type === "user"));
  const starts: number[] = [];
  for (let idx = view.startIndex ?? 0; idx < view.steps.length; idx++) {
    if (hasPrompt(view.steps[idx])) starts.push(idx);
  }
  if (!view.idle || !users.length || starts.length !== users.length ||
      users.some((item, j) => (item.stable_id ?? item.id) !== view.track + ":" + starts[j])) {
    throw new AapError("busy", "Antigravity history has changed. Refresh this conversation.");
  }
  const count = turns.slice(0, i + 1).flatMap(t => t.items.filter(item => item.type === "user")).length;
  return (starts[count] ?? view.steps.length) - 1;
}

function tokenCount(value: unknown) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

export function usage(steps: Payload[], startIndex = 0) {
  let input = 0, output = 0, used = 0;
  for (let i = startIndex; i < steps.length; i++) {
    const value = steps[i]?.metadata?.modelUsage;
    if (!value) continue;
    const prompt = tokenCount(value.inputTokens) + tokenCount(value.cacheReadTokens);
    const reply = tokenCount(value.outputTokens);
    input += prompt;
    output += reply;
    if (prompt) used = prompt + reply;
  }
  return input || output ? { sessionUpdate: "usage_update", used, input, output } : undefined;
}
