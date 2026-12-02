# @xsb/store

新存储（见 docs/STORAGE.md）：流、blob、manifest 和投影。下面的 `Store`（多文件 JSONL 加 WAL）是旧实现，中枢迁到事件后删除。

## 流与投影

```ts
import { Streams, Projections, Blobs, openManifest } from "@xsb/store";

const { manifest, readOnly, missing } = openManifest(".xsb3", { id, root }); // requires 里有不认识的项 → 只读
const streams = new Streams(".xsb3/streams", { readOnly, onCorrupt });     // 一行一次提交：{seq, ts, events}
const projections = new Projections(streams, ".xsb3/projections", { onError });
projections.register(projector);                     // 先注册，再投影
projections.upcast("xsb.input.accepted", 1, toV2);   // 读取时把旧版事件逐级上抬
projections.on("xsb.turn.", observe);                // 提交后按顺序分发
projections.append("sessions/s1", [{ type: "xsb.turn.started", data }]);  // 落盘、折叠、分发
projections.view("sessions/s1", projector);          // 首次使用时从快照加流尾重放
projections.close();                                 // 写快照
new Blobs(".xsb3/blobs").put(bytes);                 // → sha256
```

- 一次提交是一行，一次 write 加 fsync；末行写坏或不是合法提交，打开时截掉（只读打开时只是不读）。中间的坏行跳过，经 `onCorrupt` 报告。
- 流 `a/b` 存在 `a/b.jsonl`；超过分段大小（默认 64 MB）后续写 `a/b/000002.jsonl`…，读取不感知分段。`readBackward` 从文件尾按块读，读到想要的就停。
- 快照 `projections/<name>@<version>/<流名编码>.json` 是 `{seq, ts, state}`，只是缓存：版本不符、损坏、`seq` 超过流尾、或流在 `seq` 处的提交不是当初那条（`ts` 不符），就从头重放。离上次快照累计 `snapshotEvery`（默认 1000）次提交时自动写，`close` 时也写。投影状态必须能 JSON 往返。
- 投影器、上抬函数、订阅者或快照写入出错，经 `onError` 报告，不影响写入和其他消费者。

## 旧 Store

只追加的 JSONL 事件日志，外加一个让"多个文件一起改"变成原子操作的预写日志（WAL）。不依赖其他库，也不知道日志里记的是什么：Hub 的状态如何从日志折叠出来，是 `@xsb/hub` 的事。

## 使用

```ts
import { Store } from "@xsb/store";

const store = new Store("/path/to/project/.xsb2"); // 所有逻辑文件名都相对这个目录
store.recover();                          // 启动时调用一次，在读任何状态之前

store.append("agents.jsonl", { op: "put", agent });   // 单文件：追加一行并落盘
store.append("log.jsonl", rec, false);                // 不强制落盘（如会话记录）

store.tx([                                            // 跨文件：全有或全无
  { file: "tasks.jsonl", rec: { op: "put", task } },
  { file: "mailbox.jsonl", rec: { op: "ack", id } },
]);

for (const rec of store.read("tasks.jsonl")) apply(rec);   // 重放

store.rewrite("memory.jsonl", compacted);             // 用压缩后的内容原子替换整个日志
```

## 保证

- **单文件修改**就是追加一行。崩溃留下的半行在下次打开时被截掉，读取时也会跳过：没写完就等于没发生。
- **跨文件修改**（`tx`，两条及以上）是 redo log：
  1. 把整组记录写进 `wal.jsonl` 并落盘；
  2. 逐条追加到各自的文件，每条带标记 `_tx: "<事务>:<序号>"`；
  3. 向 `wal.jsonl` 写 commit。

  `recover()` 找出有 begin 没有 commit 的事务，补写缺失的记录（靠 `_tx` 标记判断哪些已写），所以可以重复执行。begin 没落盘的事务等于没发生。
- 没有未完成事务时 WAL 没有用处：`recover()` 之后清空，运行中超过 1 MB 也清空。

读到的记录可能带 `_tx` 字段，使用方忽略它即可。

## 前提

- 任一写入失败后，本实例拒绝 `append`、`tx`、`rewrite` 和压缩。必须创建新的 Store，先恢复 WAL，再重建 Hub 状态；不能在旧内存状态上继续写入。
- `compact(logs)` 把整组日志写到 `conversations/generations/` 下的新一代，可靠落盘后原子发布 `conversations/current.json`。调用方须提供完整的有效状态，并保持单写者。提交之后才清理旧文件；读者必须通过 Store 解析逻辑日志名。
- 压缩保留 messageId 去重记录、任务起因边和主题统计。对话正文不参与压缩，字节偏移保持稳定。

- **单写者**：同一个目录只能有一个进程在写。xsb 里由 Hub 独占项目来保证（见 `@xsb/hub` 的 `daemon.ts`）。
- `tx` 是同步的，进程内事务不会交错。

## 测试

```bash
npm test -w @xsb/store
```

在事务的每一步用 `store.failpoint` 模拟崩溃，检查恢复后全有或全无、恢复可重复执行。
