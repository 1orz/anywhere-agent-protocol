import { AapError } from "@anywhere-labs/aap";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Backend, Payload } from "./connect.js";

export type RecordView = {
  project: string;
  track: string;
  idle: boolean;
  steps: Payload[];
  context?: Payload;
};

export async function readView(backend: Backend, id: string, signal?: AbortSignal): Promise<RecordView> {
  const meta = await backend.call("GetConversationMetadata", { conversationId: id }, signal);
  const snapshot = await backend.call("GetCascadeTrajectory", { cascadeId: id }, signal);
  const track = meta.trajectoryId;
  const trajectory = snapshot.trajectory;
  if (!track || (trajectory?.trajectoryId && trajectory.trajectoryId !== track) ||
      (trajectory?.cascadeId && trajectory.cascadeId !== id) || !trajectory) {
    throw new AapError("busy", "Cannot verify the Antigravity trajectory");
  }
  const steps: Payload[] = trajectory.steps ?? [];
  return {
    project: meta.metadata?.projectId, track, steps,
    context: trajectory.generatorMetadata?.at(-1)?.chatModel?.chatStartMetadata?.contextWindowMetadata,
    idle: snapshot.status === "CASCADE_RUN_STATUS_IDLE" &&
      steps.every(step => /_(DONE|ERROR|CANCELED|SKIPPED)$/.test(step.status)),
  };
}

function fingerprint(view: RecordView) {
  const { project, track, idle } = view;
  const steps: Array<{ type: string; digest?: string }> = [];
  let onlyText = true;
  for (const step of view.steps) {
    // Ignore volatile server timestamps and signatures, never terminal state or tool results.
    const { type, status, userInput, plannerResponse, metadata, customExtensions, ...tool } = step;
    onlyText &&= /_(USER_INPUT|PLANNER_RESPONSE|SYSTEM_MESSAGE)$/.test(type);
    if (onlyText && type === "CORTEX_STEP_TYPE_SYSTEM_MESSAGE" && status === "CORTEX_STEP_STATUS_DONE" &&
        tool.systemMessage?.message?.includes("All your background tasks have been stopped due to server restart.")) continue;
    const terminal = /_(DONE|ERROR|CANCELED|SKIPPED)$/.test(status);
    const digest = terminal ? createHash("sha256").update(JSON.stringify([
      type, status, userInput?.items, userInput?.userResponse, userInput?.images, userInput?.media,
      plannerResponse?.response, plannerResponse?.modifiedResponse, plannerResponse?.toolCalls, tool,
    ])).digest("hex") : undefined;
    steps.push({ type, digest });
  }
  return { project, track, idle, steps };
}

type Saved = ReturnType<typeof fingerprint>;
function extendsHistory(saved: Saved, next: Saved) {
  return !!saved.project && saved.project === next.project && saved.track === next.track &&
    saved.steps.every((step, i) => step.type === next.steps[i]?.type &&
      (!step.digest || step.digest === next.steps[i]?.digest));
}

interface Owner {
  backend: Backend;
  saved: Saved;
  busy: number;
}
export interface Sources {
  managed(): Promise<Backend>;
  desktop(): Promise<Backend | undefined>;
  running(): Promise<boolean>;
  idleMs?: number;
}

/** Serialize changes of owner, without serializing running turns across conversations. */
export class Handoff {
  private managed?: Backend;
  private readonly sessions = new Map<string, Owner>();
  private barrier: Promise<unknown> = Promise.resolve();
  private timer?: NodeJS.Timeout;
  private closed = false;
  constructor(private readonly sources: Sources) {}

  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    const next = this.barrier.then(run, run);
    this.barrier = next;
    return next;
  }

  private schedule() {
    clearTimeout(this.timer);
    if (!this.managed || this.closed || this.sources.idleMs === 0) return;
    this.timer = setTimeout(() => {
      void this.exclusive(() => this.retire()).catch(() => false).finally(() => this.schedule());
    }, this.sources.idleMs ?? 60_000);
    this.timer.unref();
  }

  private async retire() {
    const server = this.managed;
    if (!server) return true;
    if (server.exited) { this.managed = undefined; return true; }
    const ours = [...this.sessions].filter(([, state]) => state.backend === server);
    if (ours.some(([, state]) => state.busy || !state.saved?.idle)) return false;
    for (const [id, state] of ours) {
      const wait = await server.call("WaitForConversationFullyIdle", {
        conversationId: id, inactivityTimeoutSeconds: 5, stabilizationDurationSeconds: 1,
      });
      if (wait.timedOut) return false;
      const view = await readView(server, id);
      if (!view.idle || !isDeepStrictEqual(state.saved, fingerprint(view))) return false;
    }
    await server.close();
    this.managed = undefined;
    return true;
  }

  canObserveDesktop(id: string) {
    const owner = this.sessions.get(id);
    return !owner || owner.backend !== this.managed || !!this.managed?.exited;
  }

  async canCreate() {
    return Boolean(await this.sources.desktop()) || !(await this.sources.running());
  }

  async current() {
    return await this.sources.desktop() ?? this.managed;
  }

  private async select(id?: string) {
    if (this.closed) throw new Error("Antigravity adapter closed");
    const owner = id ? this.sessions.get(id) : undefined;
    if (this.managed?.exited) this.managed = undefined;
    if (owner?.backend.exited && !owner.saved?.idle) {
      throw new AapError("busy", "Delivery is unknown after a server exit. Check the original history.");
    }
    if (owner?.busy) return owner.backend;
    const desktop = await this.sources.desktop();
    if (owner && owner.backend.kind === "desktop" && !desktop && !owner.saved?.idle) {
      throw new AapError("busy", "Cannot confirm the desktop turn has finished");
    }
    if (owner?.backend === this.managed && this.managed) {
      if (!desktop || !(await this.retire())) return this.managed!;
    }
    if (desktop) return desktop;
    if (await this.sources.running()) throw new AapError("busy", "Antigravity is running. Reconnect its Sidecar before writing.");
    return this.managed ??= await this.sources.managed();
  }

  inspect<T>(read: (backend: Backend) => Promise<T>) {
    return this.exclusive(async () => {
      try { return await read(await this.select()); }
      finally { this.schedule(); }
    });
  }

  create(start: (backend: Backend) => Promise<string>) {
    return this.exclusive(async () => {
      const backend = await this.select();
      this.schedule();
      const id = await start(backend);
      const saved = fingerprint(await readView(backend, id));
      this.sessions.set(id, { backend, busy: 0, saved });
      this.schedule();
      return id;
    });
  }

  /** A lease pins active output, approvals and cancellation to the original process. */
  acquire(id: string, signal?: AbortSignal) {
    return this.exclusive(async () => {
      const previous = this.sessions.get(id);
      const backend = await this.select(id);
      this.schedule();
      const view = await readView(backend, id, signal);
      const saved = fingerprint(view);
      if (previous && previous.backend.id !== backend.id) {
        // A new Sidecar can observe the same live desktop. A different writer
        // may take over only after the previous backend confirmed idle.
        const reconnect = previous.backend.kind === "desktop" && backend.kind === "desktop";
        if ((!reconnect && !previous.saved.idle) || !extendsHistory(previous.saved, saved)) {
          throw new AapError("busy", "Antigravity histories disagree. Check the original conversation before sending.");
        }
      }
      const state = previous?.backend.id === backend.id ? previous : { backend, busy: 0, saved };
      if (!state.busy) state.saved = saved;
      this.sessions.set(id, state);
      state.busy++;
      let held = true;
      const observe = (last: RecordView) => {
        if (held) state.saved = fingerprint(last);
      };
      return {
        backend, view, observe,
        release: (last?: RecordView) => {
          if (!held) return;
          if (last && state.busy === 1) observe(last);
          held = false;
          state.busy--;
          this.schedule();
        },
      };
    });
  }

  forget(id: string) { this.sessions.delete(id); }
  owner(id: string) { return this.sessions.get(id)?.backend; }
  async close() {
    this.closed = true;
    clearTimeout(this.timer);
    await this.exclusive(async () => { await this.managed?.close(); this.managed = undefined; });
  }
}
