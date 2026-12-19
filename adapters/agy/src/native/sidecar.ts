// Copied with connect.js into the plugin. Keep this entry point dependency-free.
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { connect, decode, frame, json, service, unary, type Method } from "./connect.js";

async function main() {
  const directory = process.argv[2];
  const raw = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!raw || !csrf || !directory) throw new Error("Missing sidecar context");
  const url = new URL(raw.includes("://") ? raw : "http://" + raw);
  if (url.protocol !== "http:" || !url.port) throw new Error("Invalid sidecar context");
  const backend = connect("desktop", { hostname: url.hostname.replace(/^\[|\]$/g, ""), port: Number(url.port), csrf });
  const key = randomBytes(32).toString("hex");
  const expected = Buffer.from("Bearer " + key);
  const id = randomUUID();
  const server = createServer(async (req, res) => {
    const auth = Buffer.from(req.headers.authorization ?? "");
    if (req.method !== "POST" || !req.url?.startsWith(service) || req.headers.origin ||
        auth.length !== expected.length || !timingSafeEqual(auth, expected)) {
      res.writeHead(403).end();
      return;
    }
    const method = req.url.slice(service.length);
    const abort = new AbortController();
    res.on("close", () => abort.abort());
    try {
      if (method === "StreamAgentStateUpdates" || method === "JetboxSubscribeToSummaries") {
        const frames = decode(req.iterator({ destroyOnReturn: false }));
        const body = await frames.next().finally(() => frames.return(undefined));
        req.resume();
        if (body.done) throw new Error("Missing stream request");
        res.writeHead(200, { "content-type": "application/connect+json" });
        for await (const item of backend.stream(method, body.value, abort.signal)) {
          if (!res.write(frame(item))) await once(res, "drain", { signal: abort.signal });
        }
        const end = frame({});
        end[0] = 2;
        res.end(end);
      } else if (unary.includes(method as Method)) {
        const input = await json(req, 32 << 20);
        const data = await backend.call(method as Method, input, abort.signal);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(data));
      } else res.writeHead(404).end();
    } catch {
      if (res.headersSent) res.destroy();
      else res.writeHead(502).end();
    }
  });
  const tmp = process.platform === "win32" ? undefined : await mkdtemp(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "aap-agy-"));
  const socketPath = tmp ? join(tmp, "rpc") : "\\\\.\\pipe\\aap-agy-" + id;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  server.listen(socketPath);
  await once(server, "listening");
  const file = join(directory, "desktop.json");
  const staging = join(directory, id);
  await writeFile(staging, JSON.stringify({ id, key, socketPath, pid: process.pid, unary }), { mode: 0o600, flag: "wx" });
  await rename(staging, file);
  const close = async () => {
    server.close();
    server.closeAllConnections();
    try { if (JSON.parse(await readFile(file, "utf8")).id === id) await rm(file); } catch {}
    if (tmp) await rm(tmp, { recursive: true, force: true });
    process.exit(0);
  };
  process.once("SIGTERM", close);
  process.once("SIGINT", close);
}
main().catch(() => { process.exitCode = 1; });
