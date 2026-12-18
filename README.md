# xSB

xSB 在一个工作区中管理多个独立的 Agent 会话。CLI 和 Electron 连接同一个 ACP v2 Hub，可以打开同一个会话。需要 Node.js 22.18 或更高版本。

## 结构

npm workspaces 的 monorepo，五个库，依赖只向下（cli 与 desktop 并列，互不依赖）：

| 库 | 职责 |
| - | - |
| [@xsb/desktop](packages/desktop) | 桌面应用（Electron），Hub 的一个 ACP 客户端；设计见 [docs/GUI.md](docs/GUI.md) |
| [@xsb/cli](packages/cli) | `xsb` 命令，Hub 的一个 ACP 客户端 |
| [@xsb/hub](packages/hub) | Hub 守护进程：会话与回合、后端进程、用户任务与输入台账、权限 |
| [@xsb/store](packages/store) | 只追加的 JSONL 日志，一行一次提交 |
| [@xsb/protocol](packages/protocol) | 线上定义：JSON-RPC、ACP 类型、ACP 扩展、错误码 |

## 使用

在仓库执行 `npm install` 后可以运行下列命令。其他工作目录可使用本仓库的 `packages/cli/bin/xsb`，也可传入 `--project DIR` 指定项目。

```bash
npx xsb init
npx xsb backends
npx xsb session new "短片制作" --backend codex
npx xsb sessions
npx xsb chat SESSION_ID
```

`xsb chat` 省略 ID 会新建会话。用 `xsb send SESSION_ID "这版用了哪张底图？"` 向会话发送一条消息。

```bash
npm start -w @xsb/desktop
```

桌面左栏列出主会话。对话中显示模型当前的待办清单，随模型更新。右栏「文件」列出本会话通过后端工具成功生成或修改的文件，可直接预览。旧角色工作区的历史不会导入新会话。[会话与待办清单](docs/SESSIONS.md)

在桌面端「设置 → 模型后端」里，点 Codex 或 Claude Code 卡片的「自带密钥 (BYOK)」，分别填写 API 密钥，可选填接口地址和模型 ID。设置仅供这台设备上的 xSB 使用，不改终端或两个程序的全局配置。新对话立即使用，已打开的对话可在重启 xSB 后使用。[配置与移除密钥](docs/CLI_SETUP.md#自带密钥-byok)

Claude 和 Codex 向用户提问时，桌面端在输入框上方显示问答卡片，可以提交答案或跳过。支持异步提问的 Codex 模型还可以在用户回答前继续其他工作。[向用户提问](docs/ASK.md)

## 开发

```bash
npm test
```

```bash
npm run typecheck
```
