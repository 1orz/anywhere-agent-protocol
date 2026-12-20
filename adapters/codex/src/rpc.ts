import type WebSocket from "ws";
import { spawn, type ChildProcess } from "node:child_process";
import * as readline from "node:readline";

import { AapError } from "@anywhere-labs/aap";
import { killChildProcessTree, resolveWindowsSpawnCommand, sanitizeChildEnv } from "@anywhere-labs/aap/adapters";

export type RpcId = number | string;
/** Finish an outstanding handler without sending a second response after serverRequest/resolved. */
export const REQUEST_RESOLVED = Symbol("serverRequest/resolved");

/** Default per-request ceiling so a stalled or oversized Codex app-server reply never hangs indefinitely. */
export const DEFAULT_CODEX_RPC_TIMEOUT_MS = 45_000;

export interface RpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export class CodexRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(err: RpcErrorObject) {
    super(err.message || `JSON-RPC error ${err.code}`);
    this.name = "CodexRpcError";
    this.code = err.code;
    this.data = err.data;
  }
}

export interface CodexRpcRequestOptions {
  signal?: AbortSignal;
  /** Override per-request timeout in ms (`0` or `Infinity` disables the timeout). */
  timeoutMs?: number;
}

export type NotificationHandler = (method: string, params: unknown) => void;
export type ServerRequestHandler = (method: string, params: unknown, id: RpcId) => Promise<unknown>;

/** The narrow surface the adapter needs from a Codex RPC connection; tests inject a fake one. */
export interface CodexRpcLike {
  readonly isClosed: boolean;
  onNotification(handler: NotificationHandler): () => void;
  onClose(callback: (reason: string) => void): void;
  setServerRequestHandler(handler: ServerRequestHandler): void;
  request<T = unknown>(method: string, params?: unknown, options?: CodexRpcRequestOptions): Promise<T>;
  notify(method: string, params?: unknown): void;
  close(): void;
}

export interface CodexRpcOptions {
  executable?: string;
  args?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  onStderr?: (line: string) => void;
  /** Default timeout in ms for `request()` calls (defaults to `DEFAULT_CODEX_RPC_TIMEOUT_MS`). */
  requestTimeoutMs?: number;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  cleanup: () => void;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Best-effort extraction of the leading `"id"` field from a malformed JSON-RPC response line so the
 * corresponding pending caller fails fast with an explicit error instead of hanging until timeout.
 */
function extractMalformedResponseId(text: string): RpcId | undefined {
  const head = text.slice(0, 256);
  const match = /^\{\s*(?:"jsonrpc"\s*:\s*"[^"]*"\s*,\s*)?"id"\s*:\s*(\d+|"(?:[^"\\]|\\.)*")/.exec(head);
  if (!match) return undefined;
  const raw = match[1]!;
  try {
    if (raw.startsWith("\"")) {
      const parsed = JSON.parse(raw);
      return typeof parsed === "string" ? parsed : undefined;
    }
    const num = Number(raw);
    return Number.isSafeInteger(num) ? num : undefined;
  } catch {
    return undefined;
  }
}

/** Newline-delimited JSON-RPC over the stdio of `codex app-server` (messages carry no `jsonrpc` field). */
export class CodexRpc implements CodexRpcLike {
  private nextId = 1;
  private closed = false;
  private readonly pending = new Map<RpcId, Pending>();
  private readonly listeners = new Set<NotificationHandler>();
  private readonly closeCallbacks = new Set<(reason: string) => void>();
  private serverRequestHandler: ServerRequestHandler | null = null;
  private readonly child?: ChildProcess;
  private readonly onStderr?: (line: string) => void;
  private readonly defaultTimeoutMs: number;

  constructor(options: CodexRpcOptions = {}, private readonly socket?: WebSocket) {
    this.onStderr = options.onStderr;
    this.defaultTimeoutMs = options.requestTimeoutMs ?? DEFAULT_CODEX_RPC_TIMEOUT_MS;
    if (socket) {
      socket.on("message", (data) => this.onLine(data.toString()));
      socket.on("error", (err) => {
        const msg = err instanceof Error && err.message ? err.message : "unknown error";
        this.shutdown(`Desktop transport failed: ${msg}`);
      });
      socket.on("close", (code, reason) => {
        const detail = reason?.length ? reason.toString() : "";
        this.shutdown(detail ? `Desktop disconnected (${code}): ${detail}` : `Desktop disconnected (${code})`);
      });
      return;
    }
    const env = sanitizeChildEnv(process.env, options.env);
    const resolved = resolveWindowsSpawnCommand(options.executable ?? "codex", options.args ?? ["app-server"], { env });
    this.child = spawn(resolved.command, resolved.args, {
      cwd: options.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    this.child.on("error", (err) => this.shutdown(`Failed to run codex: ${err.message}`));
    this.child.on("exit", (code, signal) => this.shutdown(`codex app-server exited (${signal ?? code ?? "unknown"})`));
    this.child.stdin!.on("error", () => undefined);
    readline.createInterface({ input: this.child.stdout!, crlfDelay: Infinity }).on("line", (line) => this.onLine(line));
    readline.createInterface({ input: this.child.stderr!, crlfDelay: Infinity }).on("line", (line) => options.onStderr?.(line));
  }

  get isClosed(): boolean {
    return this.closed;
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

  request<T = unknown>(method: string, params?: unknown, options?: CodexRpcRequestOptions): Promise<T> {
    if (this.closed) return Promise.reject(new AapError("internal", "The Codex app-server is not running", { retryable: true }));
    const signal = options?.signal;
    if (signal?.aborted) {
      return Promise.reject(new AapError("cancelled", `Codex RPC "${method}" was cancelled`, { retryable: true }));
    }
    const id = this.nextId++;
    const timeoutMs = options?.timeoutMs ?? this.defaultTimeoutMs;
    return new Promise<T>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
      };
      const onAbort = () => {
        const waiter = this.pending.get(id);
        if (!waiter) return;
        this.pending.delete(id);
        waiter.cleanup();
        waiter.reject(new AapError("cancelled", `Codex RPC "${method}" was cancelled`, { retryable: true }));
      };
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        const deadline = Date.now() + timeoutMs;
        const arm = (delayMs: number) => {
          timer = setTimeout(() => {
            const remaining = deadline - Date.now();
            if (remaining > 0) {
              arm(remaining);
              return;
            }
            const waiter = this.pending.get(id);
            if (!waiter) return;
            this.pending.delete(id);
            waiter.cleanup();
            waiter.reject(
              new AapError("internal", `Codex RPC "${method}" timed out after ${timeoutMs}ms`, {
                retryable: true,
                details: { reason: "timeout", method, timeout_ms: timeoutMs },
              }),
            );
          }, delayMs);
          timer.unref?.();
        };
        arm(timeoutMs);
      }
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, cleanup });
      this.write({ id, method, ...(params === undefined ? {} : { params }) });
    });
  }

  notify(method: string, params?: unknown): void {
    this.write({ method, ...(params === undefined ? {} : { params }) });
  }

  close(): void {
    this.shutdown("closed");
    this.socket?.terminate();
    if (this.child && !this.child.killed) killChildProcessTree(this.child);
  }

  private write(message: Record<string, unknown>): void {
    if (this.closed) return;
    if (this.socket) {
      this.socket.send(JSON.stringify(message), (err) => {
        if (err) this.shutdown(`Desktop delivery could not be confirmed: ${err.message}`);
      });
      return;
    }
    this.child!.stdin!.write(`${JSON.stringify(message)}\n`);
  }

  private onLine(line: string): void {
    const text = line.trim();
    if (!text) return;
    let msg: unknown;
    try {
      msg = JSON.parse(text);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.onStderr?.(`[codex-rpc] Failed to parse JSON-RPC message (${text.length} chars): ${detail}`);
      const failedId = extractMalformedResponseId(text);
      if (failedId !== undefined) {
        const waiter = this.pending.get(failedId);
        if (waiter) {
          this.pending.delete(failedId);
          waiter.cleanup();
          waiter.reject(
            new AapError(
              "internal",
              `Failed to parse Codex JSON-RPC response for request ${String(failedId)} (${text.length} chars): ${detail}`,
              { retryable: true },
            ),
          );
        }
      }
      return;
    }
    if (!isRecord(msg)) return;
    const id = msg.id as RpcId | undefined;
    const method = typeof msg.method === "string" ? msg.method : undefined;
    if (id !== undefined && method) {
      void this.answerServerRequest(id, method, msg.params);
    } else if (id !== undefined) {
      const waiter = this.pending.get(id);
      if (!waiter) return;
      this.pending.delete(id);
      waiter.cleanup();
      if (isRecord(msg.error)) waiter.reject(new CodexRpcError(msg.error as unknown as RpcErrorObject));
      else waiter.resolve(msg.result);
    } else if (method) {
      for (const listener of [...this.listeners]) {
        try {
          listener(method, msg.params);
        } catch {
          // A broken listener must not stop the stream.
        }
      }
    }
  }

  private async answerServerRequest(id: RpcId, method: string, params: unknown): Promise<void> {
    if (!this.serverRequestHandler) {
      this.write({ id, error: { code: -32601, message: `Unsupported request: ${method}` } });
      return;
    }
    try {
      const result = await this.serverRequestHandler(method, params, id);
      if (result === REQUEST_RESOLVED) return;
      this.write({ id, result: result ?? {} });
    } catch (err) {
      this.write({ id, error: { code: -32603, message: err instanceof Error ? err.message : String(err) } });
    }
  }

  private shutdown(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    const err = new AapError("internal", reason, { retryable: true });
    for (const waiter of this.pending.values()) {
      waiter.cleanup();
      waiter.reject(err);
    }
    this.pending.clear();
    for (const callback of [...this.closeCallbacks]) callback(reason);
  }
}
