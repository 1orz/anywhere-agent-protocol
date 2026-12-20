import { request, type IncomingMessage } from "node:http";

export const service = "/exa.language_server_pb.LanguageServerService/";
export const unary = [
  "FetchAdminControls", "GetAuthStatus", "GetUserStatus", "GetRevertPreview", "RevertToCascadeStep", "GetTurnDiff",
  "GetSlashCommands", "ListProjects", "ReadProjects", "CreateProject", "GetCascadeModelConfigData",
  "RequestAgentStatePageUpdate", "GetAllCascadeTrajectories", "GetConversationMetadata", "GetCascadeTrajectory", "GetCascadeTrajectorySteps",
  "WaitForConversationFullyIdle", "StartCascade", "SendUserCascadeMessage",
  "DeleteAgentMessage", "DeleteCascadeTrajectory", "ForkConversation", "UpdateConversationAnnotations", "HandleCascadeUserInteraction", "CancelCascadeInvocation",
] as const;
export type Method = typeof unary[number];
export type Feed = "StreamAgentStateUpdates" | "JetboxSubscribeToSummaries";
export type Payload = Record<string, any>;
export interface Backend {
  readonly id: string;
  readonly supportsPolicy?: boolean;
  readonly supportsQueue?: boolean;
  readonly supportsRevert?: boolean;
  readonly supportsStepPages?: boolean;
  readonly supportsPageUpdate?: boolean;
  readonly exited?: boolean;
  readonly kind: "managed" | "desktop";
  call(method: Method, body?: Payload, signal?: AbortSignal): Promise<Payload>;
  stream(method: Feed, body: Payload, signal: AbortSignal): AsyncIterable<Payload>;
  close(): Promise<void>;
}
export type Address = { port: number; hostname: string; csrf: string } | { socketPath: string; key: string };
const limit = 256 << 20;

export function frame(body: Payload): Buffer {
  const data = Buffer.from(JSON.stringify(body));
  const header = Buffer.alloc(5);
  header.writeUInt32BE(data.length, 1);
  return Buffer.concat([header, data]);
}

export async function* decode(chunks: AsyncIterable<Buffer>): AsyncGenerator<Payload> {
  // A trajectory frame can span hundreds of HTTP chunks. Keep the fragments
  // until it is complete, instead of copying the entire prefix on every read.
  const header = Buffer.alloc(5);
  let headerBytes = 0;
  let size = 0;
  let received = 0;
  let parts: Buffer[] = [];
  for await (const chunk of chunks) {
    let offset = 0;
    while (offset < chunk.length) {
      if (headerBytes < 5) {
        const copied = chunk.copy(header, headerBytes, offset, offset + 5 - headerBytes);
        headerBytes += copied;
        offset += copied;
        if (headerBytes < 5) break;
        size = header.readUInt32BE(1);
        if (size > limit || (header[0] !== 0 && header[0] !== 2)) throw new Error("Invalid Connect frame");
      }
      const length = Math.min(chunk.length - offset, size - received);
      if (length) parts.push(chunk.subarray(offset, offset + length));
      received += length;
      offset += length;
      if (received < size) break;
      const data = parts.length === 1 ? parts[0]! : Buffer.concat(parts, size);
      const value = JSON.parse(data.toString("utf8"));
      if (header[0] === 2) {
        if (value.error) throw new Error("Antigravity stream failed");
        return;
      }
      parts = [];
      headerBytes = received = 0;
      yield value;
    }
  }
  throw new Error("Antigravity stream interrupted");
}

export async function json(input: AsyncIterable<Buffer>, max = limit): Promise<Payload> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of input) {
    size += chunk.length;
    if (size > max) throw new Error("Oversized Antigravity response");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/** Node HTTP, no redirects, no environment proxy. The desktop credential stays in the plugin. */
export function connect(id: string, address: Address, close: () => Promise<void> = async () => {}): Backend {
  const ipc = "socketPath" in address;
  if (!ipc && !["127.0.0.1", "localhost", "::1"].includes(address.hostname)) {
    throw new Error("Expected a local Antigravity address");
  }
  function post(method: Method | Feed, data: Buffer, stream: boolean, signal: AbortSignal) {
    return new Promise<IncomingMessage>((resolve, reject) => {
      const req = request({
        ...(ipc ? { socketPath: address.socketPath } : { hostname: address.hostname, port: address.port }),
        method: "POST", path: service + method, signal, agent: false,
        headers: {
          ...(ipc ? { authorization: "Bearer " + address.key } : { "x-codeium-csrf-token": address.csrf }),
          "content-type": stream ? "application/connect+json" : "application/json",
          "content-length": data.length,
          "connect-protocol-version": "1",
        },
      }, res => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`Antigravity ${method} failed (HTTP ${res.statusCode})`));
        } else resolve(res);
      });
      req.on("error", reject);
      req.end(data);
    });
  }
  return {
    id, kind: ipc ? "desktop" : "managed", close, supportsPageUpdate: !ipc,
    async call(method, body = {}, signal) {
      const timeout = AbortSignal.timeout(20_000);
      return json(await post(method, Buffer.from(JSON.stringify(body)), false,
        signal ? AbortSignal.any([signal, timeout]) : timeout));
    },
    async *stream(method, body, signal) {
      const res = await post(method, frame(body), true, signal);
      try { yield* decode(res); } finally { res.destroy(); }
    },
  };
}
