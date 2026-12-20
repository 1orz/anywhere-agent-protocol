import { randomUUID } from "node:crypto";
import { AapError, type Snapshot, type Turn } from "@anywhere-labs/aap";
import { agyBlockToAapPart, mergeAgyToolCallIntoItem } from "../mapper.js";
import type { AgyToolCall } from "../types.js";
import type { Backend, Payload } from "./connect.js";
import type { MediaCache } from "./media.js";
import { projectSteps } from "./trajectory.js";

export interface HistoryWindow {
  track: string;
  start: number;
}

const pageSize = 768;
const changed = () => new AapError("busy", "Antigravity history changed. Reload the conversation.");

/** The unary Steps RPC accepts only an offset. Stream just the requested range,
 * validate each index and release the subscription as soon as the page arrives. */
async function slice(server: Backend, id: string, track: string, start: number, end: number, signal?: AbortSignal) {
  const stop = new AbortController();
  const timeout = AbortSignal.timeout(8000);
  const combined = AbortSignal.any(signal ? [stop.signal, timeout, signal] : [stop.signal, timeout]);
  try {
    for await (const { update } of server.stream("StreamAgentStateUpdates", {
      conversationId: id, subscriberId: randomUUID(), trajectoryVerbosity: "CLIENT_TRAJECTORY_VERBOSITY_PROD_UI",
      initialStepsPageBounds: { startIndex: start, endIndexExclusive: end },
      initialGeneratorMetadatasPageBounds: { startIndex: 0, endIndexExclusive: 1 },
      initialExecutorMetadatasPageBounds: { startIndex: 0, endIndexExclusive: 1 },
    }, combined)) {
      if (!update) continue;
      if (update.conversationId !== id || update.trajectoryId !== track) throw changed();
      const patch = update.mainTrajectoryUpdate?.stepsUpdate;
      if (!patch) continue;
      const steps: Payload[] = patch.steps ?? [];
      const indices: number[] = patch.indices ?? [];
      if (!Number.isSafeInteger(patch.totalLength) || patch.totalLength < end || steps.length !== end - start || indices.length !== steps.length ||
          indices.some((idx, i) => idx !== start + i)) throw changed();
      return steps;
    }
    throw changed();
  } finally { stop.abort(); }
}

/** Keep the paging cursor independent of the mutable live projection. Older
 * pages cannot change the current checklist, usage, pending approvals or turn. */
export async function historyPage(server: Backend, id: string, track: string, before: number, maxTurns: number,
  media: MediaCache, signal?: AbortSignal) {
  let start = before;
  const steps: Payload[] = new Array(before);
  let users = 0;
  while (start > 0 && !users) {
    const offset = Math.max(0, start - pageSize);
    const batch = await slice(server, id, track, offset, start, signal);
    for (let i = batch.length - 1; i >= 0; i--) {
      const step = batch[i]!;
      steps[offset + i] = step;
      if (step.userInput && ++users >= maxTurns) break;
    }
    start = offset;
  }
  let first = start;
  while (first < steps.length && !steps[first]?.userInput) first++;
  if (first === steps.length) return { turns: [], has_more: false };
  const turns: Turn[] = [];
  let turn: Turn | undefined;
  // A past step cannot ask a new question even if a stale backend reports WAITING.
  projectSteps(id, { steps, track, startIndex: first, project: "", idle: true },
    { media, steps: [], approvals: new Map(), historyOnly: true }, server, update => {
      const stable: string | undefined = update.messageId ?? update.toolCallId;
      if (!stable?.startsWith(track + ":")) return;
      const idx = Number(stable.slice(track.length + 1));
      const step = steps[idx];
      if (update.sessionUpdate === "user_message_chunk" && step?.userInput && turn?.seq !== idx + 1) {
        const started = step.metadata?.createdAt ?? new Date(0).toISOString();
        turn = { id: "history_" + idx, seq: idx + 1, started_at: started, status: "completed", items: [] };
        turns.push(turn);
      }
      if (!turn || !step) return;
      const base = { id: stable, stable_id: stable, seq: turn.items.length };
      switch (update.sessionUpdate) {
        case "user_message_chunk":
        case "agent_message_chunk": {
          const part = agyBlockToAapPart(update.content);
          if (!part) break;
          if (update.sessionUpdate === "user_message_chunk") {
            const user = turn.items[0];
            if (user?.type === "user") user.parts.push(part);
            else turn.items.push({ ...base, type: "user", parts: [part] });
          } else turn.items.push({ ...base, type: "message", parts: [part] });
          break;
        }
        case "agent_thought_chunk":
          turn.items.push({ ...base, id: "thought_" + stable, type: "thinking", text: update.content.text });
          break;
        case "tool_call":
          turn.items.push(mergeAgyToolCallIntoItem(undefined, update as AgyToolCall, base.seq));
          break;
        case "notice":
          turn.items.push({ ...base, type: "notice", kind: update.kind, title: update.title, detail: update.detail });
          break;
        case "checkpoint":
          turn.items.push({ ...base, type: "notice", kind: "compaction", title: "Conversation compacted", detail: update.summary });
          break;
      }
    }, async () => ({}));
  return { turns, has_more: first > 0 };
}

/** Respect max_turns as an upper bound. Keep each turn intact, including
 * its diffs. A single large last turn may exceed the soft byte budget. */
export function boundWatchSnapshot(snapshot: Snapshot) {
  let size = 0;
  for (let i = snapshot.turns.length - 1; i >= 0; i--) {
    size += Buffer.byteLength(JSON.stringify(snapshot.turns[i]));
    if (size > 1024 * 1024) {
      const start = Math.min(i + 1, snapshot.turns.length - 1);
      if (start > 0) return { ...snapshot, turns: snapshot.turns.slice(start), has_more: true };
      break;
    }
  }
  return snapshot;
}
