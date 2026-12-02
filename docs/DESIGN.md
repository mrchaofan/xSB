# xsb 设计说明

> 历史设计记录。当前的会话约定见[会话与待办清单](SESSIONS.md)，后端向用户显示的表单见[向用户提问](ASK.md)。

xsb 在一个工作区中管理多个主 Agent。每个 Agent 是一个长期存在的主会话，有自己的对话历史和模型后端；用户直接和它对话。中枢里只有用户的任务：用户在会话里说的第一句话成为该会话的用户任务，Agent 之间不互相派发工作。

## 1. 总体结构

```
 编辑器 / 其他 ACP 客户端 ──stdio──▶ xsb acp ─┐
 xsb chat / send / watch ───────────────────┤  ACP v2 + 扩展
                                            ▼
                                   ┌─────────────────┐
                                   │    Hub 守护进程   │  .xsb3/ 下的事件流 + 投影
                                   │  会话 · 邮箱 · 任务 │
                                   └────────┬────────┘
                                            │ ACP v2 + 扩展
                                            ▼
                              后端 Agent 进程（claude / codex / 封装的三方 agent …）
```

- **Hub** 是唯一的常驻进程，持有所有后端进程和全部状态，按需自动启动。
- **对外**它是一个标准 ACP agent。不懂扩展的客户端把它当普通 agent 用；懂扩展的可以选 Agent、插话、观察任务。
- **对内**它是每个后端的标准 ACP client。Agent loop 完全由后端自己跑，Hub 不实现。

同一份 JSON-RPC 实现（[jsonrpc.ts](../packages/protocol/src/jsonrpc.ts)）承载这两条链路。

### 1.1 代码结构：依赖只向下

```
@xsb/cli        xsb 命令。只是 Hub 的一个 ACP 客户端
@xsb/desktop    桌面应用（Electron）。同样只是 Hub 的一个 ACP 客户端，见 GUI.md
   │
@xsb/hub        Hub 守护进程：会话与回合、后端进程、用户任务与台账、权限
   │      │
   │   @xsb/store      只追加的 JSONL，一行一次提交，单行即原子；不了解 Hub 的任何概念
   │      │
@xsb/protocol   线上的一切：JSON-RPC、用到的 ACP 类型、ACP 扩展及其数据形状、错误码
```

| 库 | 职责 | 不做什么 |
| - | - | - |
| [@xsb/protocol](../packages/protocol) | 两个进程之间说的每一句话的定义 | 不含任何行为；不依赖其他库 |
| [@xsb/store](../packages/store) | 事件流（只追加 JSONL，单行提交原子；不跨文件）、投影、blob 与 manifest 的持久化 | 不知道日志里记的是什么 |
| [@xsb/hub](../packages/hub) | 系统的全部行为 | 不实现 agent loop；不依赖 CLI |
| [@xsb/desktop](../packages/desktop) | 窗口里的交互（[GUI.md](GUI.md)） | 与 CLI 相同；也不依赖 CLI |
| [@xsb/cli](../packages/cli) | 终端上的交互 | 不读写 `.xsb3/` 下的状态，一切经 ACP |

约束：下层不引用上层。Hub 的守护进程是 `@xsb/hub` 自己的入口（`xsb-hub`），不经过 CLI。CLI 与 Hub 之间共享的数据形状（`AgentInfo`、`Task`）定义在 `@xsb/protocol`，因为它们是 ACP 扩展的一部分。

Hub 内部按"谁拥有什么"分模块（[packages/hub/src](../packages/hub/src)）：

| 模块 | 拥有 |
| - | - |
| `hub.ts` | 组合根：Agent、会话、已连接客户端的登记，两个 socket 的生命周期 |
| `acp-server.ts` | 对外的 ACP agent：一个已连接客户端的全部请求处理 |
| `session.ts` | 一个会话的回合引擎：排队、turn 状态机、插话、用户停止，后端输出与请求归属哪个 turn；向台账报告输入的去向。不区分后端 |
| `binding.ts` | 会话的后端绑定：恢复或新建后端会话、交接、模型设置、原生压缩，撤销与释放 |
| `budget.ts` | 会话的上下文容量：用量与估算、续接阈值、提示预算与超长输入落盘、请求前缀（常驻指令、提示、交接） |
| `runs.ts` / `background.ts` | 后端的 run（开始、认领、结束、插入窗口）；工具调用、终端与后台列表的来源 |
| `feed.ts` | 会话写进对话记录、推给客户端的内容（含用户输入的待送达、已送达、已丢弃），以及输入框的控件（`SessionControls`：后端的设置与命令、上下文用量、可停的后台工作、提示建议） |
| `backend.ts` / `backends.ts` | 一个后端进程：链路末端，握手、能力、补齐缺的能力，对上提供统一的 `prompt`（所有输入都走 `session/prompt`，插话也是）/ `cancel` / `cancelBackground` / 每个 Agent 至多一个进程的进程池 |
| `kernel.ts` / `hooks.ts` | 与后端无关的内核：用户任务、收件箱、停止、台账（[KERNEL.md](KERNEL.md)）；裁决点的引擎（[HUB-LIFECYCLE-HOOKS.md](HUB-LIFECYCLE-HOOKS.md)），观察即订阅事件流（`Hub.on`） |
| `extensions.ts` | 进程内扩展的接口：写自己命名空间的事件、注册投影、观察、blob（[STORAGE.md](STORAGE.md) 第 5 节） |
| `delivery.ts` | 用户的动作（说话、停止、重启结算）依次交给内核和会话 |
| `requests.ts` | 把后端的权限请求、表单和 URL 交互转给人 |
| `prompts.ts` | Hub 对模型说的所有文字 |
| `state.ts` / `projectors.ts` | 事件流与投影：一次提交一个流、事务内的簿记视图、跨会话的任务/收件箱/台账表 / 簿记投影（智能体、会话登记、会话记录、任务、收件箱、台账） |
| `daemon.ts` | 后台进程：独占一个项目、启动、停止 |
| `config.ts` / `paths.ts` | 机器配置、项目配置与插件信任记录，各一份 schema（读时略去无效字段并报告，写时拒绝）/ `.xsb3/` 的布局与 manifest |
| `archive.ts` | 归档：主会话的归档、恢复与七天无消息自动归档，只改 Agent 的元数据 |
| `plugins.ts` | 插件：三处同构的插件文件夹、`.mcp.json` 解析、项目插件的确认与指纹 |
| `tool-context.ts` / `publications.ts` | 给插件进程的本地 socket：只读的运行状态（turn 身份与起止，不能投递）/ 插件向主会话发布 Markdown（见 2.1） |
| `context.ts` | 放进模型上下文的内容的共用准入：上下文超长判定、token 估算、超长内容落盘并给引用 |
| `lock.ts` | 由操作系统持有的文件锁（SQLite 独占事务），进程一结束即释放（见 5） |
| `air-compat.ts` / `codex-config.ts` / `prompt-capabilities.ts` | 后端兼容的窄边界：AIR 握手与旧提示建议格式 / 每个 codex-acp 进程的配置 / 原生技能引用的位置约定 |
| `util.ts` | 版本号、不传给子进程的环境变量（`withhold`）、id 等小工具 |
| `transcript.ts` / `history.ts` | 会话流里的对话：事件到客户端更新的映射、大内容进出 blob、交接与任务记录读的 `transcript` 投影 / 桌面的历史分页、图片与文件列表（`files` 投影） |

## 2. 接入后端

### 2.1 配置：两个文件

全局目录是当前用户在本机的 `~/.xsb2_global/`；`XSB_HOME` 只能设为非空绝对目录，并与项目数据目录分离。`config.json` 保存后端、限额和插件开关；项目插件批准写入独立的 `trust.json`（项目路径、名称、内容指纹、批准/撤销时间）。所有配置写入者用同一个跨进程文件锁完成读改写，临时文件 fsync 后原子替换，并保留最近有效配置。读取时无效字段和不认识的限额名称略去并给出诊断，写入时拒绝；损坏配置采用有效快照并提供诊断，不能重新启用原先禁用的插件；`trust.json` 损坏时视为没有任何批准，不用快照顶替；后端条目分别校验，限额联合检查预留预算小于输入预算。桌面设置页可导出/导入全局配置、插件文件、界面偏好和渠道选择，凭证、批准记录及机器生成的启动器不随备份转移。

| 文件 | 字段 | 含义 |
| - | - | - |
| `~/.xsb2_global/config.json`（这台机器） | `backends.<名称>.command` | 启动该后端的可执行文件，按 PATH 查找 |
| | `backends.<名称>.args` | 启动参数 |
| | `plugins.<名称>.enabled` | 在这台机器上停用某个插件（见下） |
| | `backendLimits.<后端>.<限额>` | 按后端区分的上下文限额（续接阈值、提示预算、预留余量、上下文恢复重试，见 [config.ts](../packages/hub/src/config.ts) 的 `BACKEND_LIMITS`） |
| | `consultUser` | 关键决策是否征询用户的默认值 |
| `<项目>/.xsb3/config.json`（这个项目） | `language` | Agent 的工作语言（`en` 或 `zh-CN`），见 3.4 |
| | `autoArchive` | 七天无消息自动归档主会话，默认开 |
| | `consultUser` | 覆盖这台机器的征询默认值 |
| | `plugins.<名称>.enabled` | 在这个项目里停用某个插件 |

**插件（工具服务，MCP）**（[plugins.ts](../packages/hub/src/plugins.ts)）：每个插件一个文件夹，放在三个结构相同的插件文件夹里——应用自带 `<应用>/plugins/<名称>/`（在代码旁边的 `dist/plugins`，中枢按自身位置相对找到，不靠环境变量或绝对路径，不在 asar 内）、这台机器 `~/.xsb2_global/plugins/<名称>/`、项目 `.xsb3/plugins/<名称>/`。内置插件和用户添加的插件完全同构，区别只是插件文件夹在哪；后面的同名代替前面的。插件文件夹采用各智能体程序通用的结构：`.mcp.json` 按 MCP 客户端的通用写法声明工具服务（`{"mcpServers": {"<服务名>": {"command", "args", "env"}}}`，网络服务写 `{"type": "http", "url", "headers"}`；也可以省去 `mcpServers` 这一层），`README.md` 给人看；`commands/`、`agents/`、`skills/`、`hooks/` 目前不读。一个插件可以有多个服务，服务名是 `.mcp.json` 里的键（两个插件的服务同名时取后面的）。插件里不写自己的位置：以 `./` 开头的命令或参数是插件文件夹里的文件，`${CLAUDE_PLUGIN_ROOT}` 是插件文件夹（与为 Claude Code 写的插件一致），`${变量名}`、`${变量名:-默认值}` 取中枢的环境变量；命令 `node` 指应用自带的 Node。给模型的说明由服务自己在 MCP `initialize` 的 `instructions` 里给出，系统提示词只列服务名。内置的 browser 也是这样的文件夹（`.mcp.json` 启动打包出的 `./server.mjs`）。添加插件就是放入文件夹，重启桌面端或调用 `_dev.xsb/tools/apply`；中枢在启动后端时读取，按名称排序，工具与提示词不变的会话不会被重启。项目插件随项目走，要在这台机器上确认（按项目路径、名称、`.mcp.json` 以及它启动时用到的插件文件夹内文件的内容算指纹，任一改动都要重新确认；这些文件再加载的其他文件不在指纹内）后才启动。文件夹缺失或被删、`.mcp.json` 缺失或格式错误、名称不合规、配置文件损坏，都只让那个插件标为"无法使用"并跳过，不影响会话和桌面端。

两个文件各有一个 `version`，只表示该文件自身的格式。后端只在全局定义，项目不能覆盖；Agent 用后端的**名称**引用它（project 流里 `xsb.agent.created` 的 `agent.backend`）。两个文件都是每次使用时读取，修改后不必重启 Hub。

#### 插件向主对话发布 Markdown

绑定到会话的本地 stdio 插件可以把自己的结果转换为 Markdown，直接发布给用户。Hub 向已启用的插件进程提供 `XSB_TOOL_CONTEXT_SOCKET` 和专用的 `XSB_CONVERSATION_TOKEN`。插件连接该 socket，每行发送一个 JSON-RPC 消息，读取同一请求 ID 的响应。示例中的 token 取自进程环境。

```json
{"jsonrpc":"2.0","id":1,"method":"_xsb/conversation/publish","params":{"token":"<XSB_CONVERSATION_TOKEN>","idempotencyKey":"inspection-42","markdown":"## 检查结果\n\n全部通过。"}}
```

成功时返回 `result.id`。同一主会话中的同一插件用原键和原文重试，会拿到同一 ID，重启后也有效。同键提交不同正文会报错。来源取自 Hub 已绑定的插件身份。插件发布到它所绑定的主会话。发布凭据随绑定失效。只读的 `XSB_TOOL_CONTEXT_TOKEN` 只用于查询运行状态。

请求参数限于上例三个字段。正文始终作为 Markdown 展示，即使其中有形似 JSON 事件的文本。Hub 生成带版本、稳定 ID 和来源的展示记录，持久提交后推送给客户端。该接口不授予代发用户或 Agent 消息、创建 turn、标记步骤起止或调用工具的能力。历史投影沿用提交时的正文，旧 ACP 对话记录沿用原格式读取。

#### 进程内扩展

插件文件夹是另一个进程。要记录自己的事实、维护自己的视图、观察中枢的事件，用进程内扩展：嵌入 `@xsb/hub` 时在 `new Hub(project, { extensions })` 里给出，名字与插件同一规则，事件写在 `ext.<名称>.*`。接口与权限见 [STORAGE.md 第 5 节](STORAGE.md#5-扩展点)。

### 2.2 优先用官方 ACP 封装，只说 ACP v2

Hub 对后端和对客户端都只说 ACP v2（草案，claude-agent-acp 0.107、codex-acp 2.6 都已实现，见 [KERNEL.md](KERNEL.md) 2）。内置两个后端，都是各家自己的 ACP 入口：

| 名称 | 命令 | 来自 |
| - | - | - |
| claude | `claude-agent-acp` | `@agentclientprotocol/claude-agent-acp` |
| codex | `codex-acp` | `@agentclientprotocol/codex-acp` |

Gemini CLI（0.68）和 Grok（1.0.88）的 ACP 入口只说 v1，不内置；全局配置里可以登记任何说 v2 的 agent。说 v1 的会在握手时被拒绝（`backend_incompatible`）。

代码里没有按厂商分支。插话、扣住、插入回执、工作状态是 v2 本身的，各后端由自己实现；Hub 只看后端在 `initialize` 里报告的能力，缺什么补什么，补齐发生在 `backend.ts` 和会话绑定处：

| 能力 | 有 | 没有 |
| - | - | - |
| `session.systemPrompt` | 说明文字作为系统提示词追加 | 拼在该会话第一条 prompt 前面 |
| `session/resume`（v2 的基本能力） | 进程重启后恢复原会话 | 恢复失败时新开会话，并交接对话（见 4） |
| `session.additionalDirectories` | 把共享目录挂进去 | 只在说明文字里给出绝对路径 |
| `session.prompt.image` | 图片原样送达 | 换成一句"这里附了一张图片，你看不到"，其余内容照常；对话记录里保留原图 |

### 2.3 没有 ACP 入口的三方 agent

xsb 不自带三方 agent 的封装库。对 Hub 来说后端只有一个契约："一条在 stdio 上说 ACP v2 的命令"。没有 ACP 入口的 agent 由用户自己（或其发布方）包一层 ACP v2 程序，在 `~/.xsb2_global/config.json` 里登记为普通后端（`command`、`args`），由同一份代码启动、调度、报错（[backend.ts](../packages/hub/src/backend.ts)），配置里也没有区分官方入口和封装的字段。封装没声明的能力，Hub 按 2.2 的表同样补齐，所以"补能力"的代码只有一份。Hub 的测试夹具（[packages/hub/test](../packages/hub/test)）里有一个这样的三方 agent。

### 2.4 xsb 不管的事，以及错误码

xsb 只负责启动后端，**不安装、不登录、不决定权限**：

- 不安装：命令不在 PATH 上就报错，不会 `npx` 下载。（桌面应用自带 claude 和 codex 的 ACP 封装，并在启动 Hub 之前把它们放到 PATH 上；claude、codex 程序本体只在用户操作时从官方渠道装进应用自己的目录，不改用户的 shell 配置和 PATH，见 [CLI_SETUP.md](CLI_SETUP.md)。）
- 不处理凭据：配置里没有 env 或密钥字段，后端进程原样继承启动 Hub 时的环境，登录状态用各后端自己的 CLI 和设置。
- 不决定权限：是否询问、是否 bypass 是后端自己的设置。后端若发来权限请求，Hub 一律转给人（见 4）。

后端相关的失败都带错误码（[errors.ts](../packages/protocol/src/errors.ts)），消息里写明是哪个 Agent、哪个后端：

| `error.code` | `error.data.reason` | CLI 退出码 | 何时 |
| - | - | - | - |
| -32000 | `auth_required` | 10 | 后端报告未登录（ACP 标准码） |
| -33101 | `backend_not_installed` | 11 | 启动命令不存在 |
| -33102 | `backend_start_failed` | 12 | 进程在握手完成前退出；附退出码和 stderr 末尾几行 |
| -33103 | `backend_unknown` | 13 | Agent 引用的后端名在全局配置里没有 |
| -33104 | `backend_incompatible` | 14 | 后端的 ACP 协议版本不是 v2 |

判断请用 `data.reason`：`-331xx` 这一段在 ACP 里没有保留给扩展的约定，将来可能与别的扩展重号。

### 2.5 给人看的报错：原因加事实

Hub 不知道读报错的人用什么语言，所以它不负责措辞。凡是要给人看的报错（上表的五种，以及其他二十来种）都带 `data.reason` 和这件事的事实；`message` 是英文措辞，留给不认识 `reason` 的客户端。

原因、每种语言的措辞、以及把一个错误按语言说出来的函数 `explain(e, language)` 都在 [errors.ts](../packages/protocol/src/errors.ts)，CLI 和桌面应用共用这一份。调用方用错了协议的报错（参数形状不对之类）不带 `reason`，保持英文：它们是写给开发者的。

## 3. ACP 扩展

规则：**一种功能一个扩展，所有 ACP 链路共用同一份定义**（[ext.ts](../packages/protocol/src/ext.ts)）。ACP v2 本身有的（工作中再发消息、插入回执、工作状态）直接用，不再自定义。线上约定遵循 ACP Extensibility：自定义方法以 `_` 开头，自定义数据放 `_meta`，能力在 `initialize` 的 `_meta` 里通告。

| 功能 | 扩展 | 对外（客户端 → Hub） | 对内（Hub → 后端） |
| - | - | - | - |
| 多 Agent 寻址与目录 | `dev.xsb/agents` | 选 Agent、增删查、状态通知 | 不适用（后端是单个 agent） |
| 后端清单 | `dev.xsb/backends` | 这台机器有哪些后端、是否已安装 | 不适用 |
| 任务观察与停止 | `dev.xsb/tasks` | 用户任务的列表、状态通知、用户停止任务 | 不适用 |
| 台账 | `dev.xsb/messages` | 每条消息的去向（模型看没看到） | 不适用 |
| 消息来源 | `_meta["dev.xsb/origin"]` | 标在 `user_message_chunk` 上 | 标在 `session/prompt` 上 |
| 语言 | `_meta["dev.xsb/language"]` | 客户端声明用户读哪种语言 | 不适用（写进系统说明，见 3.4） |

### 3.1 插话、停止与回执

**后端怎么接收工作中来的话**（以实际后端的代码为准）：

- claude-agent-acp 0.112.0：只有 `session/prompt`。空闲时开始工作；运行中对普通输入使用 `priority: now`，在安全边界插入当前工作；权限或提问回调尚未结束时改为 `later`。应答（`{ messageId }`）以插入为边界。
- codex-acp 2.12.0：标准 `session/prompt` 对普通输入先尝试注入当前执行，无法注入时再等待执行时机；控制命令等待独立执行。Hub 统一使用标准 prompt，不再调用 `_session/steering`。以 prompt 响应或可关联的回显结算插入，不能据此推断 LM 已理解。

**turn** 是 Hub 授权的输入和任务归属，**run** 是后端从 running 到 idle 的一次执行。一个 turn 可以承接多个 run；仍有 prompt 待确认插入时，按真实回执结算。

| # | 情形 | 结果 |
|---|---|---|
| 1 | 会话空闲，用户说话 | 开一轮。会话没有未结束的用户任务时，这句话成为该会话的用户任务（`Kernel.accept`） |
| 2 | 会话在工作，用户说话 | 立即单独发给后端，并入当前 turn（统一使用 `session/prompt`，由官方适配器优先尝试插入），不与任何输入合并，带自己的 messageId 和来源。会话有未结束的用户任务时，这句话属于它；没有时也不开新任务 |
| 3 | 同上，但上一批 prompt 后端还没回执（后端在启动或恢复，或已交出、还没应答） | 在中枢里等这批回执，然后发出；每个会话同时只有一批 prompt 等待插入 |
| 4 | 插话在这段工作结束前进了对话 | 属于这一轮；这一轮结束时完结的任务，结果里有它 |
| 5 | 后端报 `idle` 时，插话还没发出（被扣留，或后端以 -32800 明确未收；已发出、未回执的，这一轮等它的回执再结束） | 这一轮就此结束，它是下一轮的第一条，中枢用 `session/prompt` 发出；任务不在这一轮完结，延续到下一轮结束 |
| 6 | 用户停止（`session/cancel`） | 先在一个事务里冻结并结束本会话的任务（停止方是用户），撤回未读输入：排队中和已交出未回执的输入不转入下一轮，未交出的记为丢弃。提交后才向后端发 `session/cancel`。已进对话的留在对话里。`session/cancel` 只停前台：后端进程保留，后端的后台工作继续。被停 turn 迟到的授权或表单请求，按其 toolCallId 所在 run 的 turn 判定并取消。停止后的新请求等后端报告旧轮 idle 再执行；撤回写入持久化状态，重启也不恢复 |
| 7 | 后端 10 秒内不确认停止 | 关闭旧进程，下一轮以交接开新的后端会话 |
| 8 | 一轮失败（后端出错） | 没进对话的输入都不重发。没发出的记为丢弃，会话记录里追加 `_meta["dev.xsb/discarded"] = { messageId, origin, content }`（[ext.ts](../packages/protocol/src/ext.ts) 的 `Discarded`）；已发出、未回执的记为插入未确认（`insertion_uncertain`，原因 `uncertain`），任务按“插入未确认”失败。这时后端可能仍持有那份输入，因此关闭旧进程，下一轮在新进程恢复后端会话，旧输入的迟到执行不会被算进新的一轮 |
| 9 | 任务隐式完结（[KERNEL.md](KERNEL.md) 4） | 结果是任务交给模型起、到完结为止的完整经过，按时间顺序：智能体的每条消息全文，用户的插话全文，其他输入各一行，每次工具调用一行（名称、状态）；不含思考和工具输出，不含任务自己的说明。超过上限时，最后一条消息和用户插话保持全文，其余消息截短。`task.pre_complete` 可判为失败 |

每条输入的去向记在台账里（`Ledger`，[KERNEL.md](KERNEL.md) 8）：只有 prompt 应答或可关联的插入回显算插入回执；-32800 是未插入；输出和 idle 不证明插入。

### 3.2 多 Agent：`dev.xsb/agents`

```
通告   agentCapabilities._meta["dev.xsb/agents"] = { version: 1 }
选择   session/new 新建一个对话（params._meta["dev.xsb/backend"] 选后端），session/resume 打开已有的
标注   SessionInfo._meta["dev.xsb/agent"]、_meta["dev.xsb/main"]
请求   _dev.xsb/agents/list | set | migrate | delete | purge
通知   _dev.xsb/agents/update { agent }、_dev.xsb/agents/removed { id }
```

这台机器有哪些后端是 `dev.xsb/backends`：

```
请求   _dev.xsb/backends/list -> { backends: [{ name, command, args, installed, installHint? }] }
```

是否已安装由 Hub 回答，因为启动后端的是 Hub：客户端（尤其是桌面应用）的 PATH 可能与它不同。

客户端在 `clientCapabilities._meta["dev.xsb/agents"]` 声明后成为"观察者"：收到上面的通知，并且会收到**无人值守会话**的权限请求（见 4）。

不认识扩展的编辑器用 `xsb acp`（可加 `--project <目录>`）把 stdio 接到项目的 Hub 上，当作普通 ACP agent：`session/new` 新建一个对话（用默认后端），`session/resume` 打开已有的。`xsb acp` 只转发字节，不选 Agent。

### 3.3 来源标注：`dev.xsb/origin`

一个会话的输入可能来自用户或 Hub 自己，而 ACP 只有一种输入（用户消息）。来源写在 `_meta["dev.xsb/origin"]` 里：`{ kind: "user" | "system", messageId?, taskId?, turnId?, role?, steered? }`。不认识它的一方看到的就是一条普通用户消息。

**自己的输入何时进入会话。** 按 ACP 的惯例，客户端不会收到自己发出的输入。在 `capabilities._meta["dev.xsb/origin"]` 声明后，客户端自己的输入也会像别人的一样送给它，时机是它插入会话的那一刻。客户端在 `session/prompt` 的 `_meta["dev.xsb/origin"].messageId` 里给消息起名，回来的 `user_message_chunk` 和 `session/prompt` 的应答都带同一个 `messageId`。没有声明的客户端不收到自己的输入。

（ACP 的 Subagent Sessions RFD 里有 `session_message` 更新，语义相近，但仍是 Preview 且面向父子会话。等它稳定后，这个扩展可以换成它，改动集中在一处。）

### 3.4 语言：`dev.xsb/language`

语言有两处，各归各管：

| | 是什么 | 由谁决定 |
| - | - | - |
| 界面语言 | 窗口、命令输出、报错用什么语言 | 每个客户端自己：桌面应用取系统语言，CLI 取终端的 `LC_ALL` / `LC_MESSAGES` / `LANG`。没有对应文字表的语言用英文 |
| 工作语言 | Agent 对用户说话、写交付物用什么语言 | 项目：`.xsb3/config.json` 的 `language` |

```
声明   clientCapabilities._meta["dev.xsb/language"] = "zh-CN"
```

- 项目还没有工作语言时，取第一个声明了语言的客户端的；之后不再跟着客户端变，要改就改配置文件。这样在英文终端里跑一次 `xsb status`，不会把一个中文项目的 Agent 切成英文。
- 工作语言写在每个 Agent 的系统说明里：给人看的文字用这种语言，标识符（工具和参数名、路径、代码）保持原样。Hub 自己写给模型的规则仍是英文。
- 这不涉及后端的任何设置：模型、接口、会话模式仍由用户在各后端里自己决定，xsb 只是在系统说明里多说一句话。
- 目前支持 `en` 和 `zh-CN`（[ext.ts](../packages/protocol/src/ext.ts) 的 `LANGUAGES`）。加一种语言要补三处：`errors.ts` 的措辞、CLI 和桌面应用各自的文字表、`prompts.ts` 里按语言给出的文字。

## 4. 会话、回合与权限

turn、插话和停止的规范见 [turn 生命周期契约](TURN-LIFECYCLE.md)。模型启动时收到对应规则摘要（`prompts.ts` 的 `TASK_LIFECYCLE_RULES`），运行时校验负责强制执行。

上下文容量、轮内增长和安全恢复见 [上下文生命周期设计与实现记录](context-lifecycle-design.md)，已实现范围与配置列在第 13 节。

- **每个 Agent 只有一条对话：它的主会话。** 用户和它说话、中枢的通知都进这里，它的所有工作都在这里一轮一轮地做。用户因此看得到它在做的一切，插话、停止都作用于它正在做的事。
- 会话容量按用量、估算和窗口保守判断，最终合并输入也受总预算约束。跨轮更新释放旧进程，保留模型选项与增量交接；明确的容量拒绝且未观察到执行时可以在同一业务任务中有限恢复，不提前传播为任务失败。执行状态不明时禁止重放，提示核实。对话 id 保持不变，恢复、交接和执行证据持久化，旧桥接与迟到回执不能作用于新绑定。
- 过大的输入以带原文引用的摘录提供，模型可用后端文件工具从摘录给出的工作区路径检索原文。
- 一个会话至多一个有效 turn。用户在 turn 运行中说的话并入这一轮；空闲时说的话开新的一轮。
- **任务随回合结束（隐式完结）。** turn 以 `end_turn` 结束时，会话里开着的用户任务就结束，任务交给模型以来的完整经过就是结果（3.1 第 9 条），经 `task.pre_complete` 裁决，可判为失败。模型不需要调用任何工具。
  - 任务状态：`queued`（在会话队列里）→ `running`（输入已交给后端）→ 结束。
  - 后端出错、一轮失败时，会话开着的任务以 `error` 结束；回合因模型上限或拒绝而结束时记为 `failed`，结果是执行记录并注明结束原因。
  - Hub 重启后不重放：未插入的输入记为丢弃或插入未确认，已插入的按结果未知结算，任务都不自动恢复。
- 后端请求权限时，Hub 不做任何决定，一律转给人：先给正挂在该会话上的客户端，没有就给任意观察者，都没有就挂起等下一个客户端连上，期间该 Agent 状态显示为 `requires_action`。答不了的客户端（没有终端的脚本、重定向的 `watch`：它们不处理这个请求）被跳过，接着问其余的。只有一种情况 Hub 会代为拒绝：这一轮是某个客户端发起并且还在等它结束（脚本里的 `xsb send`），而此刻连着的客户端没有一个答得了，否则那个脚本会一直挂着。想无人值守，在后端自己的设置里放开。请求属于发出它的工具调用所在 run 的 turn；那个 turn 已结束或被停止时，迟到的请求直接取消。后台工作和无主 run 的请求归后端绑定，可跨 turn 和停止回答。

## 5. 存储

项目数据在 `.xsb3/` 下（设计见 [STORAGE.md](STORAGE.md)）：只有一种持久化，即只追加的事件流；其余状态都是投影，启动时由流（和可删的投影快照）重建（[state.ts](../packages/hub/src/state.ts)、[projectors.ts](../packages/hub/src/projectors.ts)）。旧的 `.xsb3/` 不读、不迁、不删。

```
.xsb3/
  manifest.json                     项目 ID、当前位置和先前位置、requires（读者必须理解的特性）
  config.json                       项目设置（机器设置在 ~/.xsb2_global/config.json）
  streams/project.jsonl             智能体与会话的登记、改名、归档、删除
  streams/sessions/<sid>.jsonl      一个会话里发生的一切：输入、任务、台账、turn、run、绑定、用量、边界、后端更新
  projections/<name>@<v>/…          投影快照（缓存，可整目录删除）
  blobs/<sha256>                    图片、超长输入、交接原文；事件里只放哈希
  agents/<id>/instructions.md       这个 Agent 是谁、怎么工作（可手改）
  desktop/outbox.json               桌面客户端按 messageId 保存的发件箱
  run/                              锁、pid、socket、日志、audit.jsonl（否决的审计：只写不读）
```

- **一次提交是一行**：一行里可以有多个事件，一次 write 加 fsync；崩溃留下的半行在下次打开时截掉，等于没发生。原子性靠单行，没有 WAL。命令在 `State.atomic` 里攒下事件，结束时每个流提交一次；事务内，台账、任务、收件箱、会话记录这些簿记投影已经反映本事务说过的事件。
- 每个命令只写一个流。确实要写两个流的（新建会话、删除会话、改后端），先写会话流，再写 project 流；project 没登记的会话流被忽略，下次启动删除（`State.prune`）。清理已删除的会话时 project 先忘掉它，再删它的流、快照和目录。
- 任一提交失败后 State 拒绝继续写入，Hub 撤销执行入口并退出；下次启动由流重建。
- `requires` 有不认识的项时项目以只读方式打开：读取（列表、历史、图片、文件）照常，所有写命令在 ACP 入口统一以 `read_only` 拒绝（[acp-server.ts](../packages/hub/src/acp-server.ts)）。
- Agent workspace 路径按项目相对、数据目录相对、外部绝对三类保存。项目移动保持会话和项目身份、解析旧文件链接，并以交接建立新 cwd 的后端会话；复制出的项目在打开时取得新的项目 ID。桌面草稿与侧栏状态按项目 ID 索引。
- 邮件只在持久化结算中消费，任务结束与邮件 ack 一起提交。重启不重放：未插入的输入记为丢弃或插入未确认，已插入输入按执行结果未知结算。
- **也可以让它不接着做。** 停止 Hub 的一方可以留下一个标记（`run/abandon`，`stopHub(paths, true)`）：下一次启动的 Hub 看到它，就把没做完的一切放弃再开始（[kernel.ts](../packages/hub/src/kernel.ts) 的 `restart`），标记随即删除。放弃按会话各是一次提交：未确认的邮件全部确认掉，没结束的任务记为 `interrupted`（停止方是用户）。不唤醒任何会话，因为那本身就是一轮，会把用户不想继续的事又做起来。标记是留给下一个 Hub 的，不是对当前这个的请求，所以不管当前这个怎么结束（包括被直接杀掉）都算数。桌面应用在用户确认"仍然退出"时用它（GUI.md）；`xsb hub stop` 不用，仍是下次接着做。
- 一个项目只有一个 Hub，因为 Hub 是这个项目日志的唯一写入者、Agent 进程的持有者、两个 socket 的监听者：两个 Hub 会各写各的日志、把同一封邮件跑两遍、互相抢走 socket。单例由内核保证，不靠文件内容：Hub 在运行期间持有 `run/hub.lock` 上的文件锁（[lock.ts](../packages/hub/src/lock.ts)），进程不管怎么结束（包括被强杀、断电）锁都随之释放，所以没有"残留的锁"要判断，也没有接管的竞争。同时启动的第二个 Hub 拿不到锁，在碰到 socket 和日志之前就退出。`run/hub.json` 只说明持锁的是谁（pid、启动时间），只在锁被持有时才作数：Hub 被强杀后它会留下，里面的 pid 可能已经是别的程序，`xsb hub status` / `stop` 不会把它当成 Hub。Node 没有自己的 `flock`，标准库里够得着的文件锁只有 SQLite 的：对一个空数据库开独占事务（`node:sqlite`），POSIX 上是 fcntl 锁，Windows 上是 LockFileEx。

## 6. 已验证与未验证

`npm test`（各库有自己的测试）：

- `@xsb/store`：流的单行提交、末行写坏截断、分段与倒序读取；投影的重放、快照与作废、上抬函数、订阅。
- `@xsb/hub`，storage：写入一批事件后重启，从流重放与从快照恢复的投影都与重启前相同；末行写坏截断；只读模式下读取照常、写命令被拒；中断的创建与清理在下次启动收尾。
- `@xsb/hub`，Kernel 单测（不起任何进程）：统一收口、裁决链否决与 fail-closed、投递去向（插话、轮次、丢弃）、隐式完结与 `task.pre_complete`、用户停止与确认后落账、台账的推进、观察者的隔离与死信、重启不重放、放弃。
- `@xsb/hub`，turns / stop / elicitations 与端到端（真实 Hub、真实 socket，后端用脚本化的 mock ACP v2 agent，分立即插入与扣住两种）：一个会话至多一个有效 turn、用户插话并入当前 turn、串行插入回执、停止撤回未读输入并保留后端进程、旧 turn 迟到的授权与表单请求被取消、失败后在新进程恢复且不重复输入、上下文边界与交接、重启后状态重建与历史回放、五种后端错误码、测试夹具里的三方 ACP agent。
- `@xsb/cli`：真实的后台 Hub，经 ACP v2。按需启动、开关参数解析、退出码、同一项目拒绝第二个 Hub、停止后状态保留。

未验证：

- 真实的 claude、codex 后端在 ACP v2 下的完整流程只做过冒烟验证（`packages/hub/test/live-smoke.ts`）。
- 工作语言只验证了写进系统说明；真实模型是否始终用它写交付物，没有验证。
- 没有接过真实的三方 agent。

## 7. 已知取舍

- Hub 对后端不提供 `fs/*` 和 `terminal/*`，Agent 用自己的文件和命令工具。
- 项目的工作语言定下后不随客户端变化；换语言要手改 `.xsb3/config.json`，并重启 Agent 才对已有会话生效。用户直接写的说明不翻译，写的是什么语言就是什么语言。
- CLI 的语言取自终端的环境变量，可能与系统语言不同（不少终端固定为 `en_US.UTF-8`）。
- Agent 默认都在项目目录（`.xsb3/` 的父目录）里工作，能直接用用户放在项目里的材料，也互相看得见对方的改动。草稿和中间文件放在自己的 `agents/<id>/scratch/`，会话记录由 Hub 写进 `.xsb3/`，与工作目录无关。对外 `session/new` 的 `cwd` 不改变 Agent 的工作目录。
- Hub 面向本机单用户：能连上 socket 的客户端可以操作任何会话。
- 后端扣住的消息（codex）要等它当前的工作结束才进入；用户的话也一样，只是排在扣着的其余消息之前。
- 删除 Agent 不删除它的目录和会话记录；同名重建会接上原来的主会话。
