import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { CodexBridgeEndpoint } from "./desktop.js";

export interface CodexBridge {
  /** Private per-run URL for an isolated App Server's chatgpt_base_url. */
  chatgptBaseUrl: string;
  endpoint(): CodexBridgeEndpoint | undefined;
  /** Aborted immediately on stop or process failure, so the supervisor can stop its host. */
  signal: AbortSignal;
  close(): void;
}

/** Call from the supervisor before starting the desktop host. Never persist the private URL. */
export function startCodexBridge(executable: string): Promise<CodexBridge> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    const shutdown = new AbortController();
    let settled = false;
    let force: NodeJS.Timeout | undefined;
    let stopped = false;
    function close() {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      shutdown.abort();
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        force = setTimeout(() => child.kill("SIGKILL"), 3000).unref();
      }
      if (!settled) {
        settled = true;
        reject(new Error("Codex bridge failed to start"));
      }
    }
    const timer = setTimeout(close, 5000);
    child.once("error", close);
    child.once("exit", () => { clearTimeout(force); close(); });
    const lines = createInterface({ input: child.stdout });
    lines.once("line", line => {
      lines.close();
      if (settled) return;
      try {
        const { port, key, chatgptBaseUrl } = JSON.parse(line);
        const url = new URL(chatgptBaseUrl);
        if (!Number.isInteger(port) || url.origin !== `http://127.0.0.1:${port}` ||
            !/^\/[a-z2-7]{32,}\/backend-api\/$/i.test(url.pathname) ||
            typeof key !== "string" || key.length < 32) return close();
        clearTimeout(timer);
        settled = true;
        resolve({ chatgptBaseUrl, signal: shutdown.signal, endpoint: () => stopped ? undefined : { port, key }, close });
      } catch { close(); }
    });
  });
}
