# Hub 生命周期、事件与 ACP v2 能力

## 审查与边界

现有 `Hooks.decide` 在提交前同步决定，异常即否决；运行时也拒绝异步 decision handler，防止 Promise 被误当授权。`observe` 在提交后异步分发，不能参与授权，也不能延长模型 turn。保留这两个入口。原有 `settled()` 只保证事件已分发，不保证异步观察者完成；增加独立 `completed()`，仅用于测试或显式清理。观察者应幂等；有外部副作用的观察者可关闭自动重试。

session 是持久对话；turn 是 Hub 授权的一段串行执行；run 是后端 running 到 idle 的执行窗口；step 是可观察的工具调用。不能从文本或模型内部推理推断 step。无主 run 仍是回合外执行，不因此创建 turn。

## API 与事件

`Lifecycle` 统一构造不可变事件，提供 session opened/bound/unbound/closed/background_changed、turn started/ended、step started/ended。事件包含独立 eventId、时间、source（agentId、sessionId、backendSessionId、contextEpoch、turnId、可选 stepId）和 data。null turnId 明确表示无 turn 来源。生命周期观察事件不作为持久消息自动重放。`acp.*` 钩子保留为传输及既有消费者入口，不另建调度器。

钩子点分两处定义：内核的点在 [kernel.ts](../packages/hub/src/kernel.ts)（`KernelDecide` / `KernelObserve`，只涉及任务与消息），会话的点在 [lifecycle.ts](../packages/hub/src/lifecycle.ts)（`SessionDecide` / `SessionObserve`，涉及 ACP 与生命周期）。二者合成 `HubHooks`（`Hub.hooks`），同一个引擎、同一份审计。

## 钩子清单与触发时机

所有钩子都是给扩展的接口，没有处理者也保留。裁决点同步执行，在所述状态变化提交之前；处理者可改写载荷，否决或抛错即否决（fail-closed）。观察点在变化提交之后异步分发，不能否决。

### 裁决点

| 点 | 何时触发 | 载荷 | 否决的后果 |
| - | - | - | - |
| `task.pre_stop` | 任务将被停止之前：用户停止会话（`Kernel.stopSession`，只问该会话未结束的那个任务）；`Kernel.stop`：会话不在时取消任务、取消开任务的排队输入，以及中枢让任务失败（拒收、turn 失败、插入未确认） | `{ task, stopper }` | 任务保持原状；用户停止整体不生效，会话照常工作。重启结算不问 |
| `task.pre_complete` | turn 以 `end_turn` 结束、任务在运行且没有输入延续到下一轮时 | `{ task, result, verdict: "complete" }`；可改 `result`，或改 `verdict: "fail"` 并给 `why` | 任务不完结，保持运行，下一句话仍并入它 |
| `message.pre_deliver` | 用户的话被接受时（`Kernel.accept`）：消息已进收件箱、它开的任务已建，台账尚未记录 | `{ to, from, item }`（`item.kind`、`item.taskId` 表明是开任务还是并入） | 拒收：台账 `discarded_unseen`，离开收件箱，它开的任务以 `error` 结束，客户端的 prompt 以错误应答 |
| `message.pre_submit` | 紧接 `message.pre_deliver` 之后，生成交给会话的内容；上下文恢复后重新交出输入之前再问一次 | `{ to, from, item, prompt }`；可改写 `prompt`（收件箱与对话记录保留原文） | 同上拒收；恢复时该输入从 turn 中丢弃 |
| `acp.pre_unowned_run` | 后端报 `running`，而这段执行不属于任何 turn（无主 run） | `{ agentId, sessionId, run, action: "show" }`；可改 `action: "stop"` | 与 `stop` 相同：请求后端取消这段执行。不创建 turn 或任务 |

### 观察点

| 点 | 何时触发 | 载荷 |
| - | - | - |
| `task.created` | 用户的话开了新任务，接受事务提交后 | `Task`（`queued`） |
| `task.started` | 任务的输入写入后端之前（`Kernel.given`），任务转为 `running` | `Task` |
| `task.ended` | 任务结束（完结、失败、停止、中断），统一收口 `Kernel.end` 提交后 | `{ task, was }`：结束后的任务与之前的状态 |
| `task.changed` | 以上三者每一次，供显示用（`tasks/update`） | `Task` |
| `message.ledger` | 台账的每次变化：接受（`submitted`）、写入后端前（`offered`）、-32800（清除 `offered`）、插入回执、turn 结束（`inserted_unprocessed`）、撤回与拒收、重启结算 | `LedgerEntry`：`state`、`discardReason`、`taskId`、`offered` 等 |
| `session.opened` / `session.closed` | 会话登记时 / 中枢关闭或清理删除的会话时 | `LifecycleEvent`，data：`{ restored }` / `{ reason }` |
| `session.bound` | 后端会话绑定成功（恢复或新建） | data：`{ resumed }` |
| `session.unbound` | 后端绑定结束：进程退出或断开（`onBackendGone`），或中枢主动关闭进程（`BackendBinding.retire`：上下文换新、清空、turn 失败、恢复上下文、停止超时） | data：`{ reason }` |
| `session.background_changed` | 后端的后台列表变化 | data：`{ items }`，每项带来源 |
| `turn.started` | turn 建立时（绑定后端之前） | source 带新 turnId；data：`{ taskId }`，开这一轮的输入所属任务 |
| `turn.ended` | turn 结束、其结局（台账与任务）提交之后；中枢关闭中则不提交，直接发出 | data：`{ stopReason, failed, shutdown? }` |
| `step.started` / `step.ended` | 工具调用出现 / 完成、失败、取消，或随 idle、换绑、断开关闭 | data：标题 / 结局 |
| `acp.session_update` | 后端的每条更新，归属判定之后 | `{ agentId, sessionId, source, update }` |
| `acp.run_started` | 后端开始一段执行；插入回执认领无主 run 时以新的 turnId 再发一次 | `{ agentId, sessionId, run }` |
| `acp.run_ended` | 一段执行结束（idle，或换绑、清空、恢复、断开时强制结束） | `{ agentId, sessionId, run, stopReason, origin? }` |
| `acp.turn_changed` | 会话的工具上下文（当前 turn、是否接受工具）可能变化：turn 开始、结束、开始恢复，run 开始、认领、结束，用户停止提交 | `{ agentId, sessionId }`，读 `LiveSession.toolContext()` 取当前值 |
| `acp.session_renewed` | 后端会话被替换（上下文换新、换后端、恢复失败）或被清空：模型持有的内容没了。原生压缩不算 | `{ agentId, sessionId }` |

### 审查结论

- **合并**：`acp.turn_ended` 与 `turn.ended` 是同一时刻的同一件事，删去前者；载荷并入 `turn.ended` 的 data（`stopReason`、`failed`）。中枢关闭中的 turn 结束原来只发 `turn.ended`，现在两种情形都只发这一个。
- **合并**：`message.insertion_receipt`、`message.discarded`、`message.withdrawn` 都是 `message.ledger` 上同一次状态变化的另一种说法（回执即 `inserted` / `discarded_unseen` / `insertion_uncertain`，丢弃与撤回即 `discarded_unseen`），删去，统一由 `message.ledger` 报告。原来 `-32800` 清除 `offered` 不发事件，现在也发。
- **删除**：`message.routed` 是内核通知 Delivery 去投递的内部事件，现在 Delivery 直接调用；投递与否由 `message.pre_deliver` 裁决。该裁决不再选择 `turn` / `interject` 去向：并入运行中的 turn 还是自成一轮由会话状态决定，内核不知道 turn。
- **调整时机**：`session.unbound` 原来只在后端进程退出时发，中枢主动关闭进程（`BackendBinding.retire`）时漏发；现在都发并带原因。`acp.turn_changed` 原来在用户停止提交之前发，现在在提交之后、turn 真正标记为停止时发。`turn.started` 的载荷由 `taskIds` 数组改为单个 `taskId`。
- **保留**：`task.changed` 与 `task.created` / `task.started` / `task.ended` 有重叠，前者是给显示用的全量流，后三者是扩展挂接的生命周期节点（`task.ended` 还带结束前的状态）；`acp.session_renewed` 与 `session.bound` 不同时：前者在上下文边界写入时（清空时下一次绑定前就发），后者在后端会话绑定成功时。
- **默认处理者**：内核不再为 `acp.pre_unowned_run`、`message.pre_deliver` 注册默认处理者；没有处理者时载荷原样通过，即默认行为。
- **请求不设钩子点，也不由观察点驱动**：授权、表单、URL 交互（`requests.ts`）的撤销必须同步生效，观察点是提交后异步分发的，不能用来撤销，所以由会话在状态变化处直接调用 `Requests.cancel`，与相应观察点同一时刻：turn 建立时撤销旧 turn 的请求，先于 `turn.started`；turn 结束时撤销本轮请求（正常结束保留异步问题），先于 `turn.ended`；用户停止撤销本轮请求，先于 `acp.turn_changed`；换绑（`bind`，先于 `session.bound`）、进程退出（先于 `session.unbound`）、中枢关闭进程（`retireBackend` → `rotateBridge`，紧随 `session.unbound`）撤销该绑定的全部请求。前后顺序只在同一同步段内不同，观察者总是看到撤销之后的状态，无需调整。请求的打开与结算只通过 `agentChanged` 刷新客户端看到的状态（等你回答、后台提问、归档可否），不是扩展接口，不另加钩子点。

`source()` 在调用当下捕获来源；观察者收到的是当时的快照。step 结束、后台结果、URL 交互完成均不能重新激活来源 turn。

后端原生的后台工作可以在 turn 结束后继续或完成；它不属于任何 turn，不能取得新 turn。事件关联是因果信息，不是权限或取消边。用户停止经 `session/cancel` 只结束前台工作，后端进程和后台工作保留。

ACP tool_call 按 backend binding + toolCallId 关联 step。授权与表单请求按 toolCallId 所在 run 的 turn 归属：该 turn 已结束或被停止时直接取消；列入后台的工作和无主 run 的请求归后端绑定，可跨 turn 回答。idle 关闭未结束的前台 step；标准 state_update.background 独立维护后台 step，terminal_update/output_chunk 保留原来源并映射到工具详情，其迟到状态按首次工具调用的来源归属，不新建 turn。断开关闭所有 step。已知工具的迟到 tool_call_update 可以更新原记录，不能开启新 step 或获得新 turn 权限。session 绑定改变时清理能力缓存并隔离旧响应。

## ACP 能力接入

1. Claude、Codex 都通过 ACP v2 原生 form 提问，提交、跳过与取消通过原请求回传。Codex 主会话的异步表单可跨正常的前台结束边界保留。两个后端也可请求 URL 授权。URL 请求支持 session 或 request 作用域，保留不透明的 elicitationId，并在不同连接之间转换 requestId：request 作用域按 Hub 为哪个客户端请求发出了该后端请求精确对应（`Requests.forward`），并发时不会发给别的客户端。用户同意打开页面后，外部授权仍由相应服务完成。凭据不进入对话。[表单生命周期](ASK.md)
2. xSB 不发起后端登录，不消费 authMethods、不声明 terminal auth、不提供登录扩展或终端。用户自行完成后端与服务配置；ACP 返回的错误码、消息与数据保留原样，界面展示错误。
3. promptSuggestions 缓存为会话 UI 状态，点击只填入草稿。新输入/绑定变化清理旧建议；历史重放不复活建议。
4. commands.skill 保留协议输入兼容；桌面端不提供“命令与技能”下拉。只有后端声明 session.prompt.skill 才发送 skill block。无 inline 能力时只能一个 skill 且位于首位，Hub 动态上下文置于其后；技能发现与加载仍由 Agent 负责。命令目录、登录状态和事件 ID 不进入常驻 systemPrompt。

仅声明已实现的 client capability；Agent 的实际能力以握手和当前会话目录为准。新能力沿 Desktop → Hub → Backend 全链路传递。标准能力优先；不能等价替换的 AIR 能力保留在独立兼容边界，见下文。

## 验证

验证事件来源不可变、turn 结束不等待观察者、旧 turn 迟到的授权与表单请求被取消、停止保留后端进程、迟到回执不控制新 turn，以及 URL 请求取消/完成/连接关闭、能力协商、建议失效和 skill 排序。保留 turns、stop、kernel 与 ACP 端到端不变量测试。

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
