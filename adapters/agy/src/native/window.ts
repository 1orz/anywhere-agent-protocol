import { randomUUID } from "node:crypto";
import { AapError } from "@anywhere-labs/aap";
import type { Backend, Payload } from "./connect.js";
import { hasPrompt } from "./history.js";
import type { RecordView } from "./handoff.js";

export const initialSize = 50;
const timeout = 8000;
const empty = { startIndex: 0, endIndexExclusive: 0 };
export const changed = () => new AapError("busy", "Antigravity history changed. Reload the conversation.");

function check(patch: Payload, start: number, end: number): Payload[] {
  const { steps = [], indices = [], totalLength = 0 } = patch;
  if (!Number.isSafeInteger(totalLength) || totalLength < end || end < start ||
      !Array.isArray(steps) || !Array.isArray(indices) || steps.length !== end - start ||
      indices.length !== steps.length || indices.some((idx, i) => idx !== start + i || !steps[i])) throw changed();
  return steps;
}

/** One movable, bounded range for deep scrolling. Keep it separate from
 * the live tail so a long scroll cannot evict pending approvals or retain
 * the whole conversation in memory. Handoff serializes page requests. */
class OlderPages {
  private stream?: AsyncIterator<Payload>;
  private stop?: AbortController;
  private subscriberId = "";
  private lower = 0;
  private last: Payload[] = [];
  private timer?: NodeJS.Timeout;

  constructor(private server: Backend, private id: string, private track: string) {}

  close() {
    clearTimeout(this.timer);
    this.stop?.abort();
    void this.stream?.return?.().catch(() => {});
    this.stream = undefined;
    this.last = [];
  }

  async read(start: number, end: number, signal?: AbortSignal, full = false): Promise<Payload[]> {
    signal?.throwIfAborted();
    // AAP cuts at user messages. The previous page can contain the end of
    // an older turn. Keep only this overlap, and move the server range to
    // the as yet unseen steps so every response is independently checkable.
    let suffix: Payload[] = [];
    if (this.stream && end > this.lower) {
      if (end > this.lower + this.last.length) this.close();
      else if (start >= this.lower) return this.last.slice(start - this.lower, end - this.lower);
      else {
        suffix = this.last.slice(0, end - this.lower);
        end = this.lower;
      }
    }
    if (!this.stream) this.stop = new AbortController();
    const stop = this.stop!;
    const abort = () => stop.abort(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    clearTimeout(this.timer);
    this.timer = setTimeout(() => stop.abort(), timeout).unref();
    const bounds = { startIndex: start, endIndexExclusive: end };
    try {
      if (this.stream) {
        await this.server.call("RequestAgentStatePageUpdate", {
          conversationId: this.id, subscriberId: this.subscriberId, stepPageBounds: bounds,
        }, stop.signal);
      } else {
        this.subscriberId = randomUUID();
        this.stream = this.server.stream("StreamAgentStateUpdates", {
          conversationId: this.id, subscriberId: this.subscriberId,
          trajectoryVerbosity: full ? "CLIENT_TRAJECTORY_VERBOSITY_FULL" : "CLIENT_TRAJECTORY_VERBOSITY_PROD_UI",
          initialStepsPageBounds: bounds,
          initialGeneratorMetadatasPageBounds: empty, initialExecutorMetadatasPageBounds: empty,
        }, stop.signal)[Symbol.asyncIterator]();
      }
      while (!stop.signal.aborted) {
        const frame = await this.stream.next();
        if (frame.done) break;
        const update = frame.value.update;
        if (!update) continue;
        if (update.conversationId !== this.id || update.trajectoryId !== this.track) throw changed();
        const patch = update.mainTrajectoryUpdate?.stepsUpdate;
        if (!patch) continue;
        const items = check(patch, start, end);
        this.lower = start;
        this.last = items;
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.close(), 30_000).unref();
        return suffix.length ? items.concat(suffix) : items;
      }
      throw changed();
    } catch (e) {
      this.close();
      signal?.throwIfAborted();
      throw e;
    } finally { signal?.removeEventListener("abort", abort); }
  }
}

export async function slice(server: Backend, id: string, track: string, start: number, end: number,
  signal?: AbortSignal, full = false) {
  const page = new OlderPages(server, id, track);
  try { return await page.read(start, end, signal, full); }
  finally { page.close(); }
}

/** One subscription for the first snapshot, adjacent older pages and idle
 * observation. Page responses are kept separate from live AAP state. */
export class StepWindow {
  private readonly subscriberId = randomUUID();
  private readonly stop = new AbortController();
  private timer?: NodeJS.Timeout;
  private lower = 0;
  private total = 0;
  private readonly prior = new Map<number, Payload>();
  private starts: number[] = [];
  private pending?: { start: number; resolve(): void; reject(error: unknown): void };
  private archive?: OlderPages;
  private observing = false;
  private notify?: (update: Payload, first: boolean) => void;
  private initial?: Payload;
  constructor(readonly server: Backend, private id: string, private track: string) {}

  get closed() { return this.stop.signal.aborted; }
  close(error: unknown = changed()) {
    clearTimeout(this.timer);
    this.pending?.reject(error);
    this.pending = undefined;
    this.stop.abort();
    this.archive?.close();
    this.prior.clear();
    this.initial = undefined;
    this.notify = undefined;
  }

  private deadline(ms: number) {
    clearTimeout(this.timer);
    if (ms) this.timer = setTimeout(() => this.close(), ms).unref();
  }

  private async *updates(startIndex: number) {
    for await (const { update } of this.server.stream("StreamAgentStateUpdates", {
      conversationId: this.id, subscriberId: this.subscriberId,
      initialStepsPageBounds: { startIndex },
      initialGeneratorMetadatasPageBounds: { startIndex: -1 }, initialExecutorMetadatasPageBounds: empty,
      trajectoryVerbosity: "CLIENT_TRAJECTORY_VERBOSITY_PROD_UI",
    }, this.stop.signal)) {
      if (!update) continue;
      if (update.conversationId !== this.id || update.trajectoryId !== this.track) throw changed();
      yield update as Payload;
    }
  }

  async open(project: string, signal?: AbortSignal, anchor?: number): Promise<RecordView> {
    const abort = () => this.close(signal?.reason);
    signal?.throwIfAborted();
    signal?.addEventListener("abort", abort, { once: true });
    this.deadline(timeout);
    const stream = this.updates(anchor ?? -initialSize);
    try {
      const { value: first } = await stream.next();
      const patch = first?.mainTrajectoryUpdate?.stepsUpdate;
      if (!patch) throw changed();
      this.total = patch.totalLength ?? 0;
      if (!Number.isSafeInteger(this.total) || this.total <= 0 || this.total > 0xffffffff) throw changed();
      const offset = anchor ?? Math.max(0, this.total - initialSize);
      const head = check(patch, offset, this.total);
      this.lower = offset;
      const turns: Payload[] = first.turnsUpdate?.turns ?? [];
      this.starts = turns.map(t => t.startStepIndex ?? 0)
        .filter(i => Number.isSafeInteger(i) && i >= 0 && i < this.total);
      const steps = new Array<Payload>(this.total);
      head.forEach((step, i) => { steps[offset + i] = step; });
      this.initial = { pendingAgentMessagesUpdate: first.pendingAgentMessagesUpdate, contextWindowUsage: first.contextWindowUsage };
      void this.listen(stream);
      let start = offset;
      // An AAP turn cannot begin halfway through its tools. Turn offsets are
      // hints only. Verify actual userInput steps, including on old servers.
      let found = head.some(hasPrompt);
      while (start && !found) {
        const next = this.previous(start, 1);
        const earlier = await this.read(next, start, signal);
        earlier.forEach((step, i) => { steps[next + i] = step; });
        found = earlier.some(hasPrompt);
        start = next;
      }
      if (start) {
        while (start < steps.length && !hasPrompt(steps[start])) {
          this.prior.set(start, steps[start]!);
          delete steps[start++];
        }
      }
      for (const i of this.prior.keys()) if (i >= start) this.prior.delete(i);
      const idle = !!(first.fullyIdle || first.status === "CASCADE_RUN_STATUS_IDLE") &&
        steps.every(step => /_(DONE|ERROR|CANCELED|SKIPPED|CLEARED)$/.test(step.status));
      this.deadline(this.closed ? 0 : 30_000);
      return { project, track: this.track, steps, startIndex: start, idle, context: first.contextWindowUsage };
    } catch (err) {
      this.close();
      signal?.throwIfAborted();
      throw err;
    } finally { signal?.removeEventListener("abort", abort); }
  }

  private async listen(stream: AsyncGenerator<Payload>) {
    try {
      for await (const update of stream) {
        const patch = update.mainTrajectoryUpdate?.stepsUpdate;
        this.notify?.(update, false);
        // A live change wakes the normal owner/approval path. Never project
        // older steps as new messages or answer a historical interaction.
        if (!this.pending && update.status && update.status !== "CASCADE_RUN_STATUS_IDLE") break;
        if (!patch?.indices?.length) {
          if (patch && patch.totalLength !== this.total) break;
          continue;
        }
        const pending = this.pending;
        if (!pending || patch.totalLength !== this.total || (patch.pageBounds?.startIndex ?? 0) !== pending.start) break;
        const items = check(patch, pending.start, this.lower);
        items.forEach((step, i) => this.prior.set(pending.start + i, step));
        this.lower = pending.start;
        this.pending = undefined;
        pending.resolve();
      }
    } catch (err) { this.close(err); }
    finally { this.close(); }
  }

  async observe(signal: AbortSignal, notify: (update: Payload, first: boolean) => void) {
    if (this.closed || signal.aborted) return;
    this.observing = true;
    this.deadline(0);
    this.notify = notify;
    if (this.initial) notify(this.initial, true);
    const until = AbortSignal.any([signal, this.stop.signal]);
    if (!until.aborted) await new Promise<void>(resolve => until.addEventListener("abort", () => resolve(), { once: true }));
    this.close();
  }

  previous(before: number, count: number) {
    let last = this.starts.length - 1;
    while (last >= 0 && this.starts[last]! >= before) last--;
    const target = last < 0 ? undefined : this.starts[Math.max(0, last - count + 1)];
    return Math.max(0, before - 512, target ?? before - initialSize);
  }

  async read(start: number, end: number, signal?: AbortSignal): Promise<Payload[]> {
    signal?.throwIfAborted();
    // Limit retained history while the observer stays at the live edge.
    if (this.closed || this.server.supportsPageUpdate === false) {
      return slice(this.server, this.id, this.track, start, end, signal);
    }
    if (this.total - start > 1024 || end < this.lower) {
      const archive = this.archive ??= new OlderPages(this.server, this.id, this.track);
      try { return await archive.read(start, end, signal); }
      catch (err) {
        signal?.throwIfAborted();
        if (err instanceof AapError) throw err;
        return slice(this.server, this.id, this.track, start, end, signal);
      }
    }
    if (start < this.lower) {
      if (this.pending) throw changed();
      const result = new Promise<void>((resolve, reject) => { this.pending = { start, resolve, reject }; });
      const abort = () => this.close(signal?.reason);
      signal?.addEventListener("abort", abort, { once: true });
      this.deadline(timeout);
      try {
        await Promise.all([result, this.server.call("RequestAgentStatePageUpdate", {
          conversationId: this.id, subscriberId: this.subscriberId, stepPageBounds: { startIndex: start },
        }, this.stop.signal)]);
      } catch (err) {
        this.close();
        signal?.throwIfAborted();
        if (err instanceof AapError) throw err;
        return slice(this.server, this.id, this.track, start, end, signal);
      } finally {
        signal?.removeEventListener("abort", abort);
        this.deadline(this.closed || this.observing ? 0 : 30_000);
      }
    }
    const block: Payload[] = [];
    for (let i = start; i < end; i++) {
      const step = this.prior.get(i);
      if (!step) throw changed();
      block.push(step);
    }
    return block;
  }
}
