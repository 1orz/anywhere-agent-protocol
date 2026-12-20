import { inactive, rejectedSteer, validTurnId } from "./turn-state.js";
import { userMessage } from "./desktop-items.js";
import { MAX_TURNS_PAGE_SIZE, readThreadMetadataAndRecentTurns } from "./pagination.js";
import { AapError, cap, type AapSessionEngine, type Turn, type TimelineItem, type SlotSummary, type SendResult } from "@anywhere-labs/aap";
import type { CodexRpcLike } from "./rpc.js";

interface Child {
  parent: string;
  threadId: string;
  slot: SlotSummary & { kind: "timeline" };
  reading?: Promise<void>;
  buffered?: { method: string; params: any }[];
  attached?: boolean;
  active?: string;
  readOnly?: boolean;
  pending?: Set<string>;
}

/** Only a thread referenced by a parent item is addressable as a child. */
export class Children {
  private children = new Map<string, Child>();
  constructor(private rpc: CodexRpcLike, private engine: AapSessionEngine,
    private project: (raw: any[], previous: Turn[]) => Turn[],
    private map: (raw: any, seq: number, done: boolean) => TimelineItem | null,
    private cancelPending: (parent: string, thread: string, removed?: boolean) => void,
    private paginationSupport?: { isUnsupported: () => boolean; markUnsupported: () => void }) {}

  find(threadId: string) {
    const child = this.children.get(threadId);
    if (child && this.engine.hasSession(child.parent) &&
        this.engine.getSlots(child.parent, ["timeline"]).some(slot => slot.id === child.slot.id)) return child;
  }

  private readonly parents = new Map<string, string>();

  /** Codex 0.179+ sends parentThreadId. Older versions nest it in the spawn source. */
  recordParent(thread: any): boolean {
    const id = thread?.id;
    const parent = thread?.parentThreadId ?? thread?.source?.subAgent?.thread_spawn?.parent_thread_id;
    if (typeof id !== "string" || !id || typeof parent !== "string" || !parent || parent === id) return false;
    this.bind(id, parent);
    return true;
  }

  private bind(id: string, parent: string) {
    const old = this.find(id);
    if (old && old.parent !== parent) {
      this.forget(old.parent, old.slot.id);
      this.engine.deleteSlot(old.parent, old.slot.id);
    }
    this.parents.set(id, parent);
  }

  owns(parent: string, id: string) {
    return this.parents.get(id) === parent && this.find(id)?.parent === parent;
  }

  link(parent: string, turn: string, item: any, replay = false) {
    if (item.senderThreadId && item.senderThreadId !== parent) return;
    const ids = item.type === "collabAgentToolCall" ? item.receiverThreadIds :
      item.type === "subAgentActivity" ? [item.agentThreadId] : [];
    for (const threadId of ids ?? []) {
      if (typeof threadId !== "string" || !threadId || threadId === parent) continue;
      const owner = this.parents.get(threadId);
      if (owner && owner !== parent) continue;
      // Waiting for or messaging another thread never grants authority over its requests.
      const spawned = item.tool === "spawnAgent" && item.senderThreadId === parent;
      const liveChild = !replay && (!item.tool || item.tool === "spawnAgent");
      if (!owner && (spawned || liveChild)) this.bind(threadId, parent);
      if (!this.parents.has(threadId) && item.tool) continue;
      const slotId = "subagent:" + threadId;
      const id = "ref:" + threadId;
      let child = this.find(threadId);
      if (child && child.parent !== parent) continue;
      if (!child) {
        child = { parent, threadId, slot: {
          kind: "timeline", role: "subagent", id: slotId, status: "ready",
          title: item.agentPath || "Agent " + threadId.slice(-8), parent_turn_id: turn, parent_item_id: item.id,
          updated_at: new Date().toISOString(),
        } };
        this.children.set(threadId, child);
        this.engine.upsertTimelineSlot(parent, child.slot);
      }
      if (child.slot.parent_turn_id === turn && !this.engine.getItem(parent, turn, id)) {
        this.engine.upsertItem(parent, turn, { id, seq: this.engine.allocateItemSeq(parent, turn), type: "slot_ref",
          title: child.slot.title, role: child.slot.role, slot_id: slotId });
      }
    }
  }

  lookup(parent: string, slot: string) {
    const child = this.find(slot.slice("subagent:".length));
    if (!child || child.parent !== parent || child.slot.id !== slot) throw new AapError("not_found", "Unknown child thread");
    return child;
  }

  forget(parent: string, slot: string) {
    const child = this.children.get(slot.slice("subagent:".length));
    if (child && child.parent === parent && child.slot.id === slot) {
      this.cancelPending(parent, child.threadId, true);
      this.children.delete(child.threadId);
    }
  }

  invalidate(threadId: string) {
    const child = this.find(threadId);
    if (!child) return;
    child.attached = false;
    child.readOnly = true;
    if (child.active) {
      const slotId = child.slot.id;
      const turn = this.engine.getTurn(child.parent, child.active, slotId);
      if (turn?.status === "running") this.engine.upsertTurn(child.parent, {
        ...turn, status: "interrupted", ended_at: new Date().toISOString(),
      }, { slotId });
      child.active = undefined;
      child.slot.status = "cancelled";
    }
    child.slot.capabilities = { send: cap(true, false), steer: cap(true, false), interrupt: cap(true, false) };
    this.engine.upsertTimelineSlot(child.parent, child.slot);
  }

  changed(child: Child, method: string, params: any) {
    if (child.buffered) { child.buffered.push({ method, params }); return; }
    if (!child.attached) return;
    if (method === "thread/status/changed" && inactive(params.status)) {
      if ((params.status?.type ?? params.status) === "notLoaded") this.invalidate(child.threadId);
      else this.settle(child, "completed");
      return;
    }
    if (!/^(turn|item)\//.test(method)) return;
    const { parent, slot } = child;
    const id = params.turnId ?? params.turn?.id ?? child.active;
    if (!validTurnId(id) || (child.active && child.active !== id)) return;
    const slotId = slot.id;
    let turn = this.engine.getTurn(parent, id, slotId);
    if (!turn) {
      turn = this.engine.upsertTurn(parent, { id, seq: this.engine.allocateTurnSeq(parent, slotId),
        status: "running", started_at: new Date().toISOString(), items: [] }, { slotId });
    }
    if (turn.status !== "running") return;
    if (child.active !== id) {
      child.active = id;
      this.status(child, turn);
    }
    const apply = (raw: any, done: boolean) => {
      if (!raw?.id) return;
      const client = raw.type === "userMessage" && raw.clientId;
      const prior = client && this.engine.getTurn(parent, id, slotId)?.items.find(i => i.type === "user" && i.client_msg_id === client);
      if (prior && prior.id !== raw.id) {
        this.engine.upsertItem(parent, id, { ...prior, stable_id: raw.id }, { slotId });
        child.pending?.delete(client);
        return;
      }
      const previous = this.engine.getItem(parent, id, raw.id, slotId);
      const item = this.map(raw, previous?.seq ?? 0, done);
      if (!item) return;
      item.seq = previous?.seq ?? this.engine.allocateItemSeq(parent, id, slotId);
      if (item.type === "tool" && !done) item.status = "in_progress";
      this.engine.upsertItem(parent, id, item, { slotId });
    };
    if (method === "turn/started" || method === "turn/completed") {
      for (const item of params.turn?.items ?? []) apply(item, method === "turn/completed");
      if (method === "turn/completed") {
        const status = params.turn.status;
        const final = this.engine.upsertTurn(parent, {
          ...this.engine.getTurn(parent, id, slotId)!, ended_at: new Date().toISOString(),
          status: status === "failed" ? "error" : status === "interrupted" ? "interrupted" : "completed",
          ...(status === "failed" ? { error: { code: "codex_error", message: params.turn.error?.message || "Child task failed", retryable: false } } : {}),
        }, { slotId });
        child.active = undefined;
        this.status(child, final);
      }
      return;
    }
    if (method === "item/started" || method === "item/completed") return apply(params.item, method === "item/completed");
    const itemId = params.itemId;
    if (!itemId) return;
    const existing = this.engine.getItem(parent, id, itemId, slotId);
    const seq = existing?.seq ?? this.engine.allocateItemSeq(parent, id, slotId);
    const base = { id: itemId, seq };
    if (method === "item/agentMessage/delta" || method === "item/plan/delta") {
      const part = existing?.type === "message" && existing.parts[0];
      const text = (part && part.type === "text" ? part.text : "") + params.delta;
      this.engine.upsertItem(parent, id, { ...base, type: "message", parts: [{ type: "text", text }] }, { slotId });
    } else if (method === "item/reasoning/textDelta" || method === "item/reasoning/summaryTextDelta") {
      const text = (existing?.type === "thinking" ? existing.text : "") + params.delta;
      this.engine.upsertItem(parent, id, { ...base, type: "thinking", text }, { slotId });
    } else if (method === "item/fileChange/patchUpdated") {
      apply({ type: "fileChange", id: itemId, changes: params.changes }, false);
    } else if (existing?.type === "tool" && (method.endsWith("/outputDelta") || method === "item/mcpToolCall/progress")) {
      this.engine.upsertItem(parent, id, { ...existing,
        output: (typeof existing.output === "string" ? existing.output : "") + (params.delta ?? params.message) }, { slotId });
    }
  }

  private settle(child: Child, status: "completed" | "interrupted") {
    if (!child.active) return;
    const slotId = child.slot.id;
    this.cancelPending(child.parent, child.threadId);
    const turn = this.engine.getTurn(child.parent, child.active, slotId);
    child.active = undefined;
    const last = turn?.status === "running" ? this.engine.upsertTurn(child.parent, {
      ...turn, status, ended_at: new Date().toISOString(),
    }, { slotId }) : turn;
    this.status(child, last);
  }

  private status(child: Child, last?: Turn, reset = false) {
    const writable = !child.readOnly;
    const slot = child.slot;
    slot.status = child.active ? "running" : last?.status === "error" ? "failed" : last?.status === "interrupted" ? "cancelled" : "completed";
    slot.capabilities = { send: cap(true, writable && !child.active), steer: cap(true, writable && !!child.active),
      interrupt: cap(true, writable && !!child.active) };
    slot.updated_at = new Date().toISOString();
    this.engine.upsertTimelineSlot(child.parent, slot, reset ? { epoch: crypto.randomUUID() } : undefined);
  }

  async read(child: Child, attach = false) {
    if (child.reading) return child.reading;
    if (child.attached) return;
    child.buffered = [];
    return child.reading = this.refresh(child, attach).finally(() => {
      const events = child.buffered ?? [];
      child.reading = undefined;
      child.buffered = undefined;
      for (const { method, params } of events) this.changed(child, method, params);
    });
  }

  private async refresh(child: Child, attach: boolean) {
    const { threadId, parent, slot } = child;
    // Reading an idle history must not take the server's writer lock, and must stay bounded on paginated threads.
    const head = await readThreadMetadataAndRecentTurns(this.rpc, threadId, {
      maxTurns: MAX_TURNS_PAGE_SIZE,
      turnsListUnsupported: this.paginationSupport?.isUnsupported(),
      onTurnsListUnsupported: () => this.paginationSupport?.markUnsupported(),
    });
    let thread: any = head.thread;
    let raw: any[] | undefined = head.turns;
    this.recordParent(thread);
    if (this.find(threadId) !== child) throw new AapError("not_found", "Child ownership changed");
    const status = raw?.at(-1)?.status;
    if (!child.attached && this.owns(parent, threadId) && (attach || status === "inProgress" || status === "running")) {
      try {
        const useInitialPage = !this.paginationSupport?.isUnsupported();
        let resumed: any;
        try {
          resumed = await this.rpc.request("thread/resume", {
            threadId,
            ...(useInitialPage
              ? {
                  excludeTurns: true,
                  initialTurnsPage: {
                    limit: MAX_TURNS_PAGE_SIZE,
                    sortDirection: "desc",
                    itemsView: "full",
                  },
                }
              : {}),
          });
        } catch (err) {
          const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
          if (
            !useInitialPage ||
            (!msg.includes("initialturnspage") && !msg.includes("unknown field") && !msg.includes("-32602") && !msg.includes("invalid params"))
          ) {
            throw err;
          }
          resumed = await this.rpc.request("thread/resume", { threadId });
        }
        thread = resumed?.thread ?? thread;
        this.recordParent(thread);
        if (Array.isArray(resumed?.initialTurnsPage?.data)) {
          raw = [...resumed.initialTurnsPage.data].reverse();
        } else if (Array.isArray(resumed?.thread?.turns) && (resumed.thread.turns.length > 0 || !raw?.length)) {
          raw = resumed.thread.turns;
        }
        child.attached = true;
        child.readOnly = false;
      } catch { child.attached = false; child.readOnly = true; }
    }
    if (!Array.isArray(raw) || this.find(threadId) !== child) {
      child.attached = false;
      return;
    }
    const snap = this.engine.getSlotSnapshot(parent, slot.id, Number.MAX_SAFE_INTEGER);
    const previous = snap.kind === "timeline" ? snap.turns : [];
    const turns = this.project(raw, previous);
    const tail = turns.at(-1);
    if (tail?.status === "running" && inactive(thread?.status)) {
      tail.status = "interrupted";
      tail.ended_at = new Date().toISOString();
    }
    for (const prior of previous) {
      const turn = turns.find(t => t.id === prior.id);
      for (const user of prior.items) {
        if (user.type !== "user" || !user.client_msg_id) continue;
        const echo = turn?.items.find(it => it.type === "user" && it.client_msg_id === user.client_msg_id);
        if (echo) {
          if (echo.id !== user.id) { echo.stable_id = echo.id; echo.id = user.id; }
          child.pending?.delete(user.client_msg_id);
        } else if (child.pending?.has(user.client_msg_id)) {
          // thread/read can lag a successful turn/start or steer response.
          if (!turn) return;
          turn.items.splice(prior.items.indexOf(user), 0, user);
        }
      }
    }
    // The engine numbers live turns from one and items from zero.
    // Replay must use the same sequence space, including delayed echoes.
    turns.forEach((turn, i) => {
      turn.seq = i + 1;
      turn.items.forEach((item, j) => { item.seq = j; });
    });
    const last = turns.at(-1);
    child.active = last?.status === "running" ? last.id : undefined;
    const reset = previous.some((t, i) => turns[i]?.id !== t.id || t.items.some((it, j) => turns[i]?.items[j]?.id !== it.id));
    this.status(child, last, reset);
    for (const turn of turns) this.engine.upsertTurn(parent, turn, { slotId: slot.id });
  }

  async control(child: Child) {
    if (child.reading) await child.reading;
    await this.read(child, true);
    if (!child.attached || !this.owns(child.parent, child.threadId)) throw new AapError("busy", "The child thread is read-only");
    return child;
  }

  async send(child: Child, input: unknown[], client: string, steerOnly: boolean): Promise<SendResult> {
    const user = userMessage({ id: "u_" + crypto.randomUUID(), clientId: client, content: input }, 0);
    if (!user) throw new AapError("invalid_argument", "Nothing to send");
    const { threadId, slot, parent } = await this.control(child);
    let active = child.active;
    if (steerOnly && !active) throw new AapError("invalid_argument", "No child turn in progress");
    const params = { threadId, input, clientUserMessageId: client };
    if (active) {
      try { await this.rpc.request("turn/steer", { ...params, expectedTurnId: active }); }
      catch (err) {
        if (!rejectedSteer(err)) throw err;
        if (child.active === active) this.settle(child, "interrupted");
        if (steerOnly || child.active || !child.attached) {
          throw new AapError("invalid_argument", "Cannot steer: no active turn", { cause: err });
        }
        active = undefined;
      }
    }
    const id = active ?? (await this.rpc.request<any>("turn/start", params)).turn.id;
    const existing = this.engine.getTurn(parent, id, slot.id);
    const echo = existing?.items.find(it => it.type === "user" && it.client_msg_id === client);
    if (!existing) this.engine.upsertTurn(parent, {
      id, seq: this.engine.allocateTurnSeq(parent, slot.id), status: "running", started_at: new Date().toISOString(), items: [],
    }, { slotId: slot.id });
    if (!echo) {
      user.seq = this.engine.allocateItemSeq(parent, id, slot.id);
      this.engine.upsertItem(parent, id, user, { slotId: slot.id });
      (child.pending ??= new Set()).add(client);
    }
    if (!existing || existing.status === "running") {
      child.active = id;
      slot.status = "running";
      slot.capabilities = { send: cap(true, false), steer: cap(true), interrupt: cap(true) };
      this.engine.upsertTimelineSlot(parent, slot);
    }
    return { outcome: active ? "steered" : "started", turn_id: id, item_id: echo?.id ?? user.id };
  }
}
