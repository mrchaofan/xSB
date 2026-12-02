# 会话与待办清单

每次新建会话都会创建一个主 Agent。工作区可以保存多个主会话，它们各自拥有对话历史和模型后端，Agent 使用工作区中的文件。

主对话可在左栏右键菜单中重命名；名称会持久保存，后端生成的标题不再覆盖用户设置的名称，正在执行时也可改名。

首次用户输入先提供一个短的临时名称，Claude 和 Codex 适配器生成的名称通过 `session_info_update.title` 接管；标题在 turn 结束后到达也立即广播到界面。自动名称去掉多余空白并限制为 64 字符，空标题和系统提示词标题不采用。新建时指定名称或手动重命名都受保护。

用户起的名字记在 project 流（`xsb.session.renamed`，新建时随 `xsb.session.created`），自动名称记在会话流（`xsb.title.set`）；有用户的名字时它优先。

## 待办清单

Claude Code（`TodoWrite`、`TaskCreate` 等）和 Codex（`update_plan`）的待办清单经各自的 ACP 适配器以 ACP v2 的 `plan_update` 和 `plan_removed` 上报，客户端无需声明能力。`plan_update` 整张替换一个 `planId` 的计划：`items` 类型带条目（`content`、`status`、`priority`），`markdown` 类型带正文。条目状态由模型调用工具改变，取值为 `pending`、`in_progress`、`completed`、`cancelled`。`plan_removed` 移除一个 `planId`。

Hub 在会话记录 `SessionRec.plans` 中按 `planId` 保存每张待办清单（非 `markdown` 类型）的最新内容，重启后仍在，并把更新实时转发给客户端。新的后端会话不持有旧清单，因此换后端、上下文续接到新后端会话、恢复失败重建以及用户清空上下文时，Hub 为每张清单发出 `plan_removed` 并清空记录。同一后端会话内的原生上下文压缩不清除清单。

历史分页（`_dev.xsb/history/page`）返回 `plans` 快照表示当前的待办清单，分页本身不包含历史上的清单更新，之后的变化实时推送。桌面在输入框上方显示当前的待办清单，随模型更新。

`markdown` 类型的计划（Claude 经 ExitPlanMode 批准的计划，`planId` 为 `plan-mode`；Codex Plan 模式提出的方案，`planId` 为方案的条目标识）是智能体说过的话，不是待办：它留在对话中出现的位置，不进 `SessionRec.plans`，`plan_removed` 和换后端会话都不移除它。同一 run 内同一 `planId` 的更新是同一份计划的修订（Codex 流式输出方案），历史分页只保留最后一版；不同 run 的是另一份计划（Claude 每份批准的计划都用 `plan-mode`）。判定见 `isMarkdownPlan` 和 `markdownPlanKey`（`@xsb/protocol`）。桌面把它显示为对话中的一张“计划”卡片。

## 文件

桌面「文件」面板列出当前主会话通过后端工具成功生成或修改的本地文件。Hub 从 ACP v2 的 `tool_call_update` 读取结构化 `diff.changes`，按 `toolCallId` 合并分段更新，在工具成功后采用变更。同一路径只显示一项，移动会更新路径，删除会将路径移出列表。

Claude 的 `NotebookEdit` 和向空文件写入内容的 `Edit` 有时只提供工具名和结构化输入路径，此时按成功调用的目标收录。Codex 生图结果带有已保存的本地路径时也会显示。工具只上报命令、读取位置或内联图片时，无法据此确认生成了哪个文件。列表从会话事件重建，文件直接从原位置打开。

## 输入接收与插入回执

输入接收与历史记录持久提交后投递，每会话一批在途 prompt 等待 ACP 插入回执。用户插话并入运行中的 turn，回执到达即可续发，不等待整个 turn 结束。尚未交给后端的排队输入可以取消。用户停止撤回未读输入，只停前台工作，后端进程保留。

重启前未确认的输入终结且不补发，不恢复原邮件、不加入欠交清单，也不将原文再次注入。详见 [turn 生命周期契约](TURN-LIFECYCLE.md) 和 [输入投递](INPUT-DELIVERY.md)。
