import type { QueuedMessage } from "@anywhere-labs/aap";
import type { Payload } from "./connect.js";
import { patchList } from "./feed.js";

import { bytes } from "./wire.js";

export function queuedInput(payload: string) {
  try {
    const input = bytes(Buffer.from(payload, "base64"), 19);
    if (input) return { client: bytes(input, 19)?.toString(), text: bytes(input, 2)?.toString() };
  } catch { /* Opaque entries remain cancellable by their server ID. */ }
  return {};
}

export class NativeQueue {
  private entries: Payload[] = [];
  private readonly ids = new Map<string, string>();
  update(change: Payload, first: boolean): QueuedMessage[] {
    const entries = first ? [] : this.entries.slice(0, change.totalLength ?? 0);
    patchList(entries, change, "pendingAgentMessages");
    this.entries = entries;
    this.ids.clear();
    return entries.flatMap(m => {
      if (m.sender !== "user" || !m.id || !m.recipient ||
          m.deliveryStrategy !== "MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE") return [];
      const { client, text } = queuedInput(m.stepPayload);
      const id = "native:" + (client || m.id);
      const unique = this.ids.has(id) ? "native:" + m.id : id;
      this.ids.set(unique, m.id);
      return [{ id: unique, client_msg_id: client, created_at: m.timestamp ?? new Date().toISOString(),
        parts: [{ type: "text" as const, text: text || "[Queued message]" }] }];
    });
  }
  target(id: string) {
    const messageId = this.ids.get(id);
    const entry = messageId && this.entries.find(m => m.id === messageId);
    if (entry) return { messageId, recipient: entry.recipient };
  }
  get pending() { return this.ids.size > 0; }
}
