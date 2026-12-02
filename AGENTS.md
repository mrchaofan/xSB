# xSB 开发约束

修改消息、队列、停止、后台工作或上下文恢复时，先阅读：

- [turn 生命周期契约](docs/TURN-LIFECYCLE.md)
- [上下文生命周期设计与实现](docs/context-lifecycle-design.md)

保持一个会话至多一个有效执行 turn。任务只由用户发起；用户输入并入运行中的 turn，空闲时开新 turn。

用户停止先持久化再取消后端，清理旧的未读输入；停止只结束前台工作，不关闭后端进程，后端的后台工作继续。以 ACP 插入回执定义输入消费；后端的响应与请求按 run 和 toolCallId 归属到 turn，已结束 turn 的请求取消，不能落到新 turn 上。

同步维护 `packages/hub/src/prompts.ts` 中注入运行模型的 `TASK_LIFECYCLE_RULES`。用 `turns.test.ts`、`stop.test.ts`、`kernel.test.ts`、`elicitations.test.ts` 和 ACP 端到端测试验证相关不变量；文档和提示词不能替代运行时校验。
