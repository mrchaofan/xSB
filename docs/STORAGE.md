# 存储设计：事件日志与投影

2026-12-02。状态：已实施（第 6 步评估后不改）；事件类型清单见附录 A。

不保留历史兼容：新格式放在新目录，旧数据不读、不迁、不删。设计目标是**扩展性**和**面向未来的兼容**：以后加功能只加事件和投影，不改已有数据；以后的新版本写下的数据，老一些的版本仍能打开。

## 1. 现状与问题

对话记录已经是日志投影：每个会话一个只追加的 JSONL，记录 ACP `session/update` 加上 `_meta["dev.xsb/*"]` 里中枢的事实；界面和交接摘要都由重放它得来。

但其余状态不是：

| # | 问题 |
|---|---|
| 1 | `conversations/*.jsonl` 存的是实体快照（`put` 整个对象，后写胜），不是事实。“发生了什么”丢了，只剩“现在是什么”。 |
| 2 | 同一件事写在多处：一条用户输入同时在收件箱、台账、对话记录、会话队列里，所以需要跨文件的 WAL 事务。 |
| 3 | `SessionRec` 里一部分是对话记录的派生（`openForms`、`plans`、`migratedFrom.pending`、`promptedAt`…），双写可能不一致。 |
| 4 | 记录没有类型标识。新增一种数据只能靠字段猜；扩展没有安全的位置写自己的数据。 |
| 5 | 版本检查是严格相等。任何一次升版都让所有旧版本无法打开。 |

## 2. 核心模型

**只有一种持久化：事件。其余一切都是投影。**

```
命令（用户、后端、扩展）
   │  裁决钩子（可否决、可改写）
   ▼
追加事件 ──▶ 流（只追加 JSONL）
   │
   ├─▶ 投影器 ──▶ 内存视图（会话状态、任务、台账、对话条目…）
   │                └─ 可选的投影快照（缓存，可删）
   └─▶ 观察钩子（订阅事件流）
```

- **事件**是已经发生的事实，不可改写。
- **投影**是事件折叠出的视图，随时可以删掉重建。
- **钩子**就是事件流的订阅：观察钩子订阅已提交的事件，裁决钩子在追加之前判定。原来 `lifecycle.ts` 里单独定义的观察事件已删去，对照表见 [HUB-LIFECYCLE-HOOKS.md](HUB-LIFECYCLE-HOOKS.md)。

## 3. 事件

### 3.1 信封

```json
{"seq": 128, "ts": "2026-12-02T10:00:00.000Z", "events": [
  {"type": "xsb.input.accepted", "data": {"messageId": "m_1", "content": [...]}},
  {"type": "xsb.task.started", "data": {"taskId": "t_1", "messageId": "m_1"}}
]}
```

- **一行 = 一次提交**：一行里可以有多个事件，一次 `write` 加 `fsync`，要么整行都在，要么（末行写坏）整行不算。原子性靠单行，不需要 WAL。
- `seq`：流内单调递增，投影和客户端用它做游标。
- `type`：带命名空间的事件类型，见 3.2。
- `v`：可选，事件结构的版本，缺省为 1，见 6.2。
- `data`：事件内容。

### 3.2 命名空间

| 前缀 | 归属 | 例子 |
|---|---|---|
| `acp.*` | 后端经 ACP 报告的事实，原样保存 | `acp.update`（`session/update`）、`acp.request`、`acp.response` |
| `xsb.*` | 中枢自己的事实 | `xsb.input.accepted`、`xsb.input.inserted`、`xsb.input.discarded`、`xsb.turn.started`、`xsb.turn.ended`、`xsb.run.started`、`xsb.backend.bound`、`xsb.context.boundary`、`xsb.usage.reported`、`xsb.title.set` |
| `ext.<plugin>.*` | 扩展自己的事实 | `ext.publish.released` |
| `live.*` | 运行中进程的事实，**不落盘**，只分发给观察者（`seq` 为 0） | `live.turn.changed`、`live.background.changed`、`live.backend.detached` |

规则：类型名一旦发布就不改含义；含义变了就起新名字。

### 3.3 流

每个流只有一个写者，事件按它影响的对象归入唯一的流，因此**任何命令都只追加一个流**，不需要跨流事务。

| 流 | 内容 |
|---|---|
| `project` | 智能体的增删改、会话的创建与删除、项目设置的变更 |
| `sessions/<sid>` | 这个会话里发生的一切：输入的接受、插入与丢弃，turn、run、任务、台账，后端绑定，用量，计划，标题，以及 `acp.*` 原样记录 |

现在的收件箱、台账、任务三个文件都并入会话流：会话至多一个用户任务，它们本来就只属于一个会话。

## 4. 投影

```ts
interface Projector<S> {
  name: string;           // "session", "tasks", "conversation", "ext.publish.releases"
  version: number;        // 折叠逻辑变了就加一，旧快照自动作废
  types: string[];        // 订阅的事件类型前缀，例如 ["xsb.input.", "xsb.turn."]
  init(): S;
  apply(state: S, event: Event, at: { stream: string; seq: number; ts: string }): void;  // ts：提交时间
}
```

- 中枢启动时按注册表重放流，构建内存视图。
- **投影快照**：`projections/<name>@<version>/<stream>.json`，内容为 `{ seq, state }`，只为加速启动。版本不符、缺失或损坏时，从流重建；`seq` 之后的新事件增量折叠。
- 核心投影见附录 B。
- 现在 `SessionRec` 的每个字段，要么成为某个事件，要么由投影算出，不再有单独写入的实体快照。

## 5. 扩展点

扩展是嵌入中枢的代码（`@xsb/hub` 作为库），在构造中枢时给出：

```ts
new Hub(project, { extensions: [{ name: "notes", setup(ext) {
  ext.projectors.register({ name: "ext.notes.count", version: 1, types: ["ext.notes."], init, apply });
  ext.on("xsb.turn.ended", ({ event, stream, seq, ts }) => { … });
} }] });
```

| 扩展要做的事 | 接口（[extensions.ts](../packages/hub/src/extensions.ts)） | 规则 |
|---|---|---|
| 记录自己的事实 | `ext.append(stream, events) → Mark[]` | 事件类型只能是 `ext.<name>.*`（前缀之后不能为空），一批里有一个不是就整批拒绝；`stream` 只能是自己的流 `ext/<name>`，或项目登记、用户未删除的会话流。project 流、别的扩展的流、不存在或已删除的会话都拒绝 |
| 维护自己的视图 | `ext.projectors.register(projector)`、`ext.view(stream, projector)` | 名字必须以 `ext.<name>.` 开头；必须在 `setup` 里注册，中枢读任何流之前，之后注册抛错。可以折叠任何类型的事件（读不受限）；自动快照，版本变了或快照没了就从流重建 |
| 观察 | `ext.on(prefix, handler)`，即 `hub.on` | handler 收到 `{ event, stream, seq, ts }`；见 [HUB-LIFECYCLE-HOOKS.md](HUB-LIFECYCLE-HOOKS.md) |
| 裁决 | `hub.hooks.decider(点, handler)` | 现有裁决点不变，在追加之前调用 |
| 大内容 | `ext.blobs.put(bytes) → sha256`、`ext.blobs.get(sha256)` | 事件里只放引用 |

- **名字**与插件同一规则（`pluginNamed`：字母数字开头，字母数字、`_`、`-`，至多 64 个字符，不能是 `xsb`）；同名的第二个扩展不装。
- **出错隔离**：`setup` 抛错只记日志，中枢照常启动（它抛错之前注册的仍有效）；投影器、观察者出错只记日志，不影响写入、其他投影和其他观察者。
- **`setup` 只注册**：它在中枢构造的最开始运行，此时内核、会话都还没建，不要在里面写入；写入放在观察者里或中枢构造之后。
- **数据的去留**：写在会话流里的随会话一起删除（`purgeDeleted`）；`ext/<name>` 由扩展自己负责。
- **插件文件夹**（[plugins.ts](../packages/hub/src/plugins.ts)，MCP 工具服务）是另一个进程，每次启动后端时才读，没有进程内代码可以注册投影；它们与中枢之间只有工具上下文和发布两条通道（见 DESIGN.md）。插件发布（`xsb.entry.published`、`publications` 投影）不改用这套接口：发布出的条目要由核心显示（历史分页、交接都认它），而扩展不能写 `xsb.*`，改了只会让同一件事分两处。

核心不认识 `ext.*` 事件，也不需要认识：读取时跳过，原样保留。

## 6. 面向未来的兼容

### 6.1 宽容读取

- 不认识的事件类型：跳过，投影不受影响。
- 认识的类型里不认识的字段：忽略。
- 不认识的枚举值：按“未知”处理。
- **绝不因为不认识的数据拒绝打开项目。**

### 6.2 演进规则

1. **加法**：新事件类型、可选新字段，随时可以加，不需要任何版本号。
2. **改结构**：同一事件类型要换结构时，`v` 加一，并在注册表里提供上抬函数（upcaster），把 `v` 较低的事件读成当前结构；投影只面对当前结构。
3. **改含义**：起新类型名，旧类型保留读取。
4. **投影变了**：`version` 加一，旧快照作废重建，事件不动。

### 6.3 特性声明

`.xsb3/manifest.json`：

```json
{ "format": 1, "id": "…", "root": "…", "requires": [] }
```

- `format` 永远是 1，不再递增。
- `requires`：读这个项目**必须**理解的能力。遇到不认识的项，就以只读方式打开，并提示“需要更新 xSB”。
- 原则上 `requires` 为空；只有无法用 6.2 表达的变化才登记到这里，并写进本文档。

### 6.4 兼容矩阵

| 场景 | 行为 |
|---|---|
| 新版本打开老一些版本写的项目 | 上抬旧版事件；投影版本不符则重建 |
| 老一些的版本打开新版本写的项目 | 跳过新事件类型和新字段；`requires` 为空时正常读写 |
| `requires` 有不认识的项 | 只读打开，并提示更新 |
| 新旧版本交替写同一个项目 | 流只追加，没有覆盖写，互不抹掉对方的数据 |

## 7. 物理布局

```
.xsb3/
  manifest.json                    项目身份与特性声明
  config.json                      项目设置（用户编辑；机器设置在 ~/.xsb2_global）
  streams/project.jsonl
  streams/sessions/<sid>.jsonl     会话流；太大时按段切分：<sid>/000001.jsonl …
  projections/<name>@<v>/…         投影快照（缓存，可整目录删除）
  blobs/<sha256>                   图片、超长输入、交接原文等大内容
  agents/<id>/instructions.md      用户编辑的智能体说明
  shared/                          每个后端会话都能访问的目录
  run/                             锁、进程号、套接字、日志
```

- 新目录名 `.xsb3/`：旧的 `.xsb2/` 不读、不改、不删，用户可以自行保留或删除。
- 设置仍是用户可编辑的 JSON，读时宽松、写时严格，不进事件流。

## 8. 对现有代码的影响

| 之前 | 现在 |
|---|---|
| `@xsb/store`：多文件 JSONL 加 WAL | 流：单行原子追加、按段读取、倒序读取；WAL 删除 |
| `state.ts`：实体快照折叠，`state.atomic` 跨文件事务 | `State`：流与投影；`atomic` 攒下事件，每个流一次提交 |
| `SessionRec` 整体 `put` | 每个字段由会话流的事件给出或由 `session` 投影算出（附录 B） |
| `transcript.ts` 的 `Transcript.fold` | `transcript`（交接摘要、任务记录）、`files`（文件列表）、`publications`（发布记录）投影；归档时钟是 `session` 投影的 `lastMessageAt` |
| `kernel.ts` 的收件箱、台账、任务 | 会话流里的事件加 `inbox`/`ledger`/`tasks` 投影 |
| `migrate.ts` | 删除 |
| `context/<sha>.txt`、事件里的图片数据 | `blobs/`；事件里的媒体块留 `data: ""` 和 `_meta["dev.xsb/blob"]` |
| `History.page` 的字节偏移游标 | 事件位置 `seq × 2^20 + 事件序号`，仍是一个数（第 6 步评估后保留） |

## 9. 实施步骤

1. **存储层**：流（单行提交、`seq`、倒序和按段读取）、blob、manifest 与 `requires` 检查、宽容读取。`@xsb/store` 重写，带单元测试。
2. **投影机制**：注册表、重放、快照与作废、增量折叠、上抬函数注册。
3. **中枢迁移到事件**：会话流取代 `SessionRec`、收件箱、台账、任务和对话记录文件；内置投影；删除 `migrate.ts` 和 WAL。
4. **钩子并入事件流**：观察钩子改为订阅事件类型前缀；文档 HUB-LIFECYCLE-HOOKS.md 同步。
5. **扩展接口**：`append`、`register`、`on`、`blobs`，补扩展测试（`extensions.test.ts`）。
6. **桌面端**：评估后不改。游标已经由 `seq` 构成：`seq × 2^20 + 事件序号` 是一个安全整数（`seq` 可到 2^33），桌面端只把它原样传回、不做运算；序号让翻页能停在一次提交中间，图片引用也靠它指到具体事件。改成单独的 `seq` 只会丢掉提交内的位置，改成 `{seq, index}` 要改协议和桌面端，换不来任何行为。桌面端没有按旧格式读取的代码。

每一步单独提交，跑全量测试；另加“未知事件类型和字段不影响打开与投影”的兼容测试。

## 附录 A：事件类型

`data` 里不认识的字段一律忽略；可选字段缺省即“没有”。图片、音频块的数据在 blob 里（`data: ""`，`_meta["dev.xsb/blob"]` 是哈希），读出给客户端时放回。

### `project` 流

| 类型 | data | 含义 |
|---|---|---|
| `xsb.agent.created` | `agent`：AgentSpec，`workspace` 是路径引用（相对项目、相对数据目录或外部绝对） | 新建会话的智能体；同 id 再写一次即替换 |
| `xsb.agent.changed` | `agentId`；可选 `avatar`（`null` 为去掉）、`backend` | 用户改了图标或后端 |
| `xsb.agent.archived` | `agentId`、`at` | 归档（手动或自动） |
| `xsb.agent.restored` | `agentId`、`at` | 取消归档，或有了新输入 |
| `xsb.agent.deleted` | `agentId`、`at` | 用户删除对话；记录留到清理 |
| `xsb.agent.purged` | `agentId` | 清理：智能体从投影中消失 |
| `xsb.session.created` | `sessionId`、`agentId`、`main`；可选 `title`（用户起的名字） | 项目登记一个会话；没登记的会话流不算数 |
| `xsb.session.renamed` | `sessionId`、`title` | 用户改名；此后后端起的标题不再覆盖 |
| `xsb.session.deleted` | `sessionId` | 会话不再登记，它的流、视图和快照随后删除 |

### `sessions/<sid>` 流

会话与标题：

| 类型 | data | 含义 |
|---|---|---|
| `xsb.session.started` | `agentId`、`main`；可选 `clientMcp`、`migratedFrom`（`title`、`backend`、`ref`：原对话的完整记录） | 流的第一个事件，`createdAt` 是它的提交时间 |
| `xsb.title.set` | `title` | 第一句话或后端（`session_info_update.title`）给的标题 |

输入（显示为 ACP 更新的，括号里是显示成什么）：

| 类型 | data | 含义 |
|---|---|---|
| `xsb.input.accepted` | `messageId`、`origin`、`content` | 中枢接收了用户的话（`dev.xsb/accepted`）；`promptedAt` 是它的时间 |
| `xsb.input.delivery` | `messageId`、`state`（`waiting`/`sending`）、`canCancel` | 待送达输入的状态变了（`dev.xsb/input_delivery`） |
| `xsb.input.inserted` | `messageId`、`content`（一个块）、`origin`；可选 `trace`（`backendSessionId`、`nativeMessageId`）、`deliveredAs` | 插入回执之后，每个块一个事件（`user_message_chunk`） |
| `xsb.input.observed` | `backendSessionId`、`nativeMessageId` | 后端回显了一条输入的插入位置（`dev.xsb/insertion` observed） |
| `xsb.input.discarded` | `messageId`、`origin`、`content`、`reason`；可选 `detail` | 输入终结，不会再交给模型（`dev.xsb/discarded`） |

内核（任务、收件箱、台账）：

| 类型 | data | 含义 |
|---|---|---|
| `xsb.inbox.added` | `item`：MailItem | 用户的话进了收件箱 |
| `xsb.inbox.removed` | `messageIds` | 用完、撤回或确定进不了对话 |
| `xsb.ledger.marked` | `entry`：LedgerEntry | 台账推进到 `entry.state`；带 `offered` 表示已交给后端（此后 `conversed`） |
| `xsb.task.created` | `task`：Task | 用户的话开了任务 |
| `xsb.task.started` | `taskId`、`at` | 任务的输入交给了后端 |
| `xsb.task.ended` | `taskId`、`status`、`reason`、`stopper`、`result`、`at` | 任务结束 |

turn 与 run：

| 类型 | data | 含义 |
|---|---|---|
| `xsb.turn.started` | `turnId`；可选 `taskId` | 开始一个 turn |
| `xsb.turn.interrupted` | `turnId`、`reason: "hub_restart"` | 重启结算上次未闭合的 turn，不重新执行 |
| `xsb.turn.ended` | `turnId`、`stopReason`；可选 `failure` | turn 结束；无失败时清掉 `contextRecovery`。中枢停止中被切断的 turn 不记 |
| `xsb.turn.failed` | `message`；可选 `turnId`、`data` | 给用户看的失败说明（`dev.xsb/turn_failed`），也用于重启后告知工作被打断 |
| `xsb.turn.executed` | `messageId` | 这条输入已有执行证据，重启后不再重放（`contextExecution`） |
| `xsb.run.started` | `run`：`{id, turnId, state: "running"}` | 后端开始一段执行；旧日志同一 ID 的再次 started 是认领 |
| `xsb.run.claimed` | `run`：`{id, turnId, state: "running"}` | 从此处起归指定 turn，历史输出不改 |
| `xsb.run.interrupted` | `run`：`{id, turnId, state: "idle", stopReason: "error"}`、`reason: "hub_restart"` | Hub 不再跟踪上次的执行，并非后端报告了 idle |
| `xsb.run.ended` | `run`：`{id, turnId, state: "idle", stopReason, origin?}` | 后端这段执行结束（`dev.xsb/run`） |

后端绑定与上下文：

| 类型 | data | 含义 |
|---|---|---|
| `xsb.backend.bound` | `backendSessionId`、`backend`、`workspace`、`resumed`；可选 `renewal` | 绑定后端会话。新建的：`backendFresh`、`contextEpoch + 1`，清掉续接、压缩、用量 |
| `xsb.backend.released` | `reason`；可选 `renew`（`true`、`stopped`、`project_moved`） | 放开后端会话；`renew` 说下一 turn 怎样续接 |
| `xsb.usage.reported` | 可选 `used`、`size` | 后端报告的上下文用量与窗口 |
| `xsb.context.boundary` | `boundary`；可选 `compactionId` | 模型所见从这里重新开始（`dev.xsb/boundary`）。`compacted` 清掉用量并记下压缩 id；`cleared` 清掉续接、恢复、执行证据、检查点和迁移；`not_restored` 清掉检查点和迁移 |
| `xsb.context.handoff` | `ref`（blob），跨后端迁移时 `kind: "migration"` | 保存待交接历史。迁移时随新对话一起提交，不因用户输入插入就清除 |
| `xsb.context.handoff_given` | `ref`（旧记录可无） | 普通上下文续接的检查点已随一次插入送达 |
| `xsb.context.handoff_completed` | `ref`, `messageId`, `runId`, `turnId` | 携带迁移历史的输入已插入，且与该输入关联的前台 run 明确正常结束。只结算该引用，不证明后续插话已获回答 |
| `xsb.context.compact_due` | — | 下一次输入前先让后端原生压缩 |
| `xsb.context.recovering` | `messageId`、`attempts`；可选 `renewAt` | 上下文恢复的尝试，与拒绝后学到的续接上限 |
| `xsb.config.selected` | `selected`（configId → 值）；可选 `model`（`used`、`size`） | 用户的设置；带 `model` 表示换了模型，窗口和上限重新算 |

只为显示：

| 类型 | data | 含义 |
|---|---|---|
| `xsb.form.opened` / `xsb.form.closed` | `question` | 原生表单的卡片，`openForms` 由它们算出（`dev.xsb/question`） |
| `xsb.plan.dropped` | `planId` | 换了后端会话，旧计划不再显示（`plan_removed`） |
| `xsb.entry.published` | `entry`：ConversationEntry | 插件发布到对话的 Markdown（`dev.xsb/conversation-event`） |
| `acp.update` | `update`：SessionUpdate | 后端的 `session/update`，附上中枢归属的 `dev.xsb/run`；`plan_update`/`plan_removed` 也是会话待办清单的来源（Markdown 计划只是对话记录） |

不落盘的 `live.*`（工具上下文变化、后台列表、后端进程断开）只分发给观察者，见 [HUB-LIFECYCLE-HOOKS.md](HUB-LIFECYCLE-HOOKS.md)。

## 附录 B：投影

都能 JSON 往返（不用 Map、Set、Date），快照在 `projections/<name>@1/`。

| 投影 | 流 | 状态 | 用途 |
|---|---|---|---|
| `agents` | project | 智能体，按 id | 智能体列表；工作目录读时按项目现在的位置解析 |
| `sessions` | project | 登记的会话：`agentId`、`main`、用户的 `title` | 会话列表、主会话、用户改的名字 |
| `session` | 会话 | `SessionRec`（除 `titleEdited`，它由 `sessions` 的 `title` 算出） | 绑定、用量、续接、恢复、计划、待答表单、标题、`promptedAt`、`lastMessageAt`（归档时钟）、`updatedAt` |
| `tasks` | 会话 | 任务，按 id | 一个会话一个任务、任务列表 |
| `inbox` | 会话 | 未用完的输入，按到达顺序 | 投递、停止、重启结算 |
| `ledger` | 会话 | 每条消息的最后去向 | 去重、回执、状态查询 |
| `execution` | 会话 | 未闭合的 turn ID、run 及其归属、按台账 `submitted + offered` 得到的待回执输入（批次由后端会话和 key 标识） | run 认领、重启结算；不持久化 RPC、定时器或进程句柄 |
| `transcript` | 会话 | 上次清空以来的对话要点（谁说了什么、工具标题、边界、插入痕迹），相邻的同一消息片段合并 | 交接摘要、任务记录、迁移记录 |
| `files` | 会话 | 每个工具调用的文件元数据 | 桌面的文件列表 |
| `publications` | 会话 | 插件发布的摘要，按发布 id | 发布的幂等 |

`State.tasks`、`mail`、`ledger` 把各登记会话的投影当一张表读。`atomic` 里，`agents`、`sessions`、`session`、`tasks`、`inbox`、`ledger`、`execution` 已经反映本事务说过的事件；对话类投影只看已提交的。历史分页不是投影：它从流尾倒着读一页（`readBackward`），不必把整个对话放进快照。

## 附录 C：写两个流的命令

每个命令只写一个流；下面这些例外先写会话流、再写 project 流，或反过来，并说明怎样容错。

| 命令 | 顺序 | 中间崩溃时 |
|---|---|---|
| 新建会话（`createConversation`、`mainSession`、迁移到新后端） | 会话流（`xsb.session.started`，迁移时还有 `xsb.context.boundary`、`xsb.context.handoff`）→ project（`xsb.agent.created`、`xsb.session.created`） | 会话流存在但没登记：投影忽略它，下次启动删除（`State.prune`）；客户端从未得到这个会话 |
| 删除对话（`deleteConversation`） | 各会话流（`xsb.inbox.removed`）→ project（`xsb.agent.deleted`） | 收件箱空了但对话还在：重启结算本来就不重放，用户可再删一次 |
| 换后端（`Agents.set` 的 `backend`） | 会话流（`xsb.backend.released`、`xsb.config.selected`）→ project（`xsb.agent.changed`） | 后端会话已放开、仍是旧后端：下一 turn 在旧后端新开会话，没有丢东西 |
| 清理已删除的对话（`purgeDeleted`） | project（`xsb.session.deleted`、`xsb.agent.purged`）→ 删会话流、快照、`agents/<id>/` | project 已忘掉它，残留的流和目录下次启动删除 |
