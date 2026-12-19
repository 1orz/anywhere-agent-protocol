# `@anywhere-labs/aap`

Anywhere Agent Protocol（AAP）v0.1 的 TypeScript SDK。协议的 JSON Schema（[`spec/v0.1/schema.json`](../../spec/v0.1/schema.json)）也是从这里的源码生成的。

## 导出入口

- **`@anywhere-labs/aap`**：协议数据结构与 Zod Schema、错误类型 `AapError`、客户端 `AapClient`、服务端接口 `AapHandler`、客户端归约函数、服务端状态引擎 `AapSessionEngine`，以及 `stdio`、`WebSocket`、`HTTP + SSE` 三种传输。
- **`@anywhere-labs/aap/meshcall`**：基于 [MeshCall](https://github.com/t4wefan/meshcall) 的服务定义（`aap.v1.Agents`、`aap.v1.Sessions`）和客户端 `connectMeshCall`。需要安装可选依赖 `meshcall >= 0.5.0`。

## 源码结构

| 文件 | 内容 |
| --- | --- |
| [`src/schema.ts`](src/schema.ts) | 全部数据模型、请求/响应和流事件的 Zod 定义，以及 `CapabilityState` 辅助函数 `cap()` |
| [`src/export-schema.ts`](src/export-schema.ts) | 生成 `spec/v0.1/schema.json`（Draft 2020-12）；加 `--check` 时只检查是否一致 |
| [`src/errors.ts`](src/errors.ts) | 10 种 `RpcErrorCode` 与 `AapError` 的序列化 |
| [`src/protocol.ts`](src/protocol.ts) | 标准方法的常量表 `AAP_METHODS`、`AapHandler` 接口、请求分发和 `AapClient` |
| [`src/reducer.ts`](src/reducer.ts) | 客户端纯函数：`applyWatchEvent`、`mergeTimelineSlice`、`applySlotWatchEvent`、`applySlotsWatchEvent`、`applySessionsWatchEvent`、`applyAgentsWatchEvent`、`resolveItemRenderKey` |
| [`src/engine.ts`](src/engine.ts) | 内存状态引擎 `AapSessionEngine`：快照裁剪、`seq` 分配、按时间线 `epoch` 隔离 `client_msg_id` 去重、子 Slot 交互冒泡、多订阅者广播 |
| [`src/transports/frames.ts`](src/transports/frames.ts) | 多路复用帧（`req / sub / cancel / res / ev / end`），以及慢消费者时按实体合并待发帧的发送队列 |
| [`src/transports/stdio.ts`](src/transports/stdio.ts) | NDJSON 标准输入输出传输（`serveStdio` / `connectStdio`） |
| [`src/transports/ws.ts`](src/transports/ws.ts) | WebSocket 传输（`serveWebSocket` / `connectWebSocket`） |
| [`src/transports/http-sse.ts`](src/transports/http-sse.ts) | HTTP POST + SSE 传输，SSE 定期发送 `: ping` 心跳（`serveHttpSse` / `connectHttpSse`） |
| [`src/meshcall.ts`](src/meshcall.ts) | MeshCall 服务定义与客户端，可通过 `MESHCALL_STRICT=1` 检查 |

## 构建与检查

```bash
yarn --cwd packages/aap-ts build
yarn --cwd packages/aap-ts check
yarn --cwd packages/aap-ts test
```

检查 `schema.json` 是否与源码一致，在仓库根目录运行 `yarn verify`。
