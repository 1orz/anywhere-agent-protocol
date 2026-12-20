import { StepWindow } from "./window.js";
import { AapError } from "@anywhere-labs/aap";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Backend, Payload } from "./connect.js";

const PROD_UI_VERBOSITY = "CLIENT_TRAJECTORY_VERBOSITY_PROD_UI";
const HUGE_TRAJECTORY_THRESHOLD = 4000;
const TAIL_STEP_WINDOW = 1500;
const MAX_TAIL_STEP_WINDOW = 3500;
const MIN_TAIL_USER_TURNS = 6;
const TERMINAL_STEP_RE = /_(DONE|ERROR|CANCELED|SKIPPED|CLEARED)$/;

export type RecordView = {
  project: string;
  track: string;
  idle: boolean;
  steps: Payload[];
  /** First populated index in `steps` when older steps were omitted for a huge trajectory. */
  startIndex?: number;
  context?: Payload;
};

function isTerminalStep(step: Payload | undefined): boolean {
  return !step || TERMINAL_STEP_RE.test(step.status);
}

function buildWindowedSteps(totalSteps: number, offset: number, slice: Payload[]): { steps: Payload[]; startIndex: number } {
  let trim = 0;
  if (offset > 0) {
    const firstUser = slice.findIndex(step => Boolean(step?.userInput));
    if (firstUser > 0) trim = firstUser;
  }
  const startIndex = offset + trim;
  const steps = new Array<Payload>(Math.max(totalSteps, offset + slice.length));
  for (let i = trim; i < slice.length; i++) {
    steps[offset + i] = slice[i]!;
  }
  return { steps, startIndex };
}

async function readTailFromStream(
  backend: Backend,
  id: string,
  track: string,
  totalSteps: number,
  offset: number,
  signal?: AbortSignal,
): Promise<{ steps: Payload[]; startIndex: number; idle: boolean; context?: Payload } | undefined> {
  const ctrl = new AbortController();
  const timeout = AbortSignal.timeout(8000);
  const combined = signal ? AbortSignal.any([signal, ctrl.signal, timeout]) : AbortSignal.any([ctrl.signal, timeout]);
  try {
    for await (const frame of backend.stream("StreamAgentStateUpdates", {
      conversationId: id,
      subscriberId: randomUUID(),
      trajectoryVerbosity: PROD_UI_VERBOSITY,
      initialStepsPageBounds: { startIndex: offset, endIndexExclusive: totalSteps + 100 },
      initialGeneratorMetadatasPageBounds: { startIndex: 0, endIndexExclusive: 1 },
      initialExecutorMetadatasPageBounds: { startIndex: 0, endIndexExclusive: 1 },
    }, combined)) {
      const update = frame.update;
      if (!update) continue;
      if (update.conversationId && update.conversationId !== id) continue;
      if (update.trajectoryId && update.trajectoryId !== track) return undefined;
      const su = update.mainTrajectoryUpdate?.stepsUpdate;
      const total = Number(su?.totalLength ?? totalSteps);
      const indices: number[] = Array.isArray(su?.indices) ? su.indices : [];
      const values: Payload[] = Array.isArray(su?.steps) ? su.steps : [];
      if (!values.length) return undefined;
      const ordered = indices.length === values.length
        ? indices.map((idx, i) => [idx, values[i]!] as const).sort((a, b) => a[0] - b[0])
        : values.map((step, i) => [offset + i, step] as const);
      let firstPos = 0;
      if (ordered[0]![0] > 0) {
        const firstUser = ordered.findIndex(([, step]) => Boolean(step?.userInput));
        if (firstUser > 0) firstPos = firstUser;
      }
      const startIndex = ordered[firstPos]![0];
      const steps = new Array<Payload>(Math.max(total, ordered.at(-1)![0] + 1));
      for (let i = firstPos; i < ordered.length; i++) {
        const [idx, step] = ordered[i]!;
        steps[idx] = step;
      }
      const idle = (update.fullyIdle || update.status === "CASCADE_RUN_STATUS_IDLE") &&
        ordered.every(([, step]) => isTerminalStep(step));
      return {
        steps,
        startIndex,
        idle,
        context: update.contextWindowUsage,
      };
    }
  } catch {
    signal?.throwIfAborted();
  } finally {
    ctrl.abort();
  }
  return undefined;
}

async function readTailSteps(
  backend: Backend,
  id: string,
  track: string,
  totalSteps: number,
  signal?: AbortSignal,
): Promise<{ steps: Payload[]; startIndex: number; idle?: boolean; context?: Payload } | undefined> {
  const initialOffset = Math.max(0, totalSteps - TAIL_STEP_WINDOW);
  if (backend.supportsStepPages !== false) {
    try {
      let offset = initialOffset;
      let res = await backend.call("GetCascadeTrajectorySteps", {
        cascadeId: id,
        stepOffset: offset,
        trajectoryVerbosity: PROD_UI_VERBOSITY,
      }, signal);
      let slice: Payload[] = Array.isArray(res?.steps) ? res.steps : [];
      if (slice.length > 0 && offset > 0) {
        const userCount = slice.filter(step => Boolean(step?.userInput)).length;
        if (userCount < MIN_TAIL_USER_TURNS) {
          const widerOffset = Math.max(0, totalSteps - MAX_TAIL_STEP_WINDOW);
          if (widerOffset < offset) {
            const wider = await backend.call("GetCascadeTrajectorySteps", {
              cascadeId: id,
              stepOffset: widerOffset,
              trajectoryVerbosity: PROD_UI_VERBOSITY,
            }, signal).catch(() => undefined);
            if (Array.isArray(wider?.steps) && wider.steps.length > slice.length) {
              offset = widerOffset;
              slice = wider.steps;
            }
          }
        }
      }
      if (slice.length > 0) {
        const { steps, startIndex } = buildWindowedSteps(totalSteps, offset, slice);
        const idle = slice.every(step => isTerminalStep(step));
        return { steps, startIndex, idle };
      }
    } catch {
      signal?.throwIfAborted();
    }
  }
  return readTailFromStream(backend, id, track, totalSteps, initialOffset, signal);
}

export async function readView(backend: Backend, id: string, signal?: AbortSignal,
  anchor?: number, keep?: (window: StepWindow) => void): Promise<RecordView> {
  const meta = await backend.call("GetConversationMetadata", { conversationId: id }, signal);
  const track = meta.trajectoryId;
  const project = meta.metadata?.projectId;
  const metaTotal = Number(meta.numSteps ?? 0);
  if (!track) {
    throw new AapError("busy", "Cannot verify the Antigravity trajectory");
  }

  // Native connections advertise support for moving a subscription. Older
  // plugins still accept bounded streams, using a separate stream per page.
  if (backend.supportsPageUpdate !== undefined && metaTotal > 0) {
    const reader = new StepWindow(backend, id, track);
    try {
      const view = await reader.open(project, signal, anchor !== undefined && anchor < metaTotal ? anchor : undefined);
      if (keep && view.idle) keep(reader);
      else reader.close();
      return view;
    } catch (err) {
      reader.close();
      signal?.throwIfAborted();
      if (err instanceof AapError) throw err;
      // A host without a state stream can still provide trajectory RPCs.
    }
  }

  // Huge trajectories (>4k steps) can blow past language_server's GetCascadeTrajectory
  // payload budget because generatorMetadata/executorMetadatas consume >100 MB, causing
  // `trajectory.steps` to be truncated to a handful of old steps or even 0 steps.
  if (Number.isSafeInteger(metaTotal) && metaTotal > HUGE_TRAJECTORY_THRESHOLD) {
    const tail = await readTailSteps(backend, id, track, metaTotal, signal);
    if (tail) {
      return {
        project,
        track,
        steps: tail.steps,
        ...(tail.startIndex > 0 ? { startIndex: tail.startIndex } : {}),
        ...(tail.context ? { context: tail.context } : {}),
        idle: tail.idle ?? true,
      };
    }
  }

  let snapshot: Payload;
  try {
    snapshot = await backend.call("GetCascadeTrajectory", {
      cascadeId: id,
      trajectoryVerbosity: PROD_UI_VERBOSITY,
    }, signal);
  } catch (err) {
    signal?.throwIfAborted();
    snapshot = await backend.call("GetCascadeTrajectory", { cascadeId: id }, signal).catch(() => {
      throw err;
    });
  }
  const trajectory = snapshot.trajectory;
  if ((trajectory?.trajectoryId && trajectory.trajectoryId !== track) ||
      (trajectory?.cascadeId && trajectory.cascadeId !== id) || !trajectory) {
    throw new AapError("busy", "Cannot verify the Antigravity trajectory");
  }
  const steps: Payload[] = trajectory.steps ?? [];
  const totalSteps = Math.max(metaTotal, Number(snapshot.numTotalSteps ?? 0));
  const context = trajectory.generatorMetadata?.at(-1)?.chatModel?.chatStartMetadata?.contextWindowMetadata;
  const statusIdle = snapshot.status === "CASCADE_RUN_STATUS_IDLE";

  if (Number.isSafeInteger(totalSteps) && totalSteps > steps.length) {
    const tail = await readTailSteps(backend, id, track, totalSteps, signal);
    if (tail) {
      return {
        project,
        track,
        steps: tail.steps,
        ...(tail.startIndex > 0 ? { startIndex: tail.startIndex } : {}),
        context: tail.context ?? context,
        idle: (tail.idle ?? true) && (statusIdle || tail.idle !== undefined),
      };
    }
    if (steps.length === 0) {
      throw new AapError("busy", "Antigravity trajectory was truncated before any steps could be read");
    }
  }

  return {
    project, track, steps,
    context,
    idle: statusIdle && steps.every(step => isTerminalStep(step)),
  };
}

function fingerprint(view: RecordView) {
  const { project, track, idle } = view;
  const start = view.startIndex ?? 0;
  const total = view.steps.length;
  const steps: Array<{ type: string; digest?: string }> = [];
  let onlyText = start === 0;
  for (let i = start; i < total; i++) {
    const step = view.steps[i];
    if (!step) continue;
    // Ignore volatile server timestamps and signatures, never terminal state or tool results.
    const { type, status, userInput, plannerResponse, metadata, customExtensions, ...tool } = step;
    onlyText &&= /_(USER_INPUT|PLANNER_RESPONSE|SYSTEM_MESSAGE)$/.test(type);
    if (onlyText && type === "CORTEX_STEP_TYPE_SYSTEM_MESSAGE" && status === "CORTEX_STEP_STATUS_DONE" &&
        tool.systemMessage?.message?.includes("All your background tasks have been stopped due to server restart.")) continue;
    const terminal = TERMINAL_STEP_RE.test(status);
    const digest = terminal ? createHash("sha256").update(JSON.stringify([
      type, status, userInput?.items, userInput?.userResponse, userInput?.images, userInput?.media,
      plannerResponse?.response, plannerResponse?.modifiedResponse, plannerResponse?.toolCalls, tool,
    ])).digest("hex") : undefined;
    steps.push({ type, digest });
  }
  return { project, track, idle, start, total, steps };
}

type Saved = ReturnType<typeof fingerprint>;
function extendsHistory(saved: Saved, next: Saved) {
  if (!saved.project || saved.project !== next.project || saved.track !== next.track || next.total < saved.total) {
    return false;
  }
  if (saved.start === next.start) {
    return saved.steps.every((step, i) => step.type === next.steps[i]?.type &&
      (!step.digest || step.digest === next.steps[i]?.digest));
  }
  if (next.start > saved.start) {
    const shift = next.start - saved.start;
    if (shift >= saved.steps.length) return true;
    return saved.steps.slice(shift).every((step, i) => step.type === next.steps[i]?.type &&
      (!step.digest || step.digest === next.steps[i]?.digest));
  }
  return false;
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
      const view = await readView(server, id, undefined, state.saved.start);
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
  acquire(id: string, signal?: AbortSignal, openHistory = false) {
    return this.exclusive(async () => {
      const previous = this.sessions.get(id);
      const backend = await this.select(id);
      this.schedule();
      // Keep the originally projected user boundary stable across appends,
      // resumption, and writer changes. A fresh load starts a new AAP epoch.
      const checkOwner = previous && previous.backend.id !== backend.id;
      const anchor = !openHistory || checkOwner ? previous?.saved.start : undefined;
      let reader: StepWindow | undefined;
      const view = await readView(backend, id, signal, anchor, openHistory ? stream => { reader = stream; } : undefined);
      const saved = fingerprint(view);
      if (previous && previous.backend.id !== backend.id) {
        // A new Sidecar can observe the same live desktop. A different writer
        // may take over only after the previous backend confirmed idle.
        const reconnect = previous.backend.kind === "desktop" && backend.kind === "desktop";
        if ((!reconnect && !previous.saved.idle) || !extendsHistory(previous.saved, saved)) {
          reader?.close();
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
        backend, view, observe, reader,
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
