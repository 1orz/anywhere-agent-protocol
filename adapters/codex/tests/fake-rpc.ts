import { CodexRpcError } from "../src/rpc.js";
import type { CodexRpcLike, CodexRpcRequestOptions, NotificationHandler, RpcId, ServerRequestHandler } from "../src/rpc.js";

/** In-memory stand-in for the codex app-server connection: queued responses per method, plus hooks to push server traffic. */
export class FakeRpc implements CodexRpcLike {
  readonly calls: Array<{ method: string; params: unknown }> = [];
  isClosed = false;
  private nextId = 1;
  private readonly responses = new Map<string, Array<{ ok: true; value: unknown } | { ok: false; error: Error }>>();
  private readonly listeners = new Set<NotificationHandler>();
  private readonly closeCallbacks = new Set<(reason: string) => void>();
  private serverRequestHandler: ServerRequestHandler | null = null;

  /** Queue one response for the next `request(method)`. */
  willRespond(method: string, result: unknown): void {
    const queue = this.responses.get(method) ?? [];
    queue.push({ ok: true, value: result });
    this.responses.set(method, queue);
  }

  /** Queue one error rejection for the next `request(method)`. */
  willReject(method: string, error: string | Error): void {
    const queue = this.responses.get(method) ?? [];
    queue.push({ ok: false, error: typeof error === "string" ? new Error(error) : error });
    this.responses.set(method, queue);
  }

  async request<T = unknown>(method: string, params?: unknown, options?: CodexRpcRequestOptions): Promise<T> {
    if (options?.signal?.aborted) {
      throw new Error(`FakeRpc: aborted ${method}`);
    }
    this.calls.push({ method, params });
    const queue = this.responses.get(method);
    if (!queue?.length && ["thread/read", "thread/resume", "thread/queue/list", "thread/turns/list"].includes(method)) {
      throw new CodexRpcError({ code: -32601, message: "Unsupported RPC" });
    }
    if (!queue || queue.length === 0) throw new Error(`FakeRpc: no response queued for ${method}`);
    const entry = queue.shift()!;
    if (!entry.ok) throw entry.error;
    return entry.value as T;
  }

  /** Client -> server notification (e.g. `initialized`): nothing to deliver in tests. */
  notify(_method: string, _params?: unknown): void {}

  /** Server -> client notification, as `codex app-server` would emit it. */
  push(method: string, params?: unknown): void {
    for (const listener of [...this.listeners]) listener(method, params);
  }

  /** Server -> client request (approvals); resolves with whatever the adapter answers. */
  serverRequest(method: string, params: unknown): Promise<unknown> {
    if (!this.serverRequestHandler) return Promise.reject(new Error("FakeRpc: no server request handler set"));
    const id: RpcId = this.nextId++;
    return this.serverRequestHandler(method, params, id);
  }

  onNotification(handler: NotificationHandler): () => void {
    this.listeners.add(handler);
    return () => this.listeners.delete(handler);
  }

  onClose(callback: (reason: string) => void): void {
    this.closeCallbacks.add(callback);
  }

  setServerRequestHandler(handler: ServerRequestHandler): void {
    this.serverRequestHandler = handler;
  }

  /** The app-server process died on its own. */
  crash(reason = "codex app-server exited (code 1)"): void {
    if (this.isClosed) return;
    this.isClosed = true;
    for (const cb of [...this.closeCallbacks]) cb(reason);
  }

  close(): void {
    if (this.isClosed) return;
    this.isClosed = true;
    for (const cb of [...this.closeCallbacks]) cb("closed");
  }
}
