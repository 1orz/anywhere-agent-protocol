import type { QueuedMessage } from "@anywhere-labs/aap";
import type { Payload } from "./connect.js";
import { patchList } from "./feed.js";

// PendingAgentMessage.stepPayload is a serialized gemini_coder.Step.
// Only extract the two UTF-8 fields we need. Bound lengths before slicing.
function bytes(data: Buffer, field: number): Buffer | undefined {
  let offset = 0;
  function uint() {
    let n = 0;
    for (let shift = 0; shift < 70 && offset < data.length; shift += 7) {
      const b = data[offset++]!;
      n += (b & 127) * 2 ** shift;
      if (b < 128) return n;
    }
    throw Error("Invalid message");
  }
  while (offset < data.length) {
    const tag = uint();
    switch (tag & 7) {
      case 0: uint(); break;
      case 1: offset += 8; break;
      case 5: offset += 4; break;
      case 2: {
        const size = uint();
        if (size > data.length - offset) throw Error("Truncated message");
        if (tag >>> 3 === field) return data.subarray(offset, offset + size);
        offset += size;
        break;
      }
      default: throw Error("Invalid wire type");
    }
  }
}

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
