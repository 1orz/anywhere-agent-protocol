import { childCloser } from "./process.js";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { sanitizeChildEnv } from "@anywhere-labs/aap/adapters";
import { connect, type Backend } from "./connect.js";

/** CLI Hub has its own data directory. Never point it at desktop conversations. */
export async function launchHub(command: string, cwd: string, env?: NodeJS.ProcessEnv): Promise<Backend> {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const addr = probe.address();
  probe.close();
  if (!addr || typeof addr === "string") throw new Error("Cannot reserve a loopback port");
  const origin = "http://localhost:" + addr.port;
  const child = spawn(command, ["--hub", "--hub-port", String(addr.port)], {
    cwd, env: { ...sanitizeChildEnv(process.env, env), BROWSER: "none" },
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  const close = childCloser(child);
  try {
    const token = await new Promise<string>((accept, reject) => {
      const timer = setTimeout(() => reject(new Error("Antigravity Hub timed out")), 20_000);
      child.once("error", err => { clearTimeout(timer); reject(err); });
      child.once("exit", () => { clearTimeout(timer); reject(new Error("Antigravity Hub stopped")); });
      for (const stream of [child.stdout, child.stderr]) {
        createInterface({ input: stream }).on("line", line => {
          const link = /Open in your browser:\s*(\S+)/.exec(line)?.[1];
          if (!link || !link.startsWith(origin + "/")) return;
          const token = new URLSearchParams(link.split("#")[1]).get("t");
          if (token) { clearTimeout(timer); accept(token); }
        });
      }
    });
    const auth = await fetch(origin + "/auth", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
      headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ bootstrapToken: token }),
    });
    if (!auth.ok) throw new Error("Antigravity Hub did not authorize the local adapter");
    const { sessionToken } = await auth.json() as { sessionToken?: string };
    if (!sessionToken) throw new Error("Missing Antigravity Hub authorization");
    const backend = connect(randomUUID(), { port: addr.port, hostname: "localhost", csrf: sessionToken }, close);
    return { ...backend, get exited() { return child.exitCode !== null || child.signalCode !== null; } };
  } catch (err) { await close(); throw err; }
}
