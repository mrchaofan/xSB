# 内核：Kernel 与 Hooks

这篇说明中枢里与后端无关的一层（Kernel）：用户任务、收件箱、台账和停止，横切行为以 Hook 实现，副作用由 Effector 执行；全链路说 ACP v2。读者是改中枢代码的人。turn 的规则见 [TURN-LIFECYCLE.md](TURN-LIFECYCLE.md)，整体设计见 [DESIGN.md](DESIGN.md)。

## 1. 分层

```
acp-server.ts（客户端：CLI、桌面端、编辑器）
        │
        ▼
┌──────────── Kernel（kernel.ts）与后端无关 ──────────────┐
│ 用户任务：创建、开始、隐式完结、停止，统一收口（finish）     │
│ 收件箱与唯一的投递管线、台账（ledger.ts）、内置策略          │
│ Hooks（hooks.ts）：裁决链 + 观察者                        │
└───────────────┬─────────────────────────────────────────┘
                │ 观察者（异步扇出）
   ┌────────────┼──────────────┐
   ▼            ▼              ▼
Delivery      Audit         UserFeed
(delivery.ts) (audit.ts)    (hub.ts)
   │
   ▼
LiveSession（session.ts）──ACP v2──▶ Backend（backend.ts）──▶ claude-agent-acp / codex-acp / @xsb/adapter
```

- **Kernel 只操作抽象对象**：主体（`Principal`：用户或中枢）、任务、消息、事件。它不引用 ACP、会话、后端或客户端；它要知道的会话状态（Agent 是否存在、是否在忙、当前 turn 及其任务）由 Effector 通过 `Recipient` 接口回答。[test/kernel.test.ts](../packages/hub/test/kernel.test.ts) 不起任何进程就能测它。
- **一切副作用走 Effector**：调用 ACP、推送客户端、写审计，都是挂在 Hook 上的动作。Kernel 决定"发生了什么"，Hook 和 Effector 决定"因此做什么"。
- **中枢只有用户的任务**：智能体之间不派发工作。用户在会话里说的话是写给该会话的消息，第一句成为该会话的用户任务。
- **后端无感知**：后端看到的始终是标准的 ACP v2 会话；排队、投递裁决、撤回都在中枢里，被撤回的消息对它从未存在过。

## 2. ACP v2

claude-agent-acp 和 codex-acp 都实现了 ACP v2 草案（`@agentclientprotocol/sdk/experimental/v2`），`initialize` 请求版本 2 即协商到 v2。中枢对后端和客户端都只说 v2。用到的 v2 语义：

| v2 | 中枢怎么用 |
| - | - |
| `session/prompt` 在消息**插入**会话时以 `{ messageId }` 应答，不等工作做完 | 插入回执，台账的 `inserted`；对客户端同样如此 |
| 工作中再发 `session/prompt`：后端优先插入当前工作，或扣住到合适时机 | 用户插话不需要扩展，也不打断工具调用 |
| `session/cancel`：只停下前台工作；没插入的 prompt 以 -32800 应答 | 台账的 `discarded_unseen`；后台工作和后端进程保留 |
| `state_update`：`running` / `requires_action` / `idle`（带 `stopReason`） | run 的边界；turn 结束与隐式完结的信号 |
| `session/resume`，`replayFrom` 重放历史 | 重启或换进程后恢复后端会话；客户端用它读取对话记录 |

只说 v1 的后端在握手时被拒绝。没有 ACP 入口的三方 agent 由 [@xsb/adapter](../packages/adapter) 封装成 v2。

**turn** 是中枢授权的一段串行执行：从交给后端的第一条 prompt 起，到后端报 `idle` 且交出的输入都已有回执为止。每个会话同时只有一批 prompt 处于"已交给后端、未插入"，之后的用户输入在中枢里等这批回执。

## 3. 核心对象

| 对象 | 代码 |
| - | - |
| `Principal = USER \| SYSTEM` | [ext.ts](../packages/protocol/src/ext.ts)。任务的发起方总是用户；停止方是用户或中枢 |
| `Task` | `initiator`、`to`（Agent 与会话）、`title`、`instructions`、`status`、`ended: { reason, stopper }`、`result` |
| `MailItem` | [state.ts](../packages/hub/src/state.ts)：用户说的话。`kind` 为 `task`（用户任务的第一句）或 `message`（之后的话），带 `prompt` 原文 |
| 收件箱 | 未确认的消息（`mailbox.jsonl`），按会话 |
| 台账 | `ledger.jsonl`，以消息 id 为键 |
| 事件 | `KernelObserve` / `KernelDecide`（[kernel.ts](../packages/hub/src/kernel.ts)），引擎在 [hooks.ts](../packages/hub/src/hooks.ts) |

## 4. 用户任务的生命周期

```
queued ──输入交给后端──► running ──► 结束
                                     ├ completed    turn 以 end_turn 结束（隐式完结）
                                     ├ failed       turn 因模型上限、拒绝而结束，或 task.pre_complete 判为失败
                                     ├ cancelled    用户停止
                                     ├ error        中枢执行失败、投递不了、或重启时结果未知（stopper = SYSTEM）
                                     └ interrupted  退出时用户选择不继续（stopper = USER）
```

`status` 记 `queued`、`running`、`completed`、`failed`、`cancelled`、`interrupted`；`ended.reason` 区分 `error`。

- **开始**：会话没有未结束的用户任务时，用户的话成为新任务（`Kernel.dispatchUser`，消息 `kind: "task"`）。会话已有未结束的用户任务时，话并入它（`kind: "message"`，带 `taskId`）；会话在忙而没有开着的任务时，话作为插话进入当前 turn，不开任务。没成为任务就自成一轮的用户输入（插话没赶上它所在的 turn）在开轮时补成用户任务（`Kernel.adoptUser`，直接 `running`）。任务在输入交给后端时开始（`Kernel.started`）。
- **隐式完结**：执行方的 turn 结束时，`Kernel.turnEnded` 处理会话里 `running` 的任务。`end_turn` 时，结果是任务交给模型以来的执行记录，经 `task.pre_complete` 裁决：默认 `complete`，扩展可判 `fail` 并附原因。其他 `stopReason`（模型上限、拒绝）记为 `failed`。turn 失败时任务以 `error` 结束。`cancelled` 或已在停止中的任务不在这里结束，由停止收口。模型不需要调用任何工具。
- **统一收口**：所有结束都经 `Kernel.finish`：一个事务里写入结束状态、确认邮件、记录撤回消息的台账，再发出 `task.changed` 和 `task.ended`。

## 5. Hooks

### 5.1 点清单

所有点都存在，有没有处理者都一样；系统自己的行为也是注册上去的处理者，可以被推翻或替换。

| 阶段 | 点 | 类型 | 内置处理者 | 谁触发 |
| - | - | - | - | - |
| 任务 | `task.created` | 观察 | Audit | 创建后 |
| | `task.started` | 观察 | Audit | 交给执行方 |
| | `task.changed` | 观察 | UserFeed（`tasks/update`）、归档刷新 | 任务的每次变化 |
| | `task.pre_stop` | 裁决 | 无：默认允许 | 停止 |
| | `task.pre_complete` | 裁决 | 无：默认接纳执行记录 | 隐式完结 |
| | `task.ended` | 观察 | Audit | 结束（统一收口） |
| 投递 | `message.pre_deliver` | 裁决 | 投递策略（第 6 节） | 每条消息 |
| | `message.pre_submit` | 裁决 | 无：可改写送进会话的内容，否决则不送 | 交给会话之前 |
| | `message.routed` | 观察 | Delivery（按决定执行） | 裁决之后 |
| | `message.withdrawn` | 观察 | Delivery（从会话队列里拿掉） | 停止撤回尚未送达的消息 |
| | `message.insertion_receipt` | 观察 | LedgerHook | 插入回执，或 -32800 / 停下时还在中枢里 |
| | `message.seen` / `message.discarded` | 观察 | Delivery（`discarded`：结算等待中的用户请求） | 台账到达这两种终态 |
| | `message.ledger` | 观察 | UserFeed（`messages/update`） | 台账的每次变化 |
| ACP | `acp.pre_unowned_run` | 裁决 | 默认 `show` | 后端在 turn 外开始执行（无主 run） |
| | `acp.session_update` | 观察 | 无 | 后端的每条更新 |
| | `acp.run_started` / `acp.run_ended` | 观察 | 无 | run 边界；插入回执认领无主 run 时也发出 |
| | `acp.turn_changed` | 观察 | 工具上下文、归档刷新 | 当前 turn 变化 |
| | `acp.turn_ended` | 观察 | LedgerHook | turn 结束 |
| | `acp.session_renewed` | 观察 | 无 | 后端会话被替换 |

另有生命周期观察点（[lifecycle.ts](../packages/hub/src/lifecycle.ts)）：`session.opened/bound/unbound/closed/background_changed`、`turn.started/ended`、`step.started/ended`，见 [HUB-LIFECYCLE-HOOKS.md](HUB-LIFECYCLE-HOOKS.md)。审计（`.xsb2/audit.jsonl`）记录任务与投递的主要事件、否决和死信。

### 5.2 执行语义

- **裁决**：按注册顺序成链，每个处理者拿到前一个的结果，原样或改写后返回，或者否决；处理者抛异常也算否决（fail-closed）。否决写进审计。Kernel 自己的策略最先注册，后注册的看得到它的答案，可以推翻。
- **观察**：在变化提交之后异步扇出，按发出的顺序，但不在发出它的那次调用之内。每个处理者都拿到每个事件；失败的重试两次，仍失败就记为死信；一个失败不影响其他。观察不授予权限，也不延长 turn。

## 6. 唯一的投递管线

消息写进收件箱后经 `Kernel.route`：先 `settleTerminalInput` 丢掉已终结的输入（台账已丢弃，或任务已结束），再由 `message.pre_deliver` 决定去向。内置策略（`deliveryPolicy`）：

| 条件 | 去向 |
| - | - |
| Agent 已不存在 | `drop`：台账 `discarded_unseen`，任务以 `error` 结束 |
| 会话在忙，消息来自用户 | `interject`：并入运行中的 turn（`LiveSession.steer`） |
| 其余 | `turn`：空闲就开新 turn；在忙则排在当前 turn 之后（台账 `queued`） |

Delivery 按去向执行：先经 `message.pre_submit`（否决则 `Kernel.reject`），再插话或入队。用户的输入在会话队列最前。

## 7. 停止

- **用户停止**（`session/cancel`，`Delivery.userStop` → `Kernel.stopSessions`）：会话先冻结调度并取快照，然后一个事务里对本会话所有未结束的任务问 `task.pre_stop`，当即结束它们（`cancelled`，停止方用户），撤回未插入的输入：排队中、已交出未回执的输入一律确认掉，未交出的记 `discarded_unseen`。提交之后才向后端发 `session/cancel`。新的用户输入是新请求，等旧 turn 确认结束再执行。
- **只停前台**：`session/cancel` 只结束前台工作。后端进程保留，后端自己的后台工作继续。已停止 turn 迟到的授权或表单请求，按其 toolCallId 所在 run 的 turn 判定，不属于当前 turn 的直接取消；后台工作和无主 run 的请求归后端绑定，不受停止影响。
- **停止即结束**：任务在停止提交时就结束，不等后端确认；会话那一侧等后端的 `idle(cancelled)` 再开下一轮，10 秒内等不到就关闭不应答的旧进程，下一轮以交接开新的后端会话。
- **单个任务**：`tasks/cancel` 经 `Delivery.cancelTask`：运行中的任务就是会话当前的工作，按用户停止该会话处理；未开始的任务由 `Kernel.stop` 结束并撤回它的输入。投递不了、执行失败时，中枢以 `Kernel.stop`（停止方 SYSTEM，`failed`/`error`）结束任务。

## 8. 台账（LedgerHook）

```
queued ──开始一轮──► submitted ──插入回执──► inserted ──turn 正常结束──► （保持 inserted）
  │撤回               │-32800，或停下时还在中枢里   │停下或失败
  ▼                   ▼                          ▼
discarded_unseen ◄────────────────────── inserted_unprocessed
                    （会话被替换）
submitted ──连接断开或重启时仍无回执──► insertion_uncertain
```

`submitted` 在写入后端前带上持久化的 `offered`（`Kernel.offered`）；后端明确拒收时清除（`declined`）。连接断开或重启时仍没有回执、也没有 -32800 的，记为 `insertion_uncertain`：保留、报告，不重放、不自动重发。只有 prompt 应答或可关联的插入回显算回执；输出和 idle 不证明插入。台账只向前走，写在 `.xsb2/ledger.jsonl`，推给观察者（`_dev.xsb/messages/update`）。

## 9. 重启

- `Kernel.resume`：先结束已决定的停止。未插入的输入不重放：有 `offered` 的记 `insertion_uncertain`，其余记 `discarded_unseen`，在会话记录里留下 `dev.xsb/discarded`，所属任务以 `error` 结束。已插入的输入按原状结算，任务以"结果未知、未重放"结束，由会话提示工作被打断。其余未结束任务一律以 `error` 结束，不自动恢复。
- `Kernel.abandon`：启动时有放弃标记，就在一个事务里确认所有邮件、记 `discarded_unseen`，未结束的任务记为 `interrupted`（停止方用户）。

## 10. 不变量与验证

| 不变量 | 如何成立 | 测试 |
| - | - | - |
| 排队和撤回的消息不触达 ACP；丢弃对台账有痕 | 排队只在中枢的会话队列；撤回、-32800 记 `discarded_unseen` | kernel、stop |
| 每条消息处于确定的一态，只向前 | `ledgerEntry` 的序；信号来自 v2 回执 | kernel、e2e |
| 一个会话至多一个有效 turn；用户输入并入运行中的 turn | `deliveryPolicy`、`LiveSession.steer` | turns |
| 用户停止先提交再取消后端，撤回未读输入，不关后端进程 | `stopSessions`、`cancelUserWork` | stop、turns |
| 旧 turn 的迟到请求不作用于新 turn | toolCallId 所在 run 的 turn 判定 | elicitations、turns |
| 任务完结不依赖模型调用工具 | `turnEnded` 隐式完结 | kernel、e2e |
| 重启不重放 | `resume`、`offered` | kernel、storage |
| Kernel 零 ACP/UI 依赖 | kernel.ts 只引用 protocol 与 store 的类型、hooks、ledger、state、paths、util | kernel.test.ts |
