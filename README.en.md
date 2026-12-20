# Anywhere Agent Protocol

**English** · [简体中文](./README.md)

**Anywhere Agent Protocol (AAP)** is a session protocol for coding and general-purpose AI agents, together with a TypeScript SDK, several transport implementations, and adapters for ACP, Claude Code, Codex, and Antigravity (`agy`).

The use case it targets: one agent session accessed from several clients — for example, you start a long task on your desktop and later check progress or answer a permission prompt from your phone. A session in this setting usually outlives any single connection, clients reconnect and may sit behind HTTP reverse proxies, and different agents have different model options, slash commands, subagents, and planning flows.

## Design Overview

- **Snapshot-first subscriptions**. The first frame of `sessions.watch` is a full `Snapshot` of the session. Later events such as `turn_upsert` and `item_upsert` carry the full current state of one entity. Clients overwrite by `id` and recover after reconnecting by subscribing again. When a client is slow, the server can coalesce pending updates to the same entity and send the retained frames in their original order.
- **Interactions as state**: tool approvals, clarifying questions, plan reviews, and OAuth logins are represented as `Interaction` entries in the snapshot and answered with `sessions.interact`. Each one-shot prompt gets a fresh `interaction.id`; the first valid response wins and later responses from other clients receive `interaction_closed`. A device that reconnects or joins later can still see and answer pending prompts.
- **Paged timeline and three kinds of IDs**: the timeline is ordered by `epoch` and `(turn.seq, item.seq)`. A snapshot contains only the last `max_turns` turns; older history is paged with `sessions.get_timeline`. Items carry an `id` (primary key within the session), a `stable_id` (persistent ID that may be filled in later), and a `client_msg_id` (sender idempotency key), so optimistic messages line up with server items and filling in a persistent ID does not change the render key.
- **Secondary content in Slots**: subagent conversations, long documents, checklists, and logs live in separate `Slot`s. The snapshot only includes a `SlotSummary` for each; clients fetch or watch the details when needed. A blocking interaction raised inside a child slot also shows up in the parent session's interaction list, tagged with `slot_id`.
- **Server-described capabilities**: the server reports which operations are available through `CapabilityState { supported, available, reason }`, and describes agent options through `Selections` (model, mode, permission, etc.) and `Commands` (slash commands). `agents.inspect_context` returns the same information before a session exists. Clients render from this data rather than branching on agent names.
- **Multiple transports**: one `AapHandler` can be served over `stdio` (NDJSON), `WebSocket`, `HTTP + SSE`, or [MeshCall](https://github.com/t4wefan/meshcall); the MeshCall binding supports per-instance routing and `Noise_IK` end-to-end encryption. `@anywhere-labs/aap-adapter-acp` connects existing ACP v2 / v1 agents to AAP; Claude Code, Codex, and Antigravity have dedicated adapters that talk to their native interfaces directly.

---

## Installation

The repository is a Yarn workspace and requires Node.js 20+:

```bash
git clone https://github.com/anywhere-labs/anywhere-agent-protocol.git
cd anywhere-agent-protocol

yarn install
yarn verify
yarn test
```

Packages:

| Package | Path | Description |
| --- | --- | --- |
| `@anywhere-labs/aap` | [`packages/aap-ts/`](packages/aap-ts/README.md) | Protocol schemas (Zod), client reducers, `AapSessionEngine`, `stdio` / `WebSocket` / `HTTP + SSE` transports |
| `@anywhere-labs/aap/meshcall` | [`packages/aap-ts/src/meshcall.ts`](packages/aap-ts/src/meshcall.ts) | MeshCall binding: `aap.v1.Agents` and `aap.v1.Sessions` services plus a client |
| `@anywhere-labs/aap/adapters` | [`packages/aap-ts/src/adapters.ts`](packages/aap-ts/src/adapters.ts) | Shared adapter utilities: child-process env isolation and Windows launching, stdio JSON-RPC connection, ACP-style error and form mapping, session title resolution |
| `@anywhere-labs/aap-adapter-acp` | [`adapters/acp/`](adapters/acp/README.md) | ACP v2 / v1 adapter |
| `@anywhere-labs/aap-adapter-claude` | [`adapters/claude/`](adapters/claude/README.md) | Claude Code adapter, driven through the Claude Agent SDK |
| `@anywhere-labs/aap-adapter-codex` | [`adapters/codex/`](adapters/codex/README.md) | Codex adapter, driven through the `codex app-server` JSON-RPC protocol |
| `@anywhere-labs/aap-adapter-agy` | [`adapters/agy/`](adapters/agy/README.md) | Antigravity adapter, using native Connect RPC, Sidecar, interactive questions, slash commands and local history, with plans, subagent controls, branching and rewind |
| `@anywhere-labs/aap-adapter-pi` | [`adapters/pi/`](adapters/pi/README.md) | Pi adapter, driven through `pi --mode rpc` plus zero-process JSONL session trees, permission/plan modes, and Project Trust |

---

The optional [Codex desktop transport](adapters/codex/README.md#experimental-desktop-transport) follows live turns through a local Go bridge and respects the active writer. It also supports shared queues, workspace skills and child thread controls.

## Quick Start

### 1. Serve a session and watch it from a client

`AapSessionEngine` takes care of snapshot trimming, `seq` assignment, `client_msg_id` deduplication, child-slot interaction bubbling, and fan-out to multiple subscribers. The same `AapHandler` can be served over `stdio`, `WebSocket`, or `HTTP + SSE`:

```typescript
import {
  applyWatchEvent,
  connectWebSocket,
  serveWebSocket,
  type ClientSessionView,
} from "@anywhere-labs/aap";

// Server (the same handler also works with serveStdio or serveHttpSse)
const server = await serveWebSocket(myAgentHandler, { port: 8787 });

// Client
const client = await connectWebSocket(server.url);
const { session } = await client.createSession({ cwd: "/workspace/app", title: "Refactor auth" });

let view: ClientSessionView | undefined;
const abort = new AbortController();

const watching = (async () => {
  // The first frame is a full snapshot; later frames are whole-entity updates
  for await (const event of client.watchSession({ session_id: session.id, max_turns: 20 }, { signal: abort.signal })) {
    view = applyWatchEvent(view, event);
  }
})();

// send returns once the input is accepted; agent output arrives through watchSession
await client.send({
  session_id: session.id,
  client_msg_id: "cmsg_01",
  parts: [
    { type: "text", text: "Review error handling in the login flow" },
    { type: "file_ref", path: "/workspace/app/src/auth.ts", start_line: 1, end_line: 80 },
  ],
});
```

### 2. Access over MeshCall

Mount the same `AapHandler` as the MeshCall services `aap.v1.Agents` and `aap.v1.Sessions`, then connect by instance ID:

```typescript
import { LocalRouter, Mesh, Router } from "meshcall";
import { connectMeshCall, createAapMeshServices } from "@anywhere-labs/aap/meshcall";

const router = await LocalRouter.start({ port: 8765 });
const endpoint = new Router(router.url);

// Agent side
const hostMesh = new Mesh(endpoint);
const [agentsService, sessionsService] = createAapMeshServices(myAgentHandler);
hostMesh.mount(agentsService, sessionsService, { instanceId: "workstation-01" });
const serving = await hostMesh.startServing();

// Client side: the same AapClient interface
const clientMesh = new Mesh(endpoint);
const client = connectMeshCall(clientMesh, { instance: "workstation-01" });
const { agents } = await client.getAgents();
```

A complete example is included:

```bash
yarn --cwd examples/meshcall start
```

### 3. Connect an ACP agent

`AcpAgentAdapter` starts and manages an ACP process. It tries ACP v2 first, switches to the v1 driver when the agent only supports v1, and turns ACP permission requests and questions into AAP `Interaction`s:

```typescript
import { serveWebSocket } from "@anywhere-labs/aap";
import { AcpAgentAdapter, AcpJsonRpcConnection } from "@anywhere-labs/aap-adapter-acp";

const rpc = AcpJsonRpcConnection.spawn("my-acp-agent", ["--acp"]);
const adapter = await AcpAgentAdapter.connect(rpc, {
  agentId: "my-acp-agent",
  agentTitle: "My ACP Agent",
});

await serveWebSocket(adapter, { port: 8788 });
```

---

## Repository Layout

| Directory | Contents |
| --- | --- |
| [`spec/`](spec/README.md) | v0.1 protocol spec, invariants, transport bindings, and the exported [`schema.json`](spec/v0.1/schema.json) |
| [`packages/aap-ts/`](packages/aap-ts/README.md) | TypeScript SDK `@anywhere-labs/aap` |
| [`adapters/`](adapters/README.md) | ACP, Claude Code, Codex, and Antigravity adapters |
| [`examples/meshcall/`](examples/meshcall/README.md) | Runnable example on a MeshCall `LocalRouter` |
| [`conformance/`](conformance/README.md) | Conformance tests run over all four transports |
| [`docs/`](docs/README.md) | Design notes and SDK guide (Chinese) |

---

## Development

All commands run headless:

```bash
# Build all packages and check that spec/v0.1/schema.json matches the source schema
yarn verify

# Regenerate spec/v0.1/schema.json after editing packages/aap-ts/src/schema.ts
yarn schema:export

# Run SDK unit tests, adapter tests, and transport conformance tests
yarn test

# Run the MeshCall example with MESHCALL_STRICT=1
yarn --cwd examples/meshcall start
```

---

## Conventions

- **Files are referenced by path**: `file_ref` and `attachment` carry a filesystem `path` on the agent's machine plus metadata, not file contents, so snapshots and event frames stay small. Whoever needs the bytes (the agent, or an adapter on the same machine) reads the file itself.
- **Unsubscribing does not stop work**: cancelling a subscription or closing a connection only releases that observer. Stopping the agent requires an explicit `sessions.interrupt`, so switching tabs, sleeping a device, or changing networks does not interrupt a running task.
- **History lives in the underlying agent**: adapters keep only active session state and short-lived send deduplication records in memory; persistent history is managed by the agent itself. This avoids two copies drifting apart and makes it easy to continue the same session from a local CLI.
- **Repository hygiene**: lock files and local credentials are ignored via `.gitignore`. Make sure commits and recorded test fixtures contain no secrets or local machine paths.

---

## Status

| Component | Status | Notes |
| --- | --- | --- |
| `spec/v0.1` spec and JSON Schema | Done | 28 methods, including on-demand commands and slot summary subscriptions. Checklist entries support the `failed` status. |
| `@anywhere-labs/aap` | Done | Runtime validation, reducers such as `applyWatchEvent` / `mergeTimelineSlice`, `AapSessionEngine` |
| `stdio` / `WebSocket` / `HTTP + SSE` transports | Done | Multiplexed frames, per-entity merging of pending frames for slow consumers, WebSocket ping and SSE heartbeat |
| MeshCall binding | Done | Passes `MESHCALL_STRICT=1`; per-instance routing, error-code round-trip, `Noise_IK` encryption |
| `@anywhere-labs/aap-adapter-acp` | Done | ACP v2 / v1 negotiation, plans and subagents mapped to slots, child-slot approval bubbling |
| `@anywhere-labs/aap-adapter-claude` | Done | Built on the Claude Agent SDK; send / queue / steer / interrupt, fork, rewind (conversation and files), plan review, model / effort / permission-mode selections |
| `@anywhere-labs/aap-adapter-codex` | Done | Reuses Codex CLI / app threads and history through `codex app-server`. Supports approvals, blocking prompts and async forms that can be answered later. Falls back to read-only access when another process holds the thread. |
| `@anywhere-labs/aap-adapter-agy` | Done | Native desktop handoff, CLI and Desktop data directories, local transcript fallback hydration, plans / subagents / documents mapped to slots, with plans, subagent controls, branching and rewind |
| `@anywhere-labs/aap-adapter-pi` | Done | Built on `pi --mode rpc` plus zero-process JSONL trees; tree rewind / inclusive turn fork, permission and plan review, Project Trust interaction, dynamic vision capability, and extension event bridging |
| `conformance` | Done | One test suite run over four transports (including the encrypted tunnel) |
| `packages/aap-py` (Python SDK) | Planned | Based on `uv` and Pydantic v2 |

---

## Documentation

| Topic | Document |
| --- | --- |
| Motivation, architecture, and comparison with ACP | [Design overview](docs/protocol-overview.md) |
| Building clients, implementing agents, choosing a transport | [SDK guide](docs/guide.md) |
| Data structures, methods, events, and error codes | [Protocol spec v0.1](spec/v0.1/protocol.md) |
| The 8 invariants implementations must satisfy | [Invariants v0.1](spec/v0.1/invariants.md) |
| Frame formats for each transport | [Transport bindings v0.1](spec/v0.1/transports.md) |
| Documentation index and contributor notes | [Docs index](docs/README.md) · [AGENTS.md](AGENTS.md) |

---

## License

[MIT License](LICENSE)
