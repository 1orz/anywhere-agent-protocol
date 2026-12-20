# Anywhere Agent Protocol

[English](./README.en.md) · **简体中文**

**Anywhere Agent Protocol（AAP）** 是一个面向编程类和通用 AI Agent 的会话协议，附带 TypeScript SDK、几种传输层实现，以及 ACP、Claude Code、Codex 和 Antigravity（`agy`）的适配器。

它要解决的场景是：同一个 Agent 会话需要被多个客户端访问——比如在桌面端发起一个长任务，之后在手机上查看进度、处理权限审批。这时会话的生命周期通常比任何一条连接都长，客户端会断线重连、会经过 HTTP 反向代理，而不同 Agent 的模型选项、斜杠命令、子代理和计划流程也各不相同。

## 主要设计

- **快照优先的订阅模型**：`sessions.watch` 的第一帧是会话的完整快照（`Snapshot`），之后的 `turn_upsert`、`item_upsert` 等事件都携带对应实体的完整最新状态。客户端按 `id` 覆盖即可得到当前视图，重连时重新订阅就能恢复。客户端消费慢时，服务端可合并积压的同项更新，并按保留帧的原始顺序发送。
- **交互以状态呈现**：工具审批、澄清提问、计划审阅、OAuth 登录等都表示为快照中的 `Interaction`，由客户端调用 `sessions.interact` 响应。一次性审批每次都分配新的 `interaction.id`，第一个有效响应生效，其他客户端随后的响应会收到 `interaction_closed`。因此重连或新接入的设备也能看到并处理待决的审批。
- **分页时间线与三类标识**：时间线按 `epoch` 和 `(turn.seq, item.seq)` 排序。快照只包含最近 `max_turns` 轮，更早的历史通过 `sessions.get_timeline` 分页获取。条目标识分为 `id`（会话内主键）、`stable_id`（跨重启的持久 ID，可以晚于条目创建再补上）和 `client_msg_id`（发送端幂等键），这样乐观发送的消息能对上服务端条目，补填持久 ID 时渲染主键也不会变。
- **二级内容放在 Slot 里**：子代理对话、长文档、步骤清单和日志放在独立的 `Slot` 中，快照里只有摘要（`SlotSummary`），客户端需要时再读取或订阅。子 Slot 中出现的阻塞式交互会带上 `slot_id` 出现在父会话的交互列表里。
- **由服务端描述能力**：服务端通过 `CapabilityState { supported, available, reason }` 说明哪些操作可用，通过 `Selections`（模型、模式、权限等配置项）和 `Commands`（斜杠命令）描述 Agent 的选项；新建会话前可用 `agents.inspect_context` 预先获取。客户端据此渲染界面，不必针对具体 Agent 写分支逻辑。
- **多种传输层**：同一个 `AapHandler` 可以通过 `stdio`（NDJSON）、`WebSocket`、`HTTP + SSE` 或 [MeshCall](https://github.com/t4wefan/meshcall) 提供服务；MeshCall 绑定支持按实例路由和 `Noise_IK` 端到端加密。`@anywhere-labs/aap-adapter-acp` 可以把现有的 ACP v2 / v1 Agent 接入 AAP；Claude Code、Codex 和 Antigravity 另有直接对接其原生接口的适配器。

---

## 安装

仓库是一个 Yarn workspace，需要 Node.js 20+：

```bash
git clone https://github.com/anywhere-labs/anywhere-agent-protocol.git
cd anywhere-agent-protocol

yarn install
yarn verify
yarn test
```

包含的包：

| 包名 | 路径 | 说明 |
| --- | --- | --- |
| `@anywhere-labs/aap` | [`packages/aap-ts/`](packages/aap-ts/README.md) | 协议 Schema（Zod）、客户端归约函数、`AapSessionEngine`、`stdio` / `WebSocket` / `HTTP + SSE` 传输 |
| `@anywhere-labs/aap/meshcall` | [`packages/aap-ts/src/meshcall.ts`](packages/aap-ts/src/meshcall.ts) | MeshCall 绑定：`aap.v1.Agents` 与 `aap.v1.Sessions` 服务及对应客户端 |
| `@anywhere-labs/aap/adapters` | [`packages/aap-ts/src/adapters.ts`](packages/aap-ts/src/adapters.ts) | 适配器共用工具：子进程环境隔离与 Windows 启动、stdio JSON-RPC 连接、ACP 风格错误与表单映射、会话标题解析 |
| `@anywhere-labs/aap-adapter-acp` | [`adapters/acp/`](adapters/acp/README.md) | ACP v2 / v1 适配器 |
| `@anywhere-labs/aap-adapter-claude` | [`adapters/claude/`](adapters/claude/README.md) | Claude Code 适配器，通过 Claude Agent SDK 驱动 |
| `@anywhere-labs/aap-adapter-codex` | [`adapters/codex/`](adapters/codex/README.md) | Codex 适配器，通过 `codex app-server` JSON-RPC 驱动 |
| `@anywhere-labs/aap-adapter-agy` | [`adapters/agy/`](adapters/agy/README.md) | Antigravity 适配器，通过原生 Connect RPC 和 Sidecar 驱动并读取本地数据目录，支持查看计划、控制子代理、分叉和回退 |
| `@anywhere-labs/aap-adapter-pi` | [`adapters/pi/`](adapters/pi/README.md) | Pi 适配器，通过 `pi --mode rpc` 与本地 JSONL 树直读驱动，支持权限/计划模式与 Project Trust |

---

可选的 [Codex 桌面接入](adapters/codex/README.md#experimental-desktop-transport) 通过本机 Go 代理跟随运行中的对话，按写锁归属选择后台，还可同步排队消息、使用技能和控制子代理。

## 快速开始

### 1. 启动服务并在客户端订阅会话

`AapSessionEngine` 负责快照裁剪、`seq` 分配、`client_msg_id` 去重、子 Slot 交互冒泡和多订阅者广播。同一个 `AapHandler` 可以挂到 `stdio`、`WebSocket` 或 `HTTP + SSE` 上：

```typescript
import {
  applyWatchEvent,
  connectWebSocket,
  serveWebSocket,
  type ClientSessionView,
} from "@anywhere-labs/aap";

// 服务端（同一个 handler 也可以交给 serveStdio 或 serveHttpSse）
const server = await serveWebSocket(myAgentHandler, { port: 8787 });

// 客户端
const client = await connectWebSocket(server.url);
const { session } = await client.createSession({ cwd: "/workspace/app", title: "Refactor auth" });

let view: ClientSessionView | undefined;
const abort = new AbortController();

const watching = (async () => {
  // 第一帧是完整快照，之后是增量的整项更新
  for await (const event of client.watchSession({ session_id: session.id, max_turns: 20 }, { signal: abort.signal })) {
    view = applyWatchEvent(view, event);
  }
})();

// send 在输入被接纳后就返回，Agent 的输出通过上面的 watchSession 到达
await client.send({
  session_id: session.id,
  client_msg_id: "cmsg_01",
  parts: [
    { type: "text", text: "请检查登录模块的错误处理" },
    { type: "file_ref", path: "/workspace/app/src/auth.ts", start_line: 1, end_line: 80 },
  ],
});
```

### 2. 通过 MeshCall 访问

把同一个 `AapHandler` 挂载为 MeshCall 的 `aap.v1.Agents` 与 `aap.v1.Sessions` 服务，客户端按实例 ID 连接：

```typescript
import { LocalRouter, Mesh, Router } from "meshcall";
import { connectMeshCall, createAapMeshServices } from "@anywhere-labs/aap/meshcall";

const router = await LocalRouter.start({ port: 8765 });
const endpoint = new Router(router.url);

// Agent 所在的一端
const hostMesh = new Mesh(endpoint);
const [agentsService, sessionsService] = createAapMeshServices(myAgentHandler);
hostMesh.mount(agentsService, sessionsService, { instanceId: "workstation-01" });
const serving = await hostMesh.startServing();

// 客户端：得到的是同样的 AapClient 接口
const clientMesh = new Mesh(endpoint);
const client = connectMeshCall(clientMesh, { instance: "workstation-01" });
const { agents } = await client.getAgents();
```

完整示例可以直接运行：

```bash
yarn --cwd examples/meshcall start
```

### 3. 接入 ACP Agent

`AcpAgentAdapter` 启动并管理一个 ACP 进程，先尝试 ACP v2，对端只支持 v1 时改用 v1 驱动，并把 ACP 的权限请求和提问转换为 AAP 的 `Interaction`：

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

## 目录结构

| 目录 | 内容 |
| --- | --- |
| [`spec/`](spec/README.md) | v0.1 协议规范、不变量、传输绑定，以及导出的 [`schema.json`](spec/v0.1/schema.json) |
| [`packages/aap-ts/`](packages/aap-ts/README.md) | TypeScript SDK `@anywhere-labs/aap` |
| [`adapters/`](adapters/README.md) | ACP、Claude Code、Codex、Antigravity 适配器 |
| [`examples/meshcall/`](examples/meshcall/README.md) | 基于 MeshCall `LocalRouter` 的可运行示例 |
| [`conformance/`](conformance/README.md) | 在四种传输上运行的一致性测试 |
| [`docs/`](docs/README.md) | 设计说明与 SDK 使用指南 |

---

## 本地开发

以下命令都可以在无图形界面的环境中运行：

```bash
# 构建所有包，并检查 spec/v0.1/schema.json 是否与源码中的 Schema 一致
yarn verify

# 修改 packages/aap-ts/src/schema.ts 后重新生成 spec/v0.1/schema.json
yarn schema:export

# 运行 SDK 单测、各适配器测试和传输一致性测试
yarn test

# 以 MESHCALL_STRICT=1 运行 MeshCall 示例
yarn --cwd examples/meshcall start
```

---

## 约定

- **文件以路径引用**：`file_ref` 和 `attachment` 传递的是 Agent 所在机器上的文件路径 `path` 及元数据，而不是文件内容，这样快照和事件帧的体积不会因附件变大。需要字节内容的一方（Agent 或同机的适配器）按路径自行读取。
- **退订不会中断任务**：取消订阅或断开连接只会释放这个观察者；要停止 Agent 的执行，需要显式调用 `sessions.interrupt`。切换页面、设备休眠或网络切换都不会打断正在运行的任务。
- **历史由底层 Agent 保存**：适配器只在内存中维护活跃会话的状态和短期的发送去重记录，持久化的会话历史由底层 Agent 自己管理。这避免了两份存储不一致，也便于和本机 CLI 中的同一会话衔接。
- **仓库卫生**：锁文件和本地凭据已在 `.gitignore` 中忽略。提交代码或测试录制数据前，请确认其中没有密钥或本机路径。

---

## 进度

| 模块 | 状态 | 说明 |
| --- | --- | --- |
| `spec/v0.1` 规范与 JSON Schema | 已完成 | 28 个方法，支持按需读取命令和订阅槽位摘要，清单步骤可标记为失败（`failed`） |
| `@anywhere-labs/aap` | 已完成 | 运行时校验、`applyWatchEvent` / `mergeTimelineSlice` 等归约函数、`AapSessionEngine` |
| `stdio` / `WebSocket` / `HTTP + SSE` 传输 | 已完成 | 多路复用帧、慢消费者时按实体合并待发帧、WebSocket ping 与 SSE 心跳 |
| MeshCall 绑定 | 已完成 | 通过 `MESHCALL_STRICT=1` 检查，支持按实例路由、错误码往返和 `Noise_IK` 加密 |
| `@anywhere-labs/aap-adapter-acp` | 已完成 | ACP v2 / v1 协商、计划与子代理映射为 Slot、子 Slot 审批冒泡 |
| `@anywhere-labs/aap-adapter-claude` | 已完成 | 基于 Claude Agent SDK；发送 / 排队 / 插话 / 中断、fork、rewind（对话与文件）、计划审阅、模型 / 思考强度 / 权限模式 |
| `@anywhere-labs/aap-adapter-codex` | 已完成 | 通过 `codex app-server` 复用 Codex CLI / App 的线程与历史，支持审批、阻塞式提问和可稍后回答的异步表单，被其他进程占用时降级只读 |
| `@anywhere-labs/aap-adapter-agy` | 已完成 | 通过原生后台实现会话交接，支持 CLI 与 Desktop 双数据目录、原生提问、斜杠命令、本地 transcript 兜底水合、计划 / 子代理 / 文档映射为 Slot，支持查看计划、控制子代理、分叉和回退 |
| `@anywhere-labs/aap-adapter-pi` | 已完成 | 基于 `pi --mode rpc` 与零进程 JSONL 树；树形 rewind / 闭区间 fork、权限与计划审阅、Project Trust 交互、动态多模态与扩展事件桥接 |
| `conformance` | 已完成 | 同一组测试在四种传输上运行（含加密隧道） |
| `packages/aap-py`（Python SDK） | 计划中 | 基于 `uv` 与 Pydantic v2 |

---

## 文档

| 想了解 | 文档 |
| --- | --- |
| 设计动机、架构，以及与 ACP 的对比 | [设计说明](docs/protocol-overview.md) |
| 如何接入客户端、实现 Agent、选择传输层 | [SDK 使用指南](docs/guide.md) |
| 数据结构、方法、事件与错误码 | [协议规范 v0.1](spec/v0.1/protocol.md) |
| 实现需要满足的 8 条不变量 | [不变量 v0.1](spec/v0.1/invariants.md) |
| 各传输层的帧格式 | [传输绑定 v0.1](spec/v0.1/transports.md) |
| 文档目录与仓库协作约定 | [文档目录](docs/README.md) · [AGENTS.md](AGENTS.md) |

---

## 许可

[MIT License](LICENSE)
