import type { ContentPart, TimelineItem } from "@anywhere-labs/aap";
import { displayParts } from "./async-questions.js";

/** Keep local references usable. Never embed remote data URLs or opaque file IDs in host paths. */
export function userMessage(item: any, seq: number): TimelineItem | null {
  const parts: ContentPart[] = [];
  for (const c of Array.isArray(item.content) ? item.content : []) {
    if (c?.type === "text" && typeof c.text === "string" && c.text) parts.push({ type: "text", text: c.text });
    else if (["localImage", "localAudio"].includes(c?.type) && typeof c.path === "string" && c.path) {
      parts.push({ type: "attachment", path: c.path });
    } else if (["mention", "skill"].includes(c?.type) && c.name) {
      parts.push({ type: "text", text: (c.type === "mention" ? "@" : "$") + c.name });
    } else if (c?.type === "image" || c?.type === "audio") {
      parts.push({ type: "text", text: c.type === "image" ? "[Image]" : "[Audio]" });
    }
  }
  const client = item.clientId ?? item.clientUserMessageId;
  return parts.length ? { id: item.id, seq, type: "user", parts: displayParts(parts),
    ...(typeof client === "string" && client ? { client_msg_id: client } : {}) } : null;
}

export function collaboration(item: any, seq: number, done: boolean): TimelineItem {
  return {
    id: item.id, seq, type: "tool", title: String(item.tool || "Agent"),
    kind: "other", status: item.status === "failed" ? "failed" : done || item.status === "completed" ? "completed" : "in_progress",
    input: { prompt: item.prompt, threads: item.receiverThreadIds, model: item.model },
    output: item.agentsStates, ext: {
      "codex/children": item.receiverThreadIds,
      ...(item.senderThreadId ? { "codex/sender": item.senderThreadId } : {}),
      ...(item.tool ? { "codex/tool": item.tool } : {}),
    },
  };
}
