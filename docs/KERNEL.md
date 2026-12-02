# 内核：Kernel 与 Hooks

这篇说明中枢里与后端无关的一层（Kernel）：用户任务、收件箱、台账和停止，以及挂在上面的 Hooks；全链路说 ACP v2。读者是改中枢代码的人。turn 的规则见 [TURN-LIFECYCLE.md](TURN-LIFECYCLE.md)，钩子逐个的触发时机见 [HUB-LIFECYCLE-HOOKS.md](HUB-LIFECYCLE-HOOKS.md)，整体设计见 [DESIGN.md](DESIGN.md)。

## 1. 分层

```
acp-server.ts（客户端：CLI、桌面端、编辑器）
        │ 用户的动作：说话、停止、取消任务、重启结算
        ▼
Delivery（delivery.ts）──先──▶ Kernel（kernel.ts）：用户任务、收件箱、台账；裁决钩子
        │                        ▲
        └──后──▶ LiveSession ────┘ SessionLedger：输入交出、未收、回执、turn 结束
                 （session.ts）──ACP v2──▶ Backend（backend.ts）
                 部件：BackendBinding（binding.ts）、ContextBudget（budget.ts）、RunTracker（runs.ts）、
                       BackgroundWork（background.ts）、SessionFeed（feed.ts）、Composer（composer.ts）
```

- **Kernel 只操作抽象对象**：主体（`Principal`：用户或中枢）、任务、消息、事件。它不引用 ACP、会话、后端或客户端，也从不回调它们：所有调用都是别人调它。[test/kernel.test.ts](../packages/hub/test/kernel.test.ts) 不起任何进程就能测它。
- **Delivery 承接用户的动作**，先交给内核（持久化、裁决），提交之后再交给会话（执行）：
  - 说话：`fromUser` → `Kernel.accept` → `LiveSession.steer`（并入运行中的 turn），不行就 `enqueue`（自成一轮）。
  - 停止：`userStop` → `Kernel.stopSession` → 提交后 `LiveSession.cancelUserWork`。`cancelTask` 对未结束的任务等同于停止它的会话。
  - 启动：`restart` → `Kernel.restart`，并在对话记录里写下结算结果。
- **LiveSession 管 turn 和后端**，只通过窄接口 `SessionLedger` 告诉内核它的输入怎样了：`given`（写入后端前）、`declined`（-32800）、`receipt`（插入回执）、`turnEnded`（turn 结束），以及 `submission`（恢复上下文时重新生成要给的内容）、`settled`（开轮前查输入是否已终结）、`withdraw`（用户取消排队输入）。会话不决定任务。
- **会话的钩子点不在内核里**：`acp.*` 与生命周期事件（`session.*`、`turn.*`、`step.*`）定义在 [lifecycle.ts](../packages/hub/src/lifecycle.ts)，与内核的点合成 `HubHooks`，同一个引擎、同一份审计。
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
| `MailItem` | [state.ts](../packages/hub/src/state.ts)：用户说的话。`kind` 为 `task`（用户任务的第一句）或 `message`（之后的话），带 `taskId` 与 `prompt` 原文 |
| 收件箱 | 还没用完的消息（会话流的 `xsb.inbox.added` / `xsb.inbox.removed`，`inbox` 投影）：turn 用完、确定进不了对话、或被停止撤回时离开 |
| 台账 | 会话流的 `xsb.ledger.marked`，`ledger` 投影以消息 id 为键，记每条消息的去向 |
| 事件 | `KernelDecide` / `KernelObserve`（[kernel.ts](../packages/hub/src/kernel.ts)）与 `SessionDecide` / `SessionObserve`（[lifecycle.ts](../packages/hub/src/lifecycle.ts)），引擎在 [hooks.ts](../packages/hub/src/hooks.ts) |

内核不持有状态：任务、收件箱和台账都是会话流里的事件（`xsb.task.*`、`xsb.inbox.*`、`xsb.ledger.marked`）折叠出的投影（[projectors.ts](../packages/hub/src/projectors.ts)），`State.tasks`、`mail`、`ledger` 把各会话的投影当一张表读。一次内核调用写一个会话的流；`State.atomic` 里，这些投影已经反映本次调用说过的事件，所以内核可以接着按刚做的事裁决，提交时整批一行落盘（[STORAGE.md](STORAGE.md)）。

## 4. 用户任务的生命周期

```
queued ──输入交给后端──► running ──► 结束
                                     ├ completed    turn 以 end_turn 结束（隐式完结）
                                     ├ failed       turn 因模型上限、拒绝而结束，或 task.pre_complete 判为失败
                                     ├ cancelled    用户停止
                                     ├ error        中枢执行失败、投递不了、插入未确认，或重启时结果未知（stopper = SYSTEM）
                                     └ interrupted  退出时用户选择不续跑（stopper = USER）
```

`status` 记 `queued`、`running`、`completed`、`failed`、`cancelled`、`interrupted`；`ended.reason` 区分 `error`。

- **一个会话一个任务**：一个会话至多一个未结束的用户任务（`Kernel.openTask`）。用户说话时（`Kernel.accept`），没有就开一个（消息 `kind: "task"`），有就并入（`kind: "message"`，带 `taskId`）。这是唯一判定任务归属的地方，开 turn 时不再判定。
- **开始**：任务的输入交给后端时开始（`Kernel.given`，`queued` → `running`）。
- **隐式完结**：turn 结束时，会话报告 `TurnReport`（这一轮的任务、`stopReason`、失败原因、进了对话的输入、是否有输入延续到下一轮），由 `Kernel.turnEnded` 处理。`end_turn` 时，结果是任务交给模型以来的执行记录，经 `task.pre_complete` 裁决：默认 `complete`，扩展可判 `fail` 并附原因。其他 `stopReason`（模型上限、拒绝）记为 `failed`。turn 失败时任务以 `error` 结束，即使输入还没交给模型。`cancelled` 的任务由停止收口；还有输入延续到下一轮的，任务随之延续。模型不需要调用任何工具。
- **统一收口**：所有结束都经 `Kernel.end`：写入结束状态，提交后发出 `task.changed` 和 `task.ended`。停止（`stop`、`stopSession`）在同一次提交里让该任务的第一条消息离开收件箱。

## 5. Hooks

所有点都存在，有没有处理者都一样。逐个点的触发时机、载荷与能否否决见 [HUB-LIFECYCLE-HOOKS.md](HUB-LIFECYCLE-HOOKS.md)。内核自己的点：

| 点 | 类型 | 内置处理者 |
| - | - | - |
| `task.pre_stop` / `task.pre_complete` | 裁决 | 无 |
| `message.pre_deliver` / `message.pre_submit` | 裁决 | 无 |
| `task.created` / `task.started` / `task.ended` | 观察 | Audit |
| `task.changed` | 观察 | UserFeed（`tasks/update`）、归档刷新 |
| `message.ledger` | 观察 | UserFeed（`messages/update`）、Audit |

- **裁决**：按注册顺序成链，每个处理者拿到前一个的结果，原样或改写后返回，或者否决；处理者抛异常也算否决（fail-closed），异步处理者同样被否决。否决写进审计。
- **观察**：在变化提交之后异步扇出，按发出的顺序，但不在发出它的那次调用之内。每个处理者都拿到每个事件；失败的重试两次，仍失败就记为死信；一个失败不影响其他。观察不授予权限，也不延长 turn。

## 6. 投递

`Delivery.fromUser` 在会话流的一次提交里（`State.atomic`）：写入"已接受"（`xsb.input.accepted`，显示为 `dev.xsb/accepted`），再由 `Kernel.accept` 开任务或并入、把消息放进收件箱、问 `message.pre_deliver`（否决则拒收）、台账记 `submitted`、问 `message.pre_submit` 生成给会话的内容（否决则拒收）。拒收的消息记 `discarded_unseen` 并离开收件箱，它开的任务以 `error` 结束。事务提交后才交给会话：会话有运行中且未停止的 turn 就并入（`steer`），否则排队自成一轮（`enqueue`）。等插入回执后应答客户端。

同一 messageId 再发：已插入就直接应答，在途就等原来那份的回执，已丢弃或插入未确认就返回该状态，从不投第二份。

## 7. 停止

- **用户停止**（`session/cancel`，`Delivery.userStop`）：会话流的一次提交里（`Kernel.stopSession`）问 `task.pre_stop`（否决则整个停止不生效），结束会话的任务（`cancelled`，停止方用户），让本会话没进对话的消息离开收件箱：没交给后端的记 `discarded_unseen`，已交出的（台账有 `offered`）等它的回执。提交之后会话才丢弃本地副本、向后端发 `session/cancel`（`LiveSession.cancelUserWork`）。停止状态只记在 turn 上（`Turn.stopped`），会话据此拒绝插话、拒绝工具和表单答复、不开新轮。
- **只停前台**：`session/cancel` 只结束前台工作。后端进程保留，后端自己的后台工作继续。已停止 turn 迟到的授权或表单请求，按其 toolCallId 所在 run 的 turn 判定，不属于当前 turn 的直接取消；后台工作和无主 run 的请求归后端绑定，不受停止影响。
- **停止即结束**：任务在停止提交时就结束，不等后端确认；会话那一侧等后端的 `idle(cancelled)` 再开下一轮，10 秒内等不到就关闭不应答的旧进程，下一轮以交接开新的后端会话。
- **单个任务**：`tasks/cancel` 经 `Delivery.cancelTask`：未结束的任务就是会话的工作，按用户停止该会话处理；会话不在时由 `Kernel.stop` 结束。用户取消排队中的输入（`LiveSession.cancelQueued` → `Kernel.withdraw`）：开任务的那条停止任务，其他的记 `discarded_unseen`。投递不了、执行失败、插入未确认时，中枢以 `Kernel.stop`（停止方 SYSTEM，`failed`/`error`）结束任务。

## 8. 台账

```
submitted ──插入回执──► inserted ──turn 正常结束──► （保持 inserted）
  │-32800、撤回、拒收          │停下或失败
  ▼                            ▼
discarded_unseen         inserted_unprocessed
submitted(offered) ──turn 失败、连接断开或重启时仍无回执──► insertion_uncertain ──迟到的真实回执──► inserted
```

只在一个地方记回执：会话调 `Kernel.receipt`（插入、未插入、未知）。没进对话的输入（未插入或未知）同时离开收件箱；未知的，所载任务按“插入未确认”失败。turn 结束时 `Kernel.turnEnded` 把这一轮进了对话的输入确认掉，停下或失败的记为 `inserted_unprocessed`。`submitted` 在写入后端前带上持久化的 `offered`（`Kernel.given`）；后端明确拒收时清除（`declined`）。只有 prompt 应答或可关联的插入回显算回执；输出和 idle 不证明插入。台账只向前走（`Kernel.mark`），写在会话流（`xsb.ledger.marked`），推给观察者（`message.ledger` → `_dev.xsb/messages/update`）。

## 9. 重启

`Delivery.restart` → `Kernel.restart`，每个会话一次提交：收件箱清空，不重放任何输入。后端已收进对话的保持台账原状，会话提示工作被打断；交出过但无回执的记 `insertion_uncertain`，其余记 `discarded_unseen`，并在会话记录里留下 `dev.xsb/discarded`（原因 `interrupted`）。未结束的任务一律以 `error` 结束（已进对话的写"结果未知"）。启动时有放弃标记（用户退出时选择不续跑）的，结算相同，只是原因记 `abandoned`，任务记为 `interrupted`（停止方用户）。

## 10. 不变量与验证

| 不变量 | 如何成立 | 测试 |
| - | - | - |
| 排队和撤回的消息不触达 ACP；丢弃对台账有痕 | 排队只在中枢的会话队列；撤回、-32800 记 `discarded_unseen` | kernel、stop |
| 每条消息处于确定的一态，只向前 | `Kernel.mark` 的序；信号来自 v2 回执 | kernel、e2e |
| 一个会话至多一个未结束的任务、至多一个有效 turn；用户输入并入运行中的 turn | `Kernel.accept`、`LiveSession.steer` | kernel、turns |
| 用户停止先提交再取消后端，撤回未读输入，不关后端进程 | `Kernel.stopSession`、`Delivery.userStop`、`cancelUserWork` | stop、turns |
| 旧 turn 的迟到请求不作用于新 turn | toolCallId 所在 run 的 turn 判定 | elicitations、turns |
| 任务完结不依赖模型调用工具 | `turnEnded` 隐式完结 | kernel、e2e |
| 失败与重启不重放 | `LiveSession.end`、`Kernel.receipt`、`Kernel.restart`、`offered` | kernel、turns、storage |
| Kernel 零 ACP/UI 依赖 | kernel.ts 只引用 protocol、hooks、state、util | kernel.test.ts |
