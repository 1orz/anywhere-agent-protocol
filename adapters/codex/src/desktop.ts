import { createHmac } from "node:crypto";
import WebSocket from "ws";
import { AapError } from "@anywhere-labs/aap";
import { DEFAULT_HYDRATE_TURNS } from "./pagination.js";
import { CodexRpc, type CodexRpcLike, type CodexRpcRequestOptions, type NotificationHandler, type ServerRequestHandler } from "./rpc.js";

export interface CodexBridgeEndpoint {
  port: number;
  key: string;
}

export interface CodexDesktopOptions {
  /** Resolve on each connection so a restarted bridge can rotate its endpoint. */
  endpoint: () => Promise<CodexBridgeEndpoint | undefined> | CodexBridgeEndpoint | undefined;
  /** Self-managed server only. Zero disables idle release. */
  idleMs?: number;
}

export async function connectBridge({ port, key }: CodexBridgeEndpoint): Promise<CodexRpc> {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !key || key.length < 32) {
    throw new Error("Invalid Codex bridge endpoint");
  }
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/aa/app-server`, {
      handshakeTimeout: 2500, maxPayload: 64 << 20, perMessageDeflate: false,
    });
    function fail(err?: unknown) {
      clearTimeout(timer);
      socket.terminate();
      const detail = err instanceof Error && err.message ? `: ${err.message}` : "";
      reject(new Error(`Codex desktop unavailable or bridge authentication failed${detail}`));
    }
    const timer = setTimeout(() => fail(), 3000);
    socket.on("error", (err) => fail(err)).once("close", () => fail());
    socket.once("message", (data) => {
      try {
        const { nonce } = JSON.parse(data.toString());
        if (typeof nonce !== "string" || nonce.length < 32 || nonce.length > 256) return fail();
        const proof = (role: string) => createHmac("sha256", key).update(role + ":" + nonce).digest("hex");
        socket.once("message", (reply) => {
          try {
            if (JSON.parse(reply.toString()).proof !== proof("server")) return fail();
            clearTimeout(timer);
            socket.removeAllListeners("error");
            socket.removeAllListeners("close");
            resolve(new CodexRpc({}, socket));
          } catch (err) { fail(err); }
        });
        socket.send(proof("client"));
      } catch (err) { fail(err); }
    });
  });
}

type Source = "desktop" | "managed";
type Factory = () => Promise<CodexRpcLike | undefined> | CodexRpcLike | undefined;
interface Hooks {
  busy(id: string): boolean;
  lost?(id: string): void;
  locked(err: unknown): boolean;
}

function threadId(params: unknown): string | undefined {
  const p = params as { threadId?: string; turn?: { threadId?: string } } | undefined;
  return p?.threadId ?? p?.turn?.threadId;
}

/** A connection owns a thread only after start, fork or resume succeeds.
 * Only resume may retry across connections, and only on an explicit writer conflict. */
export class DesktopRouter implements CodexRpcLike {
  isClosed = false;
  private readonly listeners = new Set<NotificationHandler>();
  private readonly closes = new Set<(reason: string) => void>();
  private handler?: ServerRequestHandler;
  private readonly owners = new Map<string, CodexRpcLike>();
  private readonly connections = new Map<Source, CodexRpcLike>();
  private readonly opening = new Map<Source, Promise<CodexRpcLike | undefined>>();
  private readonly following = new Map<string, Promise<unknown>>();
  private init: unknown;
  private pending = 0;
  private idle?: NodeJS.Timeout;

  constructor(private factories: Record<Source, Factory>, private hooks: Hooks, private idleMs = 60_000) {}

  onLost(fn: (id: string) => void) {
    const previous = this.hooks.lost;
    this.hooks.lost = id => { previous?.(id); fn(id); };
  }
  onClose(fn: (reason: string) => void) { this.closes.add(fn); }
  onNotification(fn: NotificationHandler) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  setServerRequestHandler(fn: ServerRequestHandler) { this.handler = fn; }
  notify(method: string, params?: unknown) {
    if (method !== "initialized") for (const rpc of this.connections.values()) rpc.notify(method, params);
  }
  close() {
    if (this.isClosed) return;
    this.isClosed = true;
    clearTimeout(this.idle);
    for (const rpc of this.connections.values()) rpc.close();
    for (const cb of this.closes) cb("closed");
  }

  private releaseLater() {
    clearTimeout(this.idle);
    this.idle = undefined;
    if (this.isClosed || !this.idleMs || !this.connections.has("managed")) return;
    this.idle = setTimeout(() => {
      this.idle = undefined;
      const rpc = this.connections.get("managed");
      if (!rpc) return;
      if (this.pending || [...this.owners].some(([id, owner]) => owner === rpc && this.hooks.busy(id))) {
        this.releaseLater();
        return;
      }
      rpc.close();
    }, this.idleMs);
    this.idle.unref();
  }

  private async open(source: Source) {
    const rpc = await this.factories[source]();
    if (!rpc) return;
    if (this.isClosed) { rpc.close(); return; }
    rpc.onClose(() => {
      if (this.connections.get(source) === rpc) this.connections.delete(source);
      for (const [id, owner] of this.owners) {
        if (owner !== rpc) continue;
        this.owners.delete(id);
        if (!this.isClosed) this.hooks.lost?.(id);
      }
    });
    rpc.onNotification((method, params) => {
      if (this.connections.get(source) !== rpc) return;
      const id = threadId(params);
      if (id && this.owners.get(id) !== rpc) return;
      if (id && method === "thread/closed") this.owners.delete(id);
      for (const cb of this.listeners) cb(method, params);
      if (source === "managed" && id) this.releaseLater();
    });
    rpc.setServerRequestHandler(async (method, params, requestId) => {
      const id = threadId(params);
      if (!this.handler || (id && this.owners.get(id) !== rpc)) {
        throw new Error("Request belongs to another Codex connection");
      }
      return this.handler(method, params, requestId);
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([rpc.request("initialize", this.init), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Codex initialization timed out")), 15_000);
      })]);
      if (this.isClosed || rpc.isClosed) throw new Error("Codex connection closed");
      rpc.notify("initialized");
      this.connections.set(source, rpc);
      return rpc;
    } catch (err) { rpc.close(); throw err; }
    finally { clearTimeout(timer); }
  }

  private get(source: Source): Promise<CodexRpcLike | undefined> {
    const live = this.connections.get(source);
    if (live && !live.isClosed) return Promise.resolve(live);
    const pending = this.opening.get(source);
    if (pending) return pending;
    const task = this.open(source).catch((error) => {
      if (source === "managed") throw error;
      return undefined;
    }).finally(() => this.opening.delete(source));
    this.opening.set(source, task);
    return task;
  }

  /** Subscribe only to a thread the desktop already loaded. Browsing disk history must not take a lock. */
  async follow(id: string): Promise<any> {
    if (this.isClosed) return;
    const current = this.following.get(id);
    if (current) return current;
    if (this.owners.has(id)) return;
    const running = (async () => {
      const rpc = await this.get("desktop");
      if (!rpc) return;
      let cursor: string | undefined;
      do {
        const page: { data: string[]; nextCursor?: string } = await rpc.request("thread/loaded/list", { cursor });
        if (this.isClosed || this.owners.has(id)) return;
        if (page.data.includes(id)) {
          try {
            return await this.acquire(rpc, id, {
              threadId: id,
              excludeTurns: true,
              initialTurnsPage: {
                limit: DEFAULT_HYDRATE_TURNS,
                sortDirection: "desc",
                itemsView: "full",
              },
            });
          } catch (err) {
            const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
            if (
              !msg.includes("initialturnspage") &&
              !msg.includes("unknown field") &&
              !msg.includes("-32602") &&
              !msg.includes("invalid params")
            ) {
              throw err;
            }
            return this.acquire(rpc, id, { threadId: id });
          }
        }
        cursor = page.nextCursor;
      } while (cursor);
    })().finally(() => this.following.delete(id));
    this.following.set(id, running);
    return running;
  }

  private async acquire(rpc: CodexRpcLike, id: string, params: unknown, options?: CodexRpcRequestOptions) {
    const previous = this.owners.get(id);
    this.owners.set(id, rpc);
    try {
      const result = await rpc.request("thread/resume", params, options);
      if (rpc.isClosed || this.owners.get(id) !== rpc) throw new Error("Codex thread disconnected during resume");
      return result;
    } catch (err) {
      if (this.owners.get(id) === rpc) {
        if (previous && !previous.isClosed && !this.hooks.locked(err)) this.owners.set(id, previous);
        else this.owners.delete(id);
      }
      throw err;
    }
  }

  async request<T>(method: string, params?: unknown, options?: CodexRpcRequestOptions): Promise<T> {
    if (this.isClosed) throw new Error("Codex adapter closed");
    if (options?.signal?.aborted) {
      throw new AapError("cancelled", `Codex RPC "${method}" was cancelled`, { retryable: true });
    }
    if (method === "initialize") this.init = params;
    const id = threadId(params);
    this.pending++;
    try {
      if (id) await this.following.get(id)?.catch(() => undefined);
      if (options?.signal?.aborted) {
        throw new AapError("cancelled", `Codex RPC "${method}" was cancelled`, { retryable: true });
      }
      const owner = id && this.owners.get(id);
      const rpc = owner || await this.get("desktop") || await this.get("managed");
      if (!rpc || this.isClosed) throw new AapError("internal", "No Codex server available");
      if (method === "initialize") return {} as T;
      if (method === "thread/resume" && id) {
        try { return await this.acquire(rpc, id, params, options) as T; }
        catch (err) {
          if (!this.hooks.locked(err)) throw err;
          const other = await this.get(rpc === this.connections.get("desktop") ? "managed" : "desktop");
          if (!other || rpc === other) throw err;
          return await this.acquire(other, id, params, options) as T;
        }
      }
      if (id && method.startsWith("turn/") && !owner) {
        throw new AapError("busy", "Reconnect to the thread before sending a turn");
      }
      const result = await rpc.request<T>(method, params, options);
      if (method === "thread/start" || method === "thread/fork") {
        const created = (result as { thread?: { id?: string } }).thread?.id;
        if (created && !rpc.isClosed) this.owners.set(created, rpc);
      }
      return result;
    } finally {
      this.pending--;
      if (!this.idle || (method !== "thread/read" && method !== "thread/list" && method !== "thread/turns/list")) {
        this.releaseLater();
      }
    }
  }
}
