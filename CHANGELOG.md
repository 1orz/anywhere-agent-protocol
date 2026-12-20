# 更新日志

## 未发布

- Claude Code 对话的标题固定使用首条提示词，不会再随每轮对话变成最后一条提示词；用 `/rename` 设置的名字和 AI 生成的标题仍然优先。所有适配器改用同一套标题规则：明确起的名字始终优先且不再被截断，从对话内容得到的标题显示后不再变化。（[#34](https://github.com/anywhere-labs/anywhere-agent-protocol/pull/34)）

- Codex 分叉对话保留原有消息，子代理的审批和提问只发给所属对话，已跳过的问题不会在分叉中再次弹出。（[#29](https://github.com/anywhere-labs/anywhere-agent-protocol/pull/29)）

- Claude Code 新对话会沿用本机和项目的模型与思考设置，同时更改多项设置时会先检查所有选项。回退对话需要至少保留一轮，无法回退时不会先改动文件。（[#27](https://github.com/anywhere-labs/anywhere-agent-protocol/pull/27)）
- Pi 的思考等级会随模型变化。首次发送、后台重启或回退到空对话后，已选的模型、思考等级和自动压缩设置仍然有效，用量只统计当前分支。（[#27](https://github.com/anywhere-labs/anywhere-agent-protocol/pull/27)）
- ACP 历史对话的设置不会再改变新对话的默认选项。修复创建时因配置延迟、选项已禁用或重复设置相同值而失败的问题。（[#27](https://github.com/anywhere-labs/anywhere-agent-protocol/pull/27)）
- 重置时间线后，重试发送不会再返回已回退消息的旧结果。（[#27](https://github.com/anywhere-labs/anywhere-agent-protocol/pull/27)）

- Codex 可通过实验性本机代理接入桌面端正在运行的对话，跟随输出、追加指令和处理审批。断线重连后可继续查看对话。修复停止后因迟到的工具结果而无法继续发送的问题，子代理也能恢复。新建对话会保留计划模式并按配置选择模型和思考强度，继续历史对话不会自动提高权限。回退到空对话会清除旧用量和子代理记录。桌面新对话和子代理输出可实时查看，排队的纯文本消息可以修改，队列顺序也可以调整。支持技能、代码审查、计划模式、桌面队列同步、子代理控制、后台终端管理、目标管理和回退对话历史，回退不会更改文件。其他客户端占用的对话仍可只读查看。子代理执行或等待审批时后台保持运行。提前发送队列消息时遇到原轮次结束，消息可在新轮次继续发送。（[#25](https://github.com/anywhere-labs/anywhere-agent-protocol/pull/25)）

- 宿主可以为 Codex 新对话开启首轮自动命名。生成标题会额外调用一次模型，并保留手动指定的名字。首轮极快返回时也能正确处理完成事件。（[046f32f1](https://github.com/anywhere-labs/anywhere-agent-protocol/commit/046f32f1d76c2d1347006b808f5e0144252d50e1)）
- Codex 压缩完成后会立即报告完成状态，即使当前任务还在继续。（[3bccf0b7](https://github.com/anywhere-labs/anywhere-agent-protocol/commit/3bccf0b7bc854bfc1db3a339ad6c70cff23cf1d2)）
- Codex 支持非阻塞提问，任务完成或重新打开对话后仍可补答。已处理的提问可以通过宿主保存的记录去重。（[476d0b4d](https://github.com/anywhere-labs/anywhere-agent-protocol/commit/476d0b4d139999b854d48ff8d0b0e180a731a381)）
- ACP、Antigravity、Claude Code 和 Codex 可以显示表单与外部授权请求，并在授权完成后关闭提示。（[#2](https://github.com/anywhere-labs/anywhere-agent-protocol/pull/2)）
- Antigravity 改用原生后台。桌面关闭时可独立对话，启用插件后可接续桌面新增的轮次、回答提问和处理审批。可使用斜杠命令和技能、查看计划和用量、控制子代理、从指定轮次分叉或回退，并在有文件预览时同时恢复文件。打开 Agent 列表不会启动后台。纯图片对话也可分叉或回退，多轮编辑的文件恢复点会在重开时显示。仅安装 CLI 时使用 Hub。桌面新对话、归档和文本队列可自动同步。可以切换思考等级、查看模型额度、发送多媒体附件和恢复图片历史。宿主可选用原有 ACP 接口。原生模式可以单独设置每个对话的权限，也可沿用宿主设置。新建页会保留默认模型、思考等级和可用的权限选项。回退后保留尚未发送的模型选择，至少两轮对话后才能回退。修复模型分组后剩余额度消失、连续编辑时重复显示文件差异，以及部分 Linux 环境无法启动后台的问题。（[#26](https://github.com/anywhere-labs/anywhere-agent-protocol/pull/26)）
- Antigravity 历史对话打开更快，宿主可以为新对话选择 CLI 或桌面端的数据目录。（[#3](https://github.com/anywhere-labs/anywhere-agent-protocol/pull/3)、[#4](https://github.com/anywhere-labs/anywhere-agent-protocol/pull/4)）
- 客户端可以按需加载命令、单独订阅槽位摘要，并在清单里区分失败和跳过的步骤。（[#5](https://github.com/anywhere-labs/anywhere-agent-protocol/pull/5)、[#6](https://github.com/anywhere-labs/anywhere-agent-protocol/pull/6)）
- 只读查看 Codex 历史对话时，侧边栏会保留原有的活跃时间排序。（[#7](https://github.com/anywhere-labs/anywhere-agent-protocol/pull/7)）
