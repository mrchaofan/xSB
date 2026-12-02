# Hub 生命周期、事件与 ACP v2 能力

## 概念

session 是持久对话；turn 是 Hub 授权的一段串行执行；run 是后端 running 到 idle 的执行窗口；工具调用是后端在某个 run 里做的一步。不能从文本或模型内部推理推断工具调用。无主 run 仍是回合外执行，不因此创建 turn。

## 钩子

钩子是给扩展的接口，由中枢作为库提供，没有生产注册方也保留。只有两种：

| 种类 | 接口 | 时机 | 能做什么 |
| - | - | - | - |
| 裁决 | `hub.hooks.decider(点, handler)` | 追加事件之前，同步 | 改写载荷、否决；抛错即否决（fail-closed） |
| 观察 | `hub.on(事件类型前缀, handler)` | 事件追加进流之后，同步，在 `append` 返回之前 | 只读；不能否决，也不能延长 turn |

存储模型见 [STORAGE.md](STORAGE.md)：命令先过裁决点，再追加事件，投影折叠，最后分发给观察者。

### 观察：订阅事件流

`hub.on(prefix, handler)` 订阅类型以 `prefix` 开头的事件（`""` 即全部），返回退订函数。handler 收到 `{ event, stream, seq, ts }`：`event` 是当前结构的事件（已上抬），`stream` 是 `project` 或 `sessions/<sid>`，`seq` 和 `ts` 是这次提交的。底层是 `Projections.on`（`@xsb/store`）。

- **同步分发**：每次提交落盘、投影折叠之后，在 `append` 内部按提交顺序逐个分发。handler 读到的视图（`hub.state`）已经包含整个提交。handler 里再追加的事件，等当前事件分发给所有人之后再分发。
- **事务**：`State.atomic` 里说过的事件在事务结束时提交，观察者在此之前什么也收不到；一个事务写两个流时（附录 C），会话流先于 project 流分发。
- **出错隔离**：handler 抛错或返回的 Promise 被拒绝，只记日志；提交照常有效，其他观察者照常收到。不重试：要重试的观察者自己做，并自己保证幂等。
- **耗时工作自己推迟**：分发在写入路径上。中枢自己的订阅者：向客户端推送任务和台账（一次套接字写）；归档刷新（`refreshSoon`，已在微任务里做）；工具服务换新（`setImmediate`）。

事件类型和 `data` 见 [STORAGE.md 附录 A](STORAGE.md#附录-a事件类型)。原来单独定义的观察点都并入了事件流：

| 原观察点 | 现在订阅 | 说明 |
| - | - | - |
| `task.created` / `task.started` / `task.ended` | `xsb.task.created` / `xsb.task.started` / `xsb.task.ended` | 完整任务从 `hub.state.tasks` 读，分发时已是提交后的状态 |
| `task.changed` | `xsb.task.` | 前缀订阅即“任务的每次变化” |
| `message.ledger` | `xsb.ledger.marked` | `data.entry` 即台账条目 |
| `turn.started` / `turn.ended` | `xsb.turn.started` / `xsb.turn.ended` | 中枢停止中被切断的 turn 不记 `xsb.turn.ended`，也就不再通知；重启结算见 `xsb.task.ended`、`xsb.ledger.marked` |
| `session.opened` / `session.closed` | `xsb.session.created` / `xsb.session.deleted`（project 流） | 中枢启动时恢复的会话和关闭中枢不再通知：扩展在中枢构造后注册，直接读 `hub.state.sessions` |
| `session.bound` | `xsb.backend.bound` | 每次新建或恢复后端会话都写，`resumed` 区分 |
| `acp.session_update` | `acp.update` | 记录下来的后端更新，`_meta["dev.xsb/run"]` 是中枢归属的 run。中枢自己记的（用户消息回显、`state_update`）对应 `xsb.input.*`、`xsb.run.*` |
| `acp.run_started` / `acp.run_ended` | `xsb.run.started` / `xsb.run.ended` | 认领另记 `xsb.run.claimed`；启动时结算未闭合的 run 另记 `xsb.run.interrupted`。要观察全部边界，订阅 `xsb.run.` |
| `acp.session_renewed` | `xsb.context.boundary`（`boundary.kind` 不是 `compacted`） | 模型持有的内容没了 |
| `step.started` / `step.ended` | `acp.update` 的 `tool_call` / `tool_call_update`，`xsb.run.ended`，`live.backend.detached`，`live.background.changed` | 工具调用的开始与结局本来就在流里，带所属 run 与 turn；随 idle 结束的前台工具调用即 `xsb.run.ended`，随进程结束的即 `live.backend.detached`，离开后台列表即 `live.background.changed` |

### 非持久事件 `live.*`

下面三种是运行中进程的事实，中枢重启后就不成立，不写进流；它们也经 `hub.on` 分发，`seq` 为 0，在引起它们的那次提交之后分发（`State.publish`）。

| 类型 | data | 何时 | 为什么不落盘 |
| - | - | - | - |
| `live.turn.changed` | `turnId`、`active` | 会话的当前 turn 或是否接受工具可能变了：turn 开始、结束、开始恢复，run 开始、认领、结束，用户停止 | 工具上下文（`LiveSession.toolContext`，经 `ToolContext.changed` 推给工具服务）是内存状态；用户停止和开始恢复本身不是 turn 事件 |
| `live.background.changed` | `items`：后端的后台列表，每项带来源（`source.turnId`） | 后端报告的后台列表变化 | 列表属于后端进程，进程结束即清空 |
| `live.backend.detached` | `reason` | 后端进程退出或断开（`onBackendGone`），或中枢主动关闭进程（`BackendBinding.retire`：上下文换新、清空、turn 失败、停止超时） | 后端会话仍在、可以恢复；放开后端会话另有 `xsb.backend.released` |

### 裁决点

裁决点同步执行，在所述事件追加之前；处理者可改写载荷，否决或抛错即否决，返回 Promise 也算否决。否决记入 `run/audit.jsonl`。

| 点 | 何时触发 | 载荷 | 否决的后果 |
| - | - | - | - |
| `task.pre_stop` | 用户将停止任务、`xsb.task.ended` 追加之前：停止会话（`Kernel.stopSession`，只问该会话未结束的那个任务）；`Kernel.stop`：会话不在时取消任务、取消开任务的排队输入。只问用户的停止：中枢判定的失败（拒收、turn 失败、插入未确认）和重启结算直接结束任务，不问 | `{ task }`（停止方总是用户） | 任务保持原状；用户停止整体不生效，会话照常工作 |
| `task.pre_complete` | turn 以 `end_turn` 结束、任务在运行且没有输入延续到下一轮时；与 `xsb.turn.ended` 同一事务，提交之前 | `{ task, result, verdict: "complete" }`；可改 `result`，或改 `verdict: "fail"` 并给 `why` | 任务不完结，保持运行，下一句话仍并入它 |
| `message.pre_submit` | 生成交给会话的内容。首次在用户的话被接受时（`Kernel.accept`）：事务里已说了 `xsb.task.created`（开任务时）、`xsb.inbox.added` 和台账 `submitted`，尚未提交；上下文恢复后重新交出输入之前再问一次 | `{ to, item, prompt, again }`（`item.kind`、`item.taskId` 表明是开任务还是并入；`again`：首次为 `false`，恢复后重新交出为 `true`）；可改写 `prompt`（收件箱与对话记录保留原文） | 拒收：同一次提交里台账 `discarded_unseen`、离开收件箱、它开的任务以 `error` 结束；首次时客户端的 prompt 以错误应答，恢复时该输入从 turn 中丢弃 |
| `acp.pre_unowned_run` | 后端报 `running`，而这段执行不属于任何 turn（无主 run），`xsb.run.started` 追加之前 | `{ agentId, sessionId, run, action: "show" }`；可改 `action: "stop"` | 与 `stop` 相同：请求后端取消这段执行。`xsb.run.started` 照写（执行确实开始了），不创建 turn 或任务 |

### 审查结论

- **裁决点都在追加之前**：内核的三个点都在 `State.atomic` 里、事件提交之前；`acp.pre_unowned_run` 在 `xsb.run.started` 之前。
- **`message.pre_submit` 的首次时机仍合理**：它看到的任务和收件箱是事务里已说、未提交的视图，处理者可以读 `hub.state.tasks` 拿到新任务。否决时，开任务、拒收、任务结束合成一次提交，观察者看到的是同一个 `seq` 上的“建了又拒”，不会先收到一个之后才失败的任务。
- **`task.pre_stop` 只问用户的停止**：中枢判定的失败不是可以商量的停止，否决它只会让任务卡在 `queued` 或 `running`，所以直接结束。
- **`task.pre_complete` 的载荷不变**：`result` 来自 `transcript` 投影，此时 turn 的输出已提交。
- **`acp.pre_unowned_run` 不能阻止记录**：执行已经在后端开始，记录 `xsb.run.started` 是事实；`stop` 只决定是否取消它。载荷里的 `run` 是副本，改它不影响记录。
- **请求不设钩子点，也不由观察驱动**：授权、表单、URL 交互（`requests.ts`）的撤销必须在状态变化的同一同步段里生效，所以由会话在状态变化处直接调用 `Requests.cancel`：turn 建立时撤销旧 turn 的请求，先于 `xsb.turn.started`；turn 结束时撤销本轮请求（正常结束保留异步问题），先于 `xsb.turn.ended`；用户停止撤销本轮请求，先于 `live.turn.changed`；换绑（先于 `xsb.backend.bound`）、进程退出和中枢关闭进程（`BackendBinding.retire` → `rotateBridge`）撤销该绑定的全部请求，都先于 `live.backend.detached`。观察者总是看到撤销之后的状态。请求的打开与结算只通过 `agentChanged` 刷新客户端看到的状态，不是扩展接口。
- **审计**：`run/audit.jsonl` 只记否决。原来还抄一份任务、台账、turn 结束和上下文换新，现在这些都在流里，删去。

后端原生的后台工作可以在 turn 结束后继续或完成；它不属于任何 turn，不能取得新 turn。事件关联是因果信息，不是权限或取消边。用户停止经 `session/cancel` 只结束前台工作，后端进程和后台工作保留。

ACP tool_call 按 backend binding + toolCallId 关联所属 run。授权与表单请求按 toolCallId 所在 run 的 turn 归属：该 turn 已结束或被停止时直接取消；列入后台的工作和无主 run 的请求归后端绑定，可跨 turn 回答。标准 state_update.background 独立维护后台列表，terminal_update/output_chunk 保留原来源并映射到工具详情，其迟到状态按首次工具调用的来源归属，不新建 turn。已知工具的迟到 tool_call_update 可以更新原记录，不能获得新 turn 权限。session 绑定改变时清理能力缓存并隔离旧响应。

## ACP 能力接入

1. Claude、Codex 都通过 ACP v2 原生 form 提问，提交、跳过与取消通过原请求回传。Codex 主会话的异步表单可跨正常的前台结束边界保留。两个后端也可请求 URL 授权。URL 请求支持 session 或 request 作用域，保留不透明的 elicitationId，并在不同连接之间转换 requestId：request 作用域按 Hub 为哪个客户端请求发出了该后端请求精确对应（`Requests.forward`），并发时不会发给别的客户端。用户同意打开页面后，外部授权仍由相应服务完成。凭据不进入对话。[表单生命周期](ASK.md)
2. xSB 不发起后端登录，不消费 authMethods、不声明 terminal auth、不提供登录扩展或终端。用户自行完成后端与服务配置；ACP 返回的错误码、消息与数据保留原样，界面展示错误。
3. promptSuggestions 缓存为会话 UI 状态，点击只填入草稿。新输入/绑定变化清理旧建议；历史重放不复活建议。
4. commands.skill 保留协议输入兼容；桌面端不提供“命令与技能”下拉。只有后端声明 session.prompt.skill 才发送 skill block。无 inline 能力时只能一个 skill 且位于首位，Hub 动态上下文置于其后；技能发现与加载仍由 Agent 负责。命令目录、登录状态和事件 ID 不进入常驻 systemPrompt。

仅声明已实现的 client capability；Agent 的实际能力以握手和当前会话目录为准。新能力沿 Desktop → Hub → Backend 全链路传递。标准能力优先；不能等价替换的 AIR 能力保留在独立兼容边界，见下文。

## 验证

验证观察者在提交后、`append` 返回前收到事件且视图已含整个提交、出错的观察者不影响写入和其他观察者、`live.*` 事件在引起它的提交之后且不落盘（lifecycle、kernel 测试）；旧 turn 迟到的授权与表单请求被取消、停止保留后端进程、迟到回执不控制新 turn、后台工具调用按原 turn 归属，以及 URL 请求取消/完成/连接关闭、能力协商、建议失效和 skill 排序。保留 turns、stop、kernel 与 ACP 端到端不变量测试。

## AIR 替代评估（Claude ACP 0.112.0 / Codex ACP 2.12.0）

| 能力 | 标准替代与处理 |
| --- | --- |
| 后续建议 | Claude 已实现标准 prompt_suggestions_update；Codex 仍以 AIR 客户端标记启用生成，并发送 _meta.promptSuggestions。保留 Codex AIR 握手与解析，转换为统一 PromptSuggestion；收到标准格式后优先标准，避免重复。 |
| 单选、多选、自定义输入 | 桌面端根据原生 form schema 展示题目和选项。支持 Claude 的自定义答案字段、Codex 的附注字段以及 AIR customAnswer 元数据。 |
| 运行状态、标题、用量、压缩 | 使用标准 state_update、session_info_update、usage_update、compaction_update；未知 AIR 元数据继续透传。 |
| 技能命令 | 标准 commands.skill + prompt.skill；Agent 未声明时不伪造支持。原生普通 command 仍可用。 |
| 执行中插入 | 已核对官方 Claude ACP 0.112.0 与 Codex ACP 2.12.0：标准 session/prompt 优先尝试插入普通输入。Hub 删除 _session/steering 调用；权限/提问回调及控制命令仍可能延后。 |
| preview、细粒度 diff/phase、计划增量 | 标准尚不覆盖全部结构；保留原始元数据，不声明未实现的 AIR 消费能力。 |
| session rewind/index/goal/subagent 特殊控制 | 不因建议功能声明这些能力。Hub 的会话账本不由 AIR 接管。 |

Codex 的 AIR 判断会因 _meta.jetbrains.air 对象存在启用若干基础元数据；并非真正逐功能开关。因此仅声明 version:1、capabilities:[]，不认领额外可选能力，仍使用 xsb 客户端身份。后端配置 airCompatibility:false 可完全关闭；其他后端默认关闭，确有需要可显式开启。前缀不注入这些能力、建议或登录状态。升级适配器时重新审查此兼容边界。

## 标准 prompt 与插话

ACP v2 只有统一的 session/prompt，未定义强制加入当前执行或下一 turn 的标准字段。消息插入对话不等于 LM 已处理。用户输入在 Hub 中并入当前逻辑 turn。锁定的官方适配器以标准 prompt 优先尝试插入当前执行，无法插入或需要独立执行的输入仍按回执与 running/idle 结算；Hub 不再使用 _session/steering。不要以返回 messageId、running 状态或写入管道替代输入的真实归属与消费校验。

核对依据：[Claude 0.112.0 会话](https://github.com/agentclientprotocol/claude-agent-acp/blob/v0.112.0/src/v2/session.ts)、[Claude 优先级规则](https://github.com/agentclientprotocol/claude-agent-acp/blob/v0.112.0/src/steering-priority.ts)、[Codex 2.12.0 promptV2](https://github.com/agentclientprotocol/codex-acp/blob/v2.12.0/src/CodexAcpServer.ts)。版本已精确锁定，适配器升级时重新核对普通输入优先插入的实现。匿名回显不按 FIFO 认领，保存原生插入标记，等待原请求响应关联；消息与交接的派生历史按插入位置整理，保留先于响应到达的输出。
