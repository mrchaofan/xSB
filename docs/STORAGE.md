# 存储设计：事件日志与投影

2026-12-02。状态：设计稿，待确认后实施。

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
- **钩子**就是事件流的订阅：观察钩子订阅已提交的事件，裁决钩子在追加之前判定。现在 `lifecycle.ts` 里一套单独的事件定义随之消失。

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

规则：类型名一旦发布就不改含义；含义变了就起新名字。

### 3.3 流

每个流只有一个写者，事件按它影响的对象归入唯一的流，因此**任何命令都只追加一个流**，不需要跨流事务。

| 流 | 内容 |
|---|---|
| `project` | 智能体的增删改、会话的创建与删除、项目设置的变更 |
| `session/<sid>` | 这个会话里发生的一切：输入的接受、插入与丢弃，turn、run、任务、台账，后端绑定，用量，计划，标题，以及 `acp.*` 原样记录 |

现在的收件箱、台账、任务三个文件都并入会话流：会话至多一个用户任务，它们本来就只属于一个会话。

## 4. 投影

```ts
interface Projector<S> {
  name: string;           // "session", "tasks", "conversation", "ext.publish.releases"
  version: number;        // 折叠逻辑变了就加一，旧快照自动作废
  types: string[];        // 订阅的事件类型前缀，例如 ["xsb.input.", "xsb.turn."]
  init(): S;
  apply(state: S, event: Event, at: { stream: string; seq: number }): void;
}
```

- 中枢启动时按注册表重放流，构建内存视图。
- **投影快照**：`projections/<name>@<version>/<stream>.json`，内容为 `{ seq, state }`，只为加速启动。版本不符、缺失或损坏时，从流重建；`seq` 之后的新事件增量折叠。
- 核心投影：`agents`、`sessions`（列表）、`session`（每会话：后端绑定、用量、标题、待答表单、计划、队列、当前 turn）、`tasks`、`ledger`、`conversation`（界面条目，供 `History.page`）、`handoff`（交接摘要）。
- 现在 `SessionRec` 的每个字段，要么成为某个事件，要么由投影算出，不再有单独写入的实体快照。

## 5. 扩展点

| 扩展要做的事 | 接口 |
|---|---|
| 记录自己的事实 | `hub.append(stream, { type: "ext.<plugin>.<name>", data })`；只能写自己命名空间 |
| 维护自己的视图 | `hub.projectors.register(projector)`，名字带插件前缀，自动重建、自动快照 |
| 观察 | `hub.on("<type 前缀>", handler)`：订阅已提交的事件 |
| 裁决 | `hub.decide("<点>", handler)`：现有裁决点不变，在追加之前调用 |
| 大内容 | `hub.blobs.put(bytes) → sha256`；事件里只放引用 |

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

| 现在 | 之后 |
|---|---|
| `@xsb/store`：多文件 JSONL 加 WAL | 流：单行原子追加、按段读取、倒序读取；WAL 删除 |
| `state.ts`：实体快照折叠 | 投影注册表与内置投影 |
| `transcript.ts` 的 `Transcript.fold` | 投影机制的一部分 |
| `kernel.ts` 的收件箱、台账、任务 | 会话流里的事件加 `tasks`/`ledger` 投影 |
| `lifecycle.ts` 的观察事件 | 订阅事件流；裁决点保留 |
| `migrate.ts` | 删除 |
| `context/<sha>.txt` | `blobs/` |
| `History.page` | 读 `conversation` 投影，以 `seq` 为游标 |

## 9. 实施步骤

1. **存储层**：流（单行提交、`seq`、倒序和按段读取）、blob、manifest 与 `requires` 检查、宽容读取。`@xsb/store` 重写，带单元测试。
2. **投影机制**：注册表、重放、快照与作废、增量折叠、上抬函数注册。
3. **中枢迁移到事件**：会话流取代 `SessionRec`、收件箱、台账、任务和对话记录文件；内置投影；删除 `migrate.ts` 和 WAL。
4. **钩子并入事件流**：观察钩子改为订阅事件类型前缀；文档 HUB-LIFECYCLE-HOOKS.md 同步。
5. **扩展接口**：`append`、`register`、`blobs`，补插件测试。
6. **桌面端**：历史分页用 `seq` 游标；清理按旧格式读取的代码。

每一步单独提交，跑全量测试；另加“未知事件类型和字段不影响打开与投影”的兼容测试。
