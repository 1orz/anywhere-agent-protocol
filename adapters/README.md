# 适配器（`adapters/`）

这里的适配器把各类外部 Agent 运行时包装成 **Anywhere Agent Protocol（AAP）** 的 `AapHandler`。

适配器遵循几条共同约定：

1. **按真实能力映射**：把底层运行时实际支持的能力映射为 `CapabilityState`、`Selections`、`Commands`、`Interactions` 和 `Slots`，尽量保留各 Agent 原有的交互方式。
2. **历史由底层 Agent 保存**：适配器只在内存中维护活跃会话的状态和短期的发送去重记录，持久历史由底层 Agent 管理。这样不会出现两份存储不一致，也方便和本机 CLI 中的同一会话衔接。
3. **按路径读取文件**：AAP 中传递的是宿主机上的文件路径 `path`。对接需要内联文件内容的协议时，由同机运行的适配器读取文件并转换。

| 包名 / 目录 | 状态 | 说明 |
| --- | --- | --- |
| [`@anywhere-labs/aap-adapter-acp`](acp/README.md)（`adapters/acp/`） | 已完成 | ACP v2 / v1 适配器（版本协商、权限与提问转为 `Interaction`、计划与子代理映射为 `Slot`） |
| [`@anywhere-labs/aap-adapter-claude`](claude/README.md)（`adapters/claude/`） | 已完成 | Claude Code 适配器，经 Claude Agent SDK 驱动（非 ACP） |
| [`@anywhere-labs/aap-adapter-codex`](codex/README.md)（`adapters/codex/`） | 已完成 | Codex 适配器，经 `codex app-server` JSON-RPC 驱动（非 ACP） |
| [`@anywhere-labs/aap-adapter-agy`](agy/README.md)（`adapters/agy/`） | 已完成 | Antigravity 适配器，经原生 Connect RPC 和 Sidecar 驱动，并读取本地数据目录补全历史、标题与子代理 |
| [`@anywhere-labs/aap-adapter-pi`](pi/README.md)（`adapters/pi/`） | 已完成 | Pi 适配器，经 `pi --mode rpc` 与零进程 JSONL 树直读驱动，支持权限与计划模式、树形 rewind/fork 与 Project Trust |

各适配器共用的子进程启动、stdio JSON-RPC 连接和错误映射工具位于 [`@anywhere-labs/aap/adapters`](../packages/aap-ts/src/adapters.ts)。

### 会话标题

会话标题统一由 `resolveSessionTitle` 决定，适配器只负责把 Agent 自己的字段对应到下面几类：

- `explicit`：用户或 Agent 明确起的名字，例如改名、AI 生成的标题、线程名。始终优先，可以随时变化，不截断；
- `current`：会话当前显示的标题。没有明确标题时保持不变，所以从对话内容得到的标题一旦显示就不会再变；
- `derived`：从对话内容取的文字，按优先级排列，首条用户消息排在最前。会随最新消息变化的字段（例如 Claude Code 的 `lastPrompt`）只能排在首条用户消息之后，用来补位；
- `placeholders` 与 `fallback`：「New conversation」之类的占位标题，以及什么都没有时显示的标题，出现真实标题后会被替换。

| 适配器 | `explicit` | `derived` |
| --- | --- | --- |
| Claude Code | `customTitle`（`/rename` 或 AI 标题） | 首条提示词，其次是 SDK 的 `summary` |
| Codex | 线程 `name` | `preview`（首条用户消息） |
| Antigravity | 原生标题或注释标题 | `preview` 的首行 |
| Pi | `session_info` 名称 | 首条用户消息 |
| ACP | Agent 提供的标题，直接透传 | 无 |
