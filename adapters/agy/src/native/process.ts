import type { ChildProcess } from "node:child_process";
import { killChildProcessTree } from "@anywhere-labs/aap/adapters";

/** Register immediately so a failed spawn or early exit also resolves close(). */
export function childCloser(child: ChildProcess) {
  const stopped = new Promise<void>(resolve => child.once("close", () => resolve()));
  let closing: Promise<void> | undefined;
  return () => closing ??= (async () => {
    if (child.exitCode !== null || child.signalCode) return stopped;
    killChildProcessTree(child);
    const timer = setTimeout(() => {
      if (!child.signalCode) killChildProcessTree(child, { signal: "SIGKILL" });
    }, 3500).unref();
    try { await stopped; } finally { clearTimeout(timer); }
  })();
}
