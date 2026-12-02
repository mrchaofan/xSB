# xSB Hub

每个项目有一个本地 Hub。CLI、Electron 与其他 ACP v2 客户端通过项目套接字连接。每次 `session/new` 创建独立主会话，`session/resume` 打开同一个 ID。

| 模块 | 职责 |
| --- | --- |
| `acp-server.ts`、`session.ts` | 客户端协议、单执行 turn、输入回执、上下文及后端隔离；保存、转发和清除待办清单 |
| `history.ts` | 历史分页（不含已被替换的待办清单更新）与文件列表 |
| `kernel.ts`、`delivery.ts` | 用户任务、收件箱、台账与停止；用户动作先交内核持久化、裁决，再交会话执行 |

全局后端定义位于 `~/.xsb2_global/config.json`，可通过 `XSB_HOME` 指定目录。项目配置位于 `.xsb3/config.json`。状态是 `.xsb3/streams/` 下的事件流和由它们折叠出的投影（docs/STORAGE.md）。桌面的文件列表由会话流中成功的 ACP v2 文件变更折叠而来（`files` 投影）。

运行 `npm test -w @xsb/hub` 可验证 turn、停止、内核、存储及真实 ACP/MCP 进程。会话约定见[会话与待办清单](../../docs/SESSIONS.md)。

`packages/hub/test/live-smoke.ts` 用已配置的真实后端做冒烟验证，运行前设置 `XSB_LIVE_BACKEND=codex` 或 `claude`。
