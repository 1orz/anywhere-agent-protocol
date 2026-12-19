# 设计说明

**Anywhere Agent Protocol（AAP）** 是一个把 Agent 运行时和客户端分开的会话协议，面向会话需要跨进程、跨设备访问的场景。

本文说明 AAP 想解决的问题、整体分层、几个主要机制的设计理由，以及它与 **ACP（Agent Client Protocol v1 / v2）** 的区别和桥接方式。

---

## 1. 要解决的问题

如果 Agent 只作为某个编辑器窗口的子进程运行，类似 LSP 的双向 JSON-RPC 加上逐 token 的增量流就够用了。但当同一个会话要同时被桌面端、Web、手机、CLI 或自动化脚本访问时，会遇到下面几个问题：

1. **会话比连接活得久**：用户在工作站上启动一个要跑几十分钟的任务，然后可能关掉窗口、切换网络，或改用手机查看和审批。会话状态和待处理的审批不能依附于某一条连接。
2. **慢网络与长历史**：按 token 增量推送时，客户端必须按顺序拼接每一个分片，网络慢时只能排队等待；历史很长的会话如果靠重放事件来恢复，打开时间会随对话长度增长。
3. **多端同时操作**：桌面端和手机端同时订阅一个会话，后台还在不断更新用量等指标时，审批、改配置这些操作需要有明确的并发语义，而不是让客户端自己加锁。
4. **不同 Agent 的能力差异**：Codex、Claude Code 和各种自定义 Agent 的模型选项、斜杠命令、子代理、计划审阅流程都不一样。客户端最好能通过统一的数据结构来呈现这些能力，而不是按 Agent 名称写分支。

---

## 2. 分层

AAP 把一次会话分成四层：

```mermaid
flowchart TB
  Clients["客户端<br/>桌面 · Web · iOS / Android · CLI · 编排器"]

  subgraph Protocol["AAP 协议与会话引擎（aap/0.1）"]
    Models["Agents & Context · Session & CapabilityState · Snapshot & Timeline<br/>Selections · Commands · Interactions · Slots"]
  end

  subgraph Transports["传输层"]
    BuiltIn["内置传输<br/>stdio (NDJSON) · WebSocket · HTTP + SSE"]
    Mesh["MeshCall<br/>aap.v1.Agents / aap.v1.Sessions · 按实例路由 · Noise_IK 加密"]
  end

  subgraph Runtimes["Agent 运行时与适配器"]
    Native["原生实现 AAP 的 Agent"]
    Direct["原生协议适配器<br/>Claude Code（Agent SDK）· Codex（app-server）· Antigravity（Connect RPC + Sidecar）"]
    AcpBridge["ACP 适配器<br/>@anywhere-labs/aap-adapter-acp（ACP v2 / v1）"]
  end

  Clients <--> Protocol
  Protocol <--> BuiltIn
  Protocol <--> Mesh
  BuiltIn <--> Runtimes
  Mesh <--> Runtimes
```

---

## 3. 主要机制

### 3.1 快照优先与整项更新

- **问题**：逐 token 增量流要求通道按顺序、不丢失地交付每个分片，客户端也要维护拼接逻辑；网络慢时，积压的分片会拖慢后面所有更新。
- **做法**：
  - 所有 `watch*` 订阅的第一帧都是当前的完整快照（如 `Snapshot`），这样"先查询再订阅"之间不会漏掉更新；
  - 之后的 `turn_upsert`、`item_upsert`、`slot_summary_upsert` 等事件都携带该实体的完整当前状态，客户端归约函数（`applyWatchEvent`）按 `id` 覆盖、按 `seq` 排序即可；
  - 当连接出现写背压时，服务端可以合并同一实体的待发更新，并按保留帧的原始顺序发送。快照和删除事件划定合并范围。
- **效果**：重复应用同一事件不会改变结果；重连或新加入的设备从第一帧就能拿到最新状态；慢客户端恢复后直接看到最新内容，服务端为每个订阅缓存的帧数也有上限。

### 3.2 `epoch` + `seq` 时间线与三类标识

- **问题**：长会话的首屏只能加载最近的一部分；另外，很多 Agent 在流式输出期间还没有持久化的消息 ID，要等落盘后才确定——如果这时更换渲染主键，前端列表会重建组件、滚动位置也会跳。
- **做法**：
  - 时间线用 `epoch` 加 `(turn.seq, item.seq)` 排序。`Snapshot` 只返回最近 `max_turns` 轮，更早的历史用 `sessions.get_timeline({ before_turn_seq, max_turns })` 分页获取；`rewind` 截断历史时切换到新的 `epoch`；
  - 标识分为三类：**`id`** 是同一 `epoch` 内不变的主键，用于渲染和协议调用；**`stable_id`** 是跨重启的持久 ID，可以在流式结束后通过 `item_upsert` 补上；**`client_msg_id`** 是发送端的幂等键，也用于把本地先显示的消息和服务端条目对应起来。
- **效果**：首屏快照和每次翻页的大小只取决于 `max_turns`，与历史总长度无关；本地先显示的消息能平滑过渡为正式条目；补填持久 ID 不会导致组件重建。

### 3.3 交互作为状态

- **问题**：在 LSP / ACP 这类双向 JSON-RPC 中，权限请求是 Agent 对某一条客户端连接发起的阻塞调用。连接一断，或用户换到手机上，这个请求就没人能处理了。多端同时在线时，一次性审批和常驻的控制项也需要明确的并发规则。
- **做法**：
  - 工具审批、澄清提问、计划审阅、OAuth 登录和常驻控制项（如 Goal 控制栏）都表示为 `Snapshot.interactions` 中的条目，用 `button`、`text_input`、`form`、`open_url` 四种动作描述，任何客户端都可以通过 `sessions.interact` 响应；
  - 一次性审批每次都分配新的 `interaction.id`，第一个有效响应会关闭它，之后到达的响应收到 `interaction_closed`；常驻控制项则按"设置为目标状态"的方式更新，重复提交结果相同。
- **效果**：新连接或重连的客户端随时能看到并处理待决的审批；多台设备同时操作时，不需要额外的锁或版本号重试，结果也是确定的。

### 3.4 Slot 与交互冒泡

- **问题**：编码 Agent 经常同时派出多个子代理、维护很长的计划、输出大量日志。如果都放进主快照，首屏会变慢，折叠起来的子代理里出现的审批也容易被忽略。
- **做法**：二级内容分为 `timeline`、`document`、`checklist`、`log` 四种 `Slot`。主快照只带 `SlotSummary`，用户展开时再调用 `get_slot` / `watch_slot`。子 Slot 中出现 `blocking: true` 的 `Interaction` 时，它会带着 `slot_id` 出现在父会话的 `Snapshot.interactions` 中，对应的 Slot 摘要状态变为 `"waiting_interaction"`。
- **效果**：主会话加载保持轻量，用户在主界面就能处理所有子代理的审批和提问。

### 3.5 能力、配置项、命令与新建前预取

- **问题**：哪些操作可用会随会话状态（空闲或运行中）和所选模型（是否支持图片输入、有哪些推理档位）变化；用户在新建会话、选好项目目录时，也希望马上看到这个项目的命令和模型选项。
- **做法**：
  - 新建会话前，用无状态的 `agents.inspect_context({ cwd, draft_selections })` 获取目录相关的信息；
  - 服务端为每个操作计算 `CapabilityState { supported, available, reason }`；
  - `Selections` 把控件形态（`single / multi / toggle`）和语义角色（`model / mode / permission / effort ...`）分开描述，`set_selections` 后由服务端重新计算相互依赖的选项；
  - `Commands` 用 `execution: "turn"`（作为一轮对话发送）和 `"action"`（通过 `run_command` 立即执行）区分两种执行方式。
- **效果**：客户端界面由服务端下发的数据驱动，接入新 Agent 或模型增加新特性时，客户端通常不需要改代码。

---

## 4. 与 ACP（v1 / v2）的对比

[Agent Client Protocol（ACP）](https://agentclientprotocol.com) 是编辑器与本地 Agent 子进程之间的互操作协议。AAP 面向的是跨进程、多客户端的场景，因此在几个地方做了不同选择，并通过 [`@anywhere-labs/aap-adapter-acp`](../adapters/acp/README.md) 接入 ACP v2 和 v1 的 Agent：

| 方面 | ACP（v1 与 v2） | AAP（v0.1） | 适配器的处理方式 |
| --- | --- | --- | --- |
| **通信方向** | 双向 JSON-RPC，包含 Agent 向客户端发起的阻塞请求 | 只由客户端发起（一元调用 + 服务端流） | 适配器在本地挂起 ACP 的反向请求，转换为 AAP `Interaction`，收到 `interact` 后再回复 ACP |
| **连接与发现** | 每条连接先做 `initialize` 握手 | 无状态的 `agents.get_agents` / `inspect_context`，以及 `watch_agents` | 启动时先尝试 ACP v2，对端为 v1 时改用 v1 驱动 |
| **流式输出与恢复** | `agent_message_chunk` 等增量更新；恢复历史需要重放 | 首帧 `Snapshot` + 按 `id` 整项替换的 `item_upsert` | 在内存中合并增量分片，对外输出完整条目 |
| **时间线与分页** | 重放全部事件 | `epoch` + `(turn.seq, item.seq)`，用 `get_timeline` 分页 | 把重放结果存入 `AapSessionEngine`，对外提供尾部快照和分页 |
| **条目标识** | 单一消息 ID | `id` + `stable_id` + `client_msg_id` | ACP 提供 `messageId` 时补填到 `stable_id`，`item.id` 保持不变 |
| **配置与命令** | `configOptions` / 旧版 `modes`；命令列表在会话内推送 | `Selections`（服务端重算依赖）+ 区分 `turn / action` 的 `Commands` + 新建前预取 | 把 `configOptions` 和旧版 `modes` 映射为 `Selections`，同时映射可用的斜杠命令 |
| **子代理与计划** | 子代理通知与计划步骤更新 | 四种 `Slot` + 子 Slot 审批冒泡 | 把 ACP 的计划更新映射为 `checklist` / `document` Slot，子代理映射为 `timeline` Slot |
| **文件与媒体** | 可以在消息中内联 Base64 图片 | 传递宿主机上的文件路径 `path` 与元数据 | 客户端传 `path`，适配器在同一台机器上读取文件，再转换为 ACP 需要的内容块 |

---

## 5. 延伸阅读

- [AAP 协议规范 v0.1](../spec/v0.1/protocol.md)
- [不变量 v0.1](../spec/v0.1/invariants.md)
- [传输绑定 v0.1](../spec/v0.1/transports.md)
- [SDK 使用指南](guide.md)
