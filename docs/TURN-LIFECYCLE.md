# turn 生命周期契约

规范状态：运行时契约；模型会话说明包含必须遵守的摘要（`packages/hub/src/prompts.ts` 的 `TASK_LIFECYCLE_RULES`）。

本契约约束 Hub 的输入、执行与停止。会话层面的约定见[会话与待办清单](SESSIONS.md)。

## 1. 概念

- **task**：用户交给一个会话的工作。一个会话至多一个未结束的用户任务：没有时，用户说的话开一个；有时，话并入它。这一判定只在输入被接受时做一次（`Kernel.accept`），开 turn 时不再判定。任务只由用户发起，智能体之间不互相派发工作。
- **turn**：一次串行的模型执行及其输入，是 xSB 自己的概念。一个会话至多一个有效执行 turn。
- **run**：后端的一段执行，以 ACP v2 `state_update` 的 `running` 开始、`idle` 结束。ACP 里没有 turn；run 归哪个 turn 由 Hub 推断（见第 4 节）。

存储提交采用失败屏障：任一提交失败后，Hub 撤销执行入口并退出，下一次启动由事件流重建状态（[STORAGE.md](STORAGE.md)）。输入邮件消费与任务结局在会话流的同一次提交里。清空上下文将后端释放和 `cleared` 边界一起提交。项目移动保持会话 ID，以 `project_moved` 交接在新目录继续，已执行输入不重放。

## 2. 投递

| 会话状态 | 行为 |
| --- | --- |
| 空闲 | 开新 turn |
| 有 turn | 用户输入插入当前 turn（`LiveSession.steer`） |
| 有 turn，正在绑定或等待首条输入回执 | 并入当前 turn，暂存在 `held`，不提前投递 |
| 有 turn，但已请求停止 | 新输入排队；旧 turn 结算之后才能开启下一 turn |

插入回执之前，后续用户输入在当前 turn 里扣留，回执到达即接续发送，不等整个 turn 结束。上下文恢复期间收到的用户纠正并入首个模型请求，不能先执行旧指令再补交已知约束。

turn 正常结束时，内核用这段执行的记录隐式完成会话的任务；`task.pre_complete` 可判定为失败。turn 结束时仍有没发出的输入（被扣留，或后端以 -32800 明确未收），这些输入在下一 turn 发出，任务随之延续到那个 turn 结束（`TurnReport.continues`）。

## 3. 停止

用户停止针对会话的已接受工作快照：当前执行与未读输入。决定先持久化（`Delivery.userStop` → `Kernel.stopSession`），任务当即结束，未发给后端的输入记为未读丢弃，已发出的等它的回执；提交之后会话才丢弃本地副本、取消后端（`LiveSession.cancelUserWork`）。从任务列表停止未结束的任务（`Delivery.cancelTask`）等同于停止它的会话。用户停止不把旧未读输入恢复到下一 turn；停止之后新接受的用户输入属于新工作。

停止不关闭后端进程。ACP v2 的 `session/cancel` 只取消前台工作和尚未插入的 prompt，后端 `background` 列表里的工作继续运行。后端以 `stopReason: "cancelled"` 报告 idle，即表示被停止的前台已结束，下一 turn 直接在原进程、原后端会话上开始。会话最多等这个 idle 10 秒；后端不响应时才强制关闭进程，下一 turn 以交接开新的后端会话。

## 4. 归属：响应和请求属于哪个 turn

ACP 没有 turn 标识，Hub 用 ACP v2 提供的标识加上时序把后端消息归到 turn：

1. **run**：后端报 `running` 时开一个 run。若此刻当前 turn 的 prompt 已发出或已插入，该 run 属于这个 turn，否则是无主 run（`turnId: null`），之后插入的输入可从回执起认领它。run 在 `idle` 时结束；只有属于当前 turn 的 run 结束才结束该 turn。
2. **工具调用**：`tool_call` 在某个 run 中出现时，Hub 记下 `toolCallId → 该 run 的 turn`；终端经工具调用内容里的 `terminalId` 挂到同一来源。
3. **授权与表单请求**：ACP 请求带 `subject.toolCall.toolCallId`。按第 2 条查到的 turn 已结束或被停止时，请求直接取消，不会落到新 turn 上（`LiveSession.requestScope`）。后台列表里的项和无主 run 的请求归后端绑定（第 6 节）。答复只在 `LiveSession.answerable` 确认该归属仍然有效时回给后端，否则后端收到取消；授权、表单、URL 交互共用 `Requests`（`requests.ts`）的分发与取消。
4. **输入回执**：`session/prompt` 的响应与带 messageId 的 `user_message` 回显按 messageId 对应到具体输入，旧输入的迟到回执只结算旧输入。
5. **可选扩展**：后端若在 `_meta["dev.xsb/turn"]` 回显 turn id，Hub 按它精确对应；官方适配器不回显。

第 1 条依赖 ACP v2 的时序：取消后，后端先报完旧工作的最终状态，再报 `idle`。Hub 等到这个 idle 才开始下一个 turn。违反该时序、在 idle 之后才到达且不带 `toolCallId` 的输出，Hub 无法区分，会计入当时的 run。

每条后端输出附 `_meta["dev.xsb/run"] = { id, turnId, state }`；开始、认领与结束分别记 `xsb.run.started`、`xsb.run.claimed`、`xsb.run.ended` 并显示为 `session_info_update`。结束带 `stopReason` 和后端的 `_claude/origin`（如果有）。认领不改变早先输出的归属。无主输出不推进输入消费、不成为任务交付。`acp.pre_unowned_run` 是决策点（默认 `show`，扩展可改为 `stop`，否决或抛错按 fail-closed 请求后端取消）。

## 5. 输入回执、重启与上下文恢复

一份 ACP 插入回执结算整个 prompt 批次：涉及的台账、用户原文回显、run 认领及已满足条件的交接确认同笔提交，之后才通知、放行等待的输入。`execution` 投影按会话记录未闭合的 turn、run 及待回执输入。启动时先结算再开放连接：即使停止已清空 inbox、任务已取消，已发未确认的输入仍记 `insertion_uncertain`，任务保持取消。未闭合的执行记带原 ID 的 `xsb.turn.interrupted` / `xsb.run.interrupted`，不代表收到了后端 idle，不重建进程或重发输入。

迁移期间，斜杠命令原样发送；交接和待发送的前缀留给下一轮普通请求，命令执行期间的插话不拼作命令参数。若 A 的原生回显出现在前一个 run 的 idle 之后，旧 run 不能确认 A 的交接。Claude 已记录 A 的插入时，停止保留原消息回执；它不等同于交接已完成。未确认时可以再次携带历史，但不能因此重放用户指令。

xSB 以可观察的**插入回执**为边界：ACP `session/prompt` 确认插入，或带明确 messageId 的后端回显。写入 stdio、排入后端队列和出现 running 都不等于模型已经读取。“已插入”表示后端会话接收，不证明模型已经处理。

写入后端之前，Hub 先把“已提交给哪个后端会话”持久化到账本（`offered`）。此后只有三种结局：插入回执（inserted）；后端明确答复未插入（-32800，清除 `offered`）；turn 失败、连接断开或断电，记为 `insertion_uncertain`：原文和状态保留，所载任务按“插入未确认”失败，Hub 不自动重发，由用户核对结果。之后若出现真实插入证据，仍可升级为 inserted。

重启时（`Delivery.restart` → `Kernel.restart`，每个会话一次提交），后端已经收进对话的输入（inserted、inserted_unprocessed）原地结算，未结束的任务按“执行结果未知”失败，对话记录写一条说明。尚未确认的输入也不再交给会话：已发未确认的记 `insertion_uncertain`，历史原因 `uncertain`；未发的记丢弃，历史原因 `interrupted`。退出时用户选择不续跑的，未发输入的原因改为 `abandoned`，未结束的任务记为 `interrupted`（停止方用户）。中枢停止期间不开始任何 turn、不启动任何后端进程。

turn 因非取消原因失败时，同样不重放：已发出、未回执的输入记为 `insertion_uncertain`，对话记录写 `dev.xsb/discarded`（原因 `uncertain`），所载任务按“插入未确认”失败；没发出的输入记为丢弃。后端可能仍持有那份未回执的输入并在之后执行，而失败的 turn 没有等来对应的 idle，下一 turn 无法把这段执行和自己的区分开。所以此时 Hub 取消旧工作、撤销旧 bridge、关闭旧进程，下一 turn 在新进程用保存的 backendSessionId 恢复后端会话；恢复失败则写上下文未恢复边界，不从旧用户历史重建输入。停止和失败中，只有这种情况和停止超时会替换后端进程（上下文换新、清空上下文本来就开新的后端会话）。Hub 关闭后端进程时（`BackendBinding.retire`，发 `live.backend.detached`），该进程的后台工作随之从列表移除。

请求前缀（未声明 systemPrompt 时的常驻指令、交接）随请求发出，拿到插入回执才算用掉；请求未被收进时还给下一个请求。

跨后端迁移只在来源会话空闲时开始。Hub 将历史保存在事实日志的 `xsb.context.handoff` 引用中。待交接期间，每个新用户 turn 的首个请求带历史，同一 turn 的追加输入不重复携带。支持原生附加上下文的普通文本提问使用 `session/prompt` 的 `dev.xsb/native-handoff` 元数据；不支持时，历史作为同一请求中的普通文本出现在用户正文之前。输入回执只确认插入。Hub 只在两项证据齐备时写 `xsb.context.handoff_completed`：携带历史的请求 A 已确认插入，且与 A 关联的前台 run 明确报告 `idle(end_turn)`。两项可以乱序到达；记录包含历史引用、A 的消息 ID、Hub turn ID 和 run ID。已停止、所属 run 不明或缺少结束原因时不确认。同一 turn 的插话 B 不阻塞 A 的交接确认，B 的后续执行也不能代替 A 确认。此事件不表示 B 已获回答。此后不再携带。未完成时重启或替换后端保留历史，不重放旧用户输入；显式清空上下文则放弃交接。

上下文恢复是同一任务的有限尝试。未观察到执行的明确拒绝可以安全恢复；已有工具、权限请求或正常输出的输入不自动重放。

### 用户输入记录与送达状态

用户的每条输入在记录里恰好处于三态之一，只由插入回执推进，任何时候都不从记录中删除：

- **待送达**：中枢接收即写 `dev.xsb/accepted` 记录；`dev.xsb/input_delivery` 投影其等待/发送中状态及能否取消。
- **已送达**：插入回执后写 `user_message_chunk`，同一 id 取代待送达。模型收到的与原文不同时附 `dev.xsb/delivered`。
- **已终结**：写 `dev.xsb/discarded`，带原因（`stopped`、`failed`、`too_large`、`refused`、`expired`、`abandoned`、`uncertain`、`interrupted`）。

**不自动补交。** 失败、取消和重启后未确认输入都不重放，界面也不提供重新发送；用户需要时另发新消息。

**幂等。** messageId 由客户端生成。中枢按 id 去重：已插入就直接应答，在途就等待原来那一份的回执，已丢弃就返回该状态，从不投第二份。`_dev.xsb/messages/status` 按 id 返回账本状态。

## 6. 提问、授权与后台工作

Claude 和 Codex 的表单答复通过原 ACP 请求返回，Hub 校验问题、后端绑定和来源 turn。同一轮收到普通用户消息会关闭同步问题。Codex 主会话的异步表单可以保留到原轮正常结束之后；下一 turn 开始、停止、换绑、断线或重启使其失效。迟到的失效答复不得转作普通输入。见[向用户提问](ASK.md)。

**后台工作的授权与提问。** 后端列在 `background` 里的工具、终端，以及无主 run，发起的授权或表单请求不属于任何 turn，而属于后端绑定（`bridgeToken` + `backendSessionId`）。请求带 `_meta["dev.xsb/background"]`，问题卡标 `background: true`。新 turn 开始、turn 结束、用户停止、用户插话都不撤销它；换绑、断线、Hub 关闭或后端撤回才撤销。答复只回原 ACP 请求，不认领 turn。

**单项停止后台工作。** 用户可通过 `_dev.xsb/session-controls/cancel-background` 停止其中一项：Hub 复核该项仍在最新列表中且后端声明了 `capabilities.cancel`，再转为 `terminal/cancel`、`tool_call/cancel` 或子会话的 `session/cancel`。

桌面按 run ID 和当时的归属分段显示后端输出；回合外段和普通回复一样显示。收到 run 的 idle 后关闭该段的流式光标。

## 7. 实现与验证对应

| 规则 | 强制执行位置 | 验证 |
| --- | --- | --- |
| 投递与插入、一个会话一个任务 | `Kernel.accept`、`Delivery.fromUser`、`LiveSession.steer`、`enqueue` | `kernel.test.ts`、`turns.test.ts` |
| 用户停止快照 | `Delivery.userStop`、`cancelTask`、`Kernel.stopSession` | `stop.test.ts` |
| 停止保留后端进程与后台工作 | `LiveSession.end` | `turns.test.ts`、`elicitations.test.ts`、ACP 端到端 44 |
| 旧 turn 请求不落到新 turn | `LiveSession.requestScope`、`answerable`、`Requests.cancel` | `turns.test.ts`、`elicitations.test.ts` |
| 失败不重放、未回执记为插入未确认 | `LiveSession.end`（unanswered）、`Kernel.receipt` | `turns.test.ts` |
| 终态输入不复活、重启不重放 | `Kernel.settled`、`Kernel.restart`、`Delivery.restart` | `kernel.test.ts`、`turns.test.ts` |
| run 归属与回合外输出 | `LiveSession.startRun`、`onBackendUpdate`、`RunTracker`（`runs.ts`） | `turns.test.ts`、ACP 端到端 |
| 后台请求归属与单项停止 | `requestScope`、`answerable`、`cancelBackground` | `elicitations.test.ts` |

修改本契约时须同步 `TASK_LIFECYCLE_RULES` 与对应测试；文档和提示词不能替代运行时校验。
