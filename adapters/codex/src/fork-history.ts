import type { CodexRpcLike } from "./rpc.js";

function interactive(item: any): boolean {
  return item?.type === "collabAgentToolCall" || item?.type === "subAgentActivity" ||
    item?.questions?.length > 0 || item?.name === "request_user_input_async";
}

/** Forks copy the source timeline. Keep identifiers only, never a second transcript. */
export class ForkHistory {
  private source?: string;
  private createdAt?: number;
  private inherited?: Set<string>;
  private reading?: Promise<void>;
  private readonly local = new Set<string>();

  constructor(private readonly sessionId: string, private readonly lookup?: (id: string) => string | undefined) {}

  observe(thread: any) {
    this.setSource(thread?.forkedFromId);
    if (typeof thread?.createdAt === "number") this.createdAt ??= thread.createdAt;
  }

  setSource(id: unknown) {
    if (typeof id === "string" && id && id !== this.sessionId) this.source ??= id;
  }

  private index(turns: readonly any[]) {
    const ids = new Set<string>();
    for (const turn of turns) {
      for (const item of turn.items ?? []) {
        if (!interactive(item)) continue;
        if (turn.id) ids.add(turn.id);
        const id = item.call_id ?? item.callId ?? item.id;
        if (id) ids.add(id);
      }
    }
    this.inherited = ids;
  }

  /** A fork response normally omits turns. Read the source once, only for interactive history. */
  prepare(rpc: CodexRpcLike, turns: readonly any[]) {
    if (this.inherited || !turns.some(t => t.items?.some(interactive))) return;
    if (!this.source) this.setSource(this.lookup?.(this.sessionId));
    if (!this.source) return;
    // Both timestamps are Unix seconds. Same-second turns require an exact comparison.
    if (this.createdAt !== undefined) {
      for (const turn of turns) {
        if (turn.startedAt > this.createdAt && turn.items?.some(interactive)) this.local.add(turn.id);
      }
    }
    if (!this.reading) {
      const threadId = this.source;
      this.reading = rpc.request<{ thread?: any }>("thread/read", { threadId, includeTurns: true })
        .then(({ thread }) => {
          if (thread?.id === threadId && Array.isArray(thread.turns) && thread.turns.length) this.index(thread.turns);
        }).catch(() => {
          // A missing source must not prevent opening the fork. Retry on the next history refresh.
        }).finally(() => { this.reading = undefined; });
    }
    return this.reading;
  }

  inheritedItem(turnId: string | undefined, itemId: string | undefined, replay: boolean): boolean {
    if (!this.source) return false;
    if (!this.inherited) return replay && !(turnId && this.local.has(turnId));
    return Boolean((turnId && this.inherited.has(turnId)) || (itemId && this.inherited.has(itemId)));
  }
}
