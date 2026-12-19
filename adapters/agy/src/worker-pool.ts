import { homedir } from "node:os";
import { join } from "node:path";
import { NativeRuntime } from "./native/runtime.js";
import type { NativeOptions } from "./native/server.js";
import { AapError } from "@anywhere-labs/aap";

import {
  AgyJsonRpcConnection,
  type AgyNotificationHandler,
  type AgyRequestHandler,
} from "./jsonrpc.js";
import { DEFAULT_PRIMARY_APP_DATA_DIR } from "./store.js";
import type { AgyInitializeResult } from "./types.js";

export function normalizeExtraAcpArgs(raw: readonly string[] = []) {
  const extra: string[] = [];
  let i = 0;
  while (raw[i] === "acp") i++;
  for (; i < raw.length; i++) {
    const arg = raw[i]!;
    if (/^--app[-_]data[-_]dir$/.test(arg)) {
      if (raw[i + 1] && !raw[i + 1]!.startsWith("-")) i++;
    } else if (!/^--app[-_]data[-_]dir=/.test(arg)) extra.push(arg);
  }
  return extra;
}

export const DEFAULT_AGY_CLIENT_INFO = { name: "Agents Anywhere", version: "0.1.0" } as const;

export interface AgyWorkerInstance {
  readonly key: string;
  readonly appDataDir: string;
  readonly agentPersona?: string;
  readonly rpc: AgyJsonRpcConnection | NativeRuntime;
  readonly init: AgyInitializeResult;
  readonly openSessions: Set<string>;
}

export interface AgyWorkerSpawnParams {
  appDataDir: string;
  agentPersona?: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
}

export type AgyWorkerSpawner = (params: AgyWorkerSpawnParams) => AgyJsonRpcConnection;

export interface AgyWorkerPoolOptions {
  transport?: "native" | "acp";
  agyCommand: string;
  native?: NativeOptions;
  /** Extra flags beyond `acp` (e.g. `--sandbox`, `--dangerously-skip-permissions`). */
  acpArgs?: readonly string[];
  primaryAppDataDir?: string;
  geminiDirFlag?: string;
  defaultCwd: string;
  env?: NodeJS.ProcessEnv;
  clientInfo?: { name: string; version: string };
  onStderr?: (line: string) => void;
  spawner?: AgyWorkerSpawner;
  /**
   * `Antigravity initialize` refreshes the account model catalog over the network and can stall for a
   * long time on a cold or degraded connection; bound it so callers get a clear retryable error.
   * Defaults to 180s.
   */
  initTimeoutMs?: number;
  onNotification: (worker: AgyWorkerInstance, method: string, params: unknown) => void;
  onRequest: (
    worker: AgyWorkerInstance,
    method: string,
    params: unknown,
    ctx: Parameters<AgyRequestHandler>[2],
  ) => Promise<unknown>;
  onPrimaryExit?: (reason: string) => void;
}

export function buildWorkerKey(appDataDir: string, agentPersona?: string): string {
  return agentPersona ? `${appDataDir}#agent:${agentPersona}` : appDataDir;
}

async function requestWithInitTimeout<T>(
  rpc: AgyWorkerInstance["rpc"],
  method: string,
  params: unknown,
  timeoutMs: number,
): Promise<T> {
  const ac = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort();
  }, timeoutMs);
  timer.unref();
  try {
    return await rpc.request<T>(method, params, ac.signal);
  } catch (err) {
    if (timedOut) {
      throw new AapError("internal", `Antigravity ${method} timed out after ${Math.round(timeoutMs / 1000)}s`, {
        retryable: true,
        cause: err,
      });
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export class AgyWorkerPool {
  readonly primaryAppDataDir: string;
  private readonly workers = new Map<string, AgyWorkerInstance>();
  private readonly pendingSpawns = new Map<string, Promise<AgyWorkerInstance>>();
  private readonly recycling = new WeakSet<AgyWorkerInstance>();
  private readonly extraEnv: Record<string, string> = {};
  private closed = false;

  constructor(private readonly options: AgyWorkerPoolOptions) {
    this.primaryAppDataDir = options.primaryAppDataDir ?? DEFAULT_PRIMARY_APP_DATA_DIR;

  }

  setEnvOverlay(key: string, value: string): void {
    this.extraEnv[key] = value;
  }

  getPrimary(): AgyWorkerInstance {
    const primary = this.workers.get(buildWorkerKey(this.primaryAppDataDir));
    if (!primary) {
      throw new AapError("internal", "Primary Antigravity worker is not started", { retryable: true });
    }
    return primary;
  }

  allWorkers(): AgyWorkerInstance[] {
    return [...this.workers.values()];
  }

  async ensureWorker(appDataDir = this.primaryAppDataDir, agentPersona?: string): Promise<AgyWorkerInstance> {
    if (this.closed) {
      throw new AapError("internal", "Antigravity worker pool is closed", { retryable: false });
    }
    const key = buildWorkerKey(appDataDir, agentPersona);
    const existing = this.workers.get(key);
    if (existing && !existing.rpc.isClosed) {
      return existing;
    }
    const inflight = this.pendingSpawns.get(key);
    if (inflight) return inflight;

    const promise = this.spawnAndInit(key, appDataDir, agentPersona).finally(() => {
      if (this.pendingSpawns.get(key) === promise) {
        this.pendingSpawns.delete(key);
      }
    });
    this.pendingSpawns.set(key, promise);
    return promise;
  }

  private async spawnAndInit(
    key: string,
    appDataDir: string,
    agentPersona?: string,
  ): Promise<AgyWorkerInstance> {
    const args: string[] = [];
    if (this.options.geminiDirFlag) {
      args.push("--gemini-dir", this.options.geminiDirFlag);
    }
    if (appDataDir && appDataDir !== DEFAULT_PRIMARY_APP_DATA_DIR) {
      args.push("--app-data-dir", appDataDir);
    } else if (this.options.primaryAppDataDir && this.options.primaryAppDataDir !== DEFAULT_PRIMARY_APP_DATA_DIR) {
      args.push("--app-data-dir", appDataDir);
    }
    if (agentPersona) {
      args.push("--agent", agentPersona);
    }

    const mergedEnv: NodeJS.ProcessEnv = {
      ...(this.options.env ?? {}),
      ...this.extraEnv,
    };

    const rpc = this.options.spawner
      ? this.options.spawner({
          appDataDir,
          ...(agentPersona ? { agentPersona } : {}),
          args,
          cwd: this.options.defaultCwd,
          env: mergedEnv,
        })
      : this.options.transport === "acp"
        ? AgyJsonRpcConnection.spawn(this.options.agyCommand, ["acp", ...args, ...normalizeExtraAcpArgs(this.options.acpArgs)],
          { cwd: this.options.defaultCwd, env: mergedEnv, onStderr: this.options.onStderr })
        : new NativeRuntime({
          appDataDir,
          agyCommand: this.options.agyCommand,
          geminiDir: this.options.geminiDirFlag ?? join(homedir(), ".gemini"),
          native: this.options.native ?? {},
          defaultCwd: this.options.defaultCwd,
          env: mergedEnv,
        });

    const isPrimary = key === buildWorkerKey(this.primaryAppDataDir);
    let instance: AgyWorkerInstance | null = null;
    const bufferedNotifs: Array<{ method: string; params: unknown }> = [];

    const notifHandler: AgyNotificationHandler = (method, params) => {
      if (instance) {
        this.options.onNotification(instance, method, params);
      } else {
        bufferedNotifs.push({ method, params });
      }
    };
    rpc.onNotification(notifHandler);
    rpc.onRequest((method, params, ctx) => {
      if (!instance) {
        return Promise.reject(new AapError("internal", `Worker ${key} not initialized yet`));
      }
      return this.options.onRequest(instance, method, params, ctx);
    });

    let init: AgyInitializeResult;
    try {
      init = await requestWithInitTimeout<AgyInitializeResult>(
        rpc,
        "initialize",
        {
          protocolVersion: 1,
          clientInfo: this.options.clientInfo ?? DEFAULT_AGY_CLIENT_INFO,
          clientCapabilities: {
            auth: {
              terminal: true,
              _meta: { gateway: true },
            },
            elicitation: {
              form: {},
              url: {},
            },
          },
        },
        this.options.initTimeoutMs ?? 180_000,
      );
    } catch (err) {
      await rpc.close().catch(() => undefined);
      throw err;
    }

    instance = {
      key,
      appDataDir,
      ...(agentPersona ? { agentPersona } : {}),
      rpc,
      init,
      openSessions: new Set(),
    };
    this.workers.set(key, instance);

    rpc.onClose((reason) => {
      if (this.workers.get(key) === instance) {
        this.workers.delete(key);
      }
      if (isPrimary && !this.closed && !this.recycling.has(instance!)) {
        this.options.onPrimaryExit?.(reason || "Antigravity process exited");
      }
    });

    for (const item of bufferedNotifs) {
      this.options.onNotification(instance, item.method, item.params);
    }

    return instance;
  }

  /**
   * Intentionally closes one worker so the next request spawns a fresh `Antigravity` process (e.g.
   * after updating `settings.json`). Never triggers `onPrimaryExit`.
   */
  async recycleWorker(appDataDir = this.primaryAppDataDir, agentPersona?: string): Promise<void> {
    const key = buildWorkerKey(appDataDir, agentPersona);
    const worker = this.workers.get(key);
    if (!worker) return;
    this.recycling.add(worker);
    this.workers.delete(key);
    for (const sid of [...worker.openSessions]) {
      worker.openSessions.delete(sid);
      if (!worker.rpc.isClosed) {
        await worker.rpc.request("session/close", { sessionId: sid }).catch(() => undefined);
      }
    }
    await worker.rpc.close().catch(() => undefined);
  }

  async closeSessionOnAllWorkers(sessionId: string): Promise<void> {
    await Promise.all(
      this.allWorkers().map(async (worker) => {
        if (!worker.openSessions.has(sessionId)) return;
        worker.openSessions.delete(sessionId);
        if (worker.rpc.isClosed) return;
        try {
          await worker.rpc.request("session/close", { sessionId });
        } catch {
          // Best-effort close if session already closed on server
        }
      }),
    );
  }

  async close(): Promise<void> {
    this.closed = true;
    const active = this.allWorkers();
    this.workers.clear();
    await Promise.all(
      active.map(async (w) => {
        for (const sid of [...w.openSessions]) {
          w.openSessions.delete(sid);
          if (!w.rpc.isClosed) {
            await w.rpc.request("session/close", { sessionId: sid }).catch(() => undefined);
          }
        }
        await w.rpc.close().catch(() => undefined);
      }),
    );
  }
}
