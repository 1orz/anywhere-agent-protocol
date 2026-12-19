# `@anywhere-labs/aap-adapter-acp`

把遵循 **Agent Client Protocol（ACP v2 或 v1）** 的 Agent 进程接入 **Anywhere Agent Protocol（AAP v0.1）** 的适配器。

## 工作方式

新对话的默认设置来自新建会话或宿主提供的初始目录。打开历史对话、切换模型或更改权限，只会更新当前对话。创建时，适配器会接收随 `session/new` 到达的配置通知，先切换模型，再按最新选项应用思考等级，跳过已禁用和未变化的设置。旧版模型和模式通知也会更新对应的配置项。

- **版本协商**：`AcpAgentAdapter.connect()` 默认先用 `protocolVersion: 2` 发送 `initialize`。对端支持 v2 时使用 [`AcpV2Driver`](src/v2-driver.ts)（用 `session/resume({ replayFrom: { type: "start" } })` 加载历史，`session/prompt` 立即返回接纳结果，轮次结束由 `state_update` 通知）；对端返回 `protocolVersion: 1` 或不认识 v2 的请求格式时，改用 [`AcpV1Driver`](src/v1-driver.ts)（用 `session/load` 加载历史，把阻塞的 `session/prompt` 包装成非阻塞的 AAP `send`，支持 `_session/steering` 和旧版 `modes`）。也可以用 `preferredVersion: 1 | 2` 固定版本。
- **反向请求转为 `Interaction`**：ACP Agent 发来的 `session/request_permission` 和 `elicitation/create`（表单模式和 URL 授权模式）会被转换成 `Snapshot.interactions` 中的条目，对应的 JSON-RPC 请求先挂起；任意 AAP 客户端调用 `sessions.interact` 后，适配器再回复 ACP。晚到的其他响应会收到 `interaction_closed`。
- **增量合并为整项更新**：`agent_message_chunk`、`agent_thought_chunk` 和 `tool_call_update` 在适配器内存中合并，对外以按 `item.id` 覆盖的完整 `item_upsert` 发出。ACP 提供 `messageId` 时补填到 `stable_id`，`item.id` 不变。
- **计划与子代理映射为 `Slot`**：ACP 的 `plan` / `plan_update`（步骤列表或 Markdown 正文）和 `plan_removed` 映射为 `checklist` / `document` Slot，子代理会话映射为 `timeline` Slot。子代理中的权限请求会带上 `slot_id` 出现在父会话中。
- **按路径读取附件**：AAP 客户端传入 `{ type: "attachment", path }`，而 ACP Agent 需要图片内容块时，由同机运行的适配器读取文件并转换，AAP 通道中不传输 Base64。

## 使用示例

```typescript
import { serveWebSocket } from "@anywhere-labs/aap";
import { AcpAgentAdapter, AcpJsonRpcConnection } from "@anywhere-labs/aap-adapter-acp";

const rpc = AcpJsonRpcConnection.spawn("my-acp-agent", ["--acp"]);
const adapter = await AcpAgentAdapter.connect(rpc, {
  agentId: "my-acp-agent",
  agentTitle: "My ACP Agent",
  preferredVersion: "auto",
});

const server = await serveWebSocket(adapter, { port: 8788 });
console.log(`AAP endpoint: ${server.url} (ACP v${adapter.negotiatedProtocolVersion})`);
```

## 构建与测试

```bash
yarn --cwd adapters/acp build
yarn --cwd adapters/acp test
```
