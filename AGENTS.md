# Anywhere Agent Protocol — Agent 工作指南

本文件面向在本仓库中工作的编码 Agent。面向使用者的介绍见 [README.md](README.md)，文档索引见 [docs/README.md](docs/README.md)。修改规范、Schema、SDK 或适配器前请先阅读本文件。

## 项目定位

**Anywhere Agent Protocol（AAP）** 是面向编程与通用 AI Agent 的会话协议与多传输层运行时仓库，涵盖 Agent 发现与认证、新建前上下文预取、会话生命周期、二维单调时间线（`Timeline`）、二级懒加载槽位（`Slots`）、声明式配置项（`Selections`）、斜杠命令（`Commands`）与状态化交互（`Interactions`）。

仓库内的核心 SDK、适配器、示例与一致性测试均设计为可在无外部业务服务端、无图形界面（headless）的环境中独立构建与验证。

## 目录地图

| 目录 | 内容 | 技术栈 |
| --- | --- | --- |
| `spec/v0.1/` | 逻辑协议规范、状态机不变量、传输绑定规范及自动导出的 `schema.json` | Markdown / JSON Schema |
| `packages/aap-ts/` | `@anywhere-labs/aap`：Zod v4 Schema 真源、纯函数归约器、`AapSessionEngine`、四类传输绑定，以及适配器共用工具子路径 `@anywhere-labs/aap/adapters` | TypeScript、Node.js 20+、Yarn |
| `adapters/acp/` | `@anywhere-labs/aap-adapter-acp`：ACP v2 / v1 自动协商双驱动适配器 | TypeScript、Yarn |
| `adapters/claude/` | `@anywhere-labs/aap-adapter-claude`：经 Claude Agent SDK 驱动 Claude Code 的原生适配器 | TypeScript、Claude Agent SDK |
| `adapters/codex/` | `@anywhere-labs/aap-adapter-codex`：经 `codex app-server` JSON-RPC 驱动 Codex 的原生适配器 | TypeScript、Yarn |
| `adapters/agy/` | `@anywhere-labs/aap-adapter-agy`：经原生 Connect RPC 和 Sidecar 驱动并读取本地数据目录的 Antigravity 适配器 | TypeScript、Yarn |
| `adapters/pi/` | `@anywhere-labs/aap-adapter-pi`：经 `pi --mode rpc` 与本地 JSONL 树直读驱动的 Pi 原生适配器 | TypeScript、Yarn |
| `examples/meshcall/` | 基于 MeshCall `LocalRouter` 承载 AAP 会话服务的可运行示例 | TypeScript、MeshCall |
| `conformance/` | 跨 `stdio`、`WebSocket`、`HTTP+SSE`、`MeshCall + Noise_IK E2EE` 的一致性测试 | TypeScript、`node:test` |
| `docs/` | 架构设计与核心机制、SDK 接入实战指南 | Markdown |

## 协议核心不变量

修改任何模块时，必须保持 [`spec/v0.1/invariants.md`](spec/v0.1/invariants.md) 中的 8 条状态机保证成立：

1. **客户端单向发起与状态化交互**：全协议仅包含 `Client → Agent` 的 Unary 调用与 Server Stream 订阅；权限审批、提问与外部授权统一投影为 `Snapshot.interactions` 并经 `sessions.interact` 解除。
2. **首帧完整快照与整项幂等替换**：所有 `watch*` 流在首帧返回订阅范围内的完整当前快照，后续 `*_upsert` 事件携带实体完整最新态；客户端按 `id` 覆盖并按 `seq` 严格升序排列。
3. **基于交互实例 ID 与目标态的并发仲裁**：一次性门控每次分配独立 `interaction.id`，首个有效响应生效，后续并发请求返回 `interaction_closed`；常驻控制挂件与 `Selections` 采用目标态幂等更新。
4. **`epoch` 连续性标识、三重身份与有界分页**：同 `epoch` 内已发出的 `id` 与 `seq` 恒定不变，晚绑定持久 ID 仅补填至 `stable_id`；`get_snapshot` 与 `get_timeline` 返回轮次数严格满足 `turns.length <= max_turns`。
5. **用户输入即时接纳与短期幂等**：`sessions.send` 接纳即返回 `SendResult`，凭 `client_msg_id` 在有界窗口中幂等去重（`AapSessionEngine` 在每个会话的当前 `epoch` 内保留最近 256 条），并在进入轮次时立即广播标准 `UserItem`。
6. **子槽位待决交互冒泡**：子 `Slot` 产生的阻塞式 `Interaction` 自动携带 `slot_id` 冒泡至父会话 `Snapshot.interactions`，同时将对应 `SlotSummary.status` 置为 `"waiting_interaction"`。
7. **观察流退订与任务中断隔离**：取消流订阅或关闭连接只释放观察者句柄，后台轮次保持运行；停止执行仅由显式调用 `sessions.interrupt` 触发。
8. **宿主文件系统路径引用**：`file_ref` 与 `attachment` 统一传递宿主文件系统路径 `path`；对接需要字节数据的旧协议时，由同机适配器按本地路径读取转换。

## 开发与验证流程

- **规范与 Schema 同步**：修改协议数据结构、方法或错误码时，按顺序更新：
  1. [`spec/v0.1/`](spec/v0.1/protocol.md) 规范文档；
  2. [`packages/aap-ts/src/schema.ts`](packages/aap-ts/src/schema.ts)，并执行 `yarn schema:export` 更新 [`spec/v0.1/schema.json`](spec/v0.1/schema.json)；
  3. 受影响的传输绑定、适配器，并同步更新中英文说明文档（[README.md](README.md) 与 [README.en.md](README.en.md)）。
- **文档写作准则**：面向外部阅读者聚焦阐述**协议提供什么能力、为什么设计该机制以及实现怎样的效果**；如需作取舍对比，仅与业界已知的标准或常见模式（如 ACP、LSP 双向 JSON-RPC、SSE Token Delta 流）对照，避免使用内部口语或无上下文的否定式黑话。
- **MeshCall 契约质量**：修改 `packages/aap-ts/src/meshcall.ts` 或示例时保持 `MESHCALL_STRICT=1` 零契约告警。
- **提交前必跑检查**：
  ```bash
  yarn verify
  yarn test
  yarn --cwd examples/meshcall start
  ```
- **仓库卫生**：不提交包管理器锁文件（`yarn.lock`、`uv.lock`、`package-lock.json`）、`dist/` 构建产物、`.env` 凭据或未脱敏路径。新增 Python 包时统一使用 `uv`、`pydantic`、`httpx` 与 `loguru`。
