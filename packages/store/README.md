# @xsb/store

中枢的存储（见 docs/STORAGE.md）：流、blob、manifest 和投影。不依赖其他库，也不知道事件说的是什么：哪些事件、怎样折叠，是 `@xsb/hub` 的事。

## 流与投影

```ts
import { Streams, Projections, Blobs, openManifest } from "@xsb/store";

const { manifest, readOnly, missing } = openManifest(".xsb3", { id, root }); // requires 里有不认识的项 → 只读
const streams = new Streams(".xsb3/streams", { readOnly, onCorrupt });     // 一行一次提交：{seq, ts, events}
const projections = new Projections(streams, ".xsb3/projections", { onError });
projections.register(projector);                     // 先注册，再投影
projections.upcast("xsb.input.accepted", 1, toV2);   // 读取时把旧版事件逐级上抬
projections.on("xsb.turn.", observe);                // 提交后按顺序分发
projections.publish("sessions/s1", [event]);         // 只分发、不落盘（进程的事实），seq 为 0
projections.append("sessions/s1", [{ type: "xsb.turn.started", data }]);  // 落盘、折叠、分发
projections.remove("sessions/s1");                   // 删掉流、视图和快照
projections.view("sessions/s1", projector);          // 首次使用时从快照加流尾重放
projections.close();                                 // 写快照
new Blobs(".xsb3/blobs").put(bytes);                 // → sha256
```

- 一次提交是一行，一次 write 加 fsync；末行写坏或不是合法提交，打开时截掉（只读打开时只是不读）。中间的坏行跳过，经 `onCorrupt` 报告。
- 流 `a/b` 存在 `a/b.jsonl`；超过分段大小（默认 64 MB）后续写 `a/b/000002.jsonl`…，读取不感知分段。`readBackward` 从文件尾按块读，读到想要的就停。
- 快照 `projections/<name>@<version>/<流名编码>.json` 是 `{seq, ts, state}`，只是缓存：版本不符、损坏、`seq` 超过流尾、或流在 `seq` 处的提交不是当初那条（`ts` 不符），就从头重放。离上次快照累计 `snapshotEvery`（默认 1000）次提交时自动写，`close` 时也写。投影状态必须能 JSON 往返。
- 投影器的 `apply(state, event, at)` 拿到 `at = {stream, seq, ts}`，`ts` 是提交时间：事件不必自己带时间。
- 投影器、上抬函数、订阅者或快照写入出错，经 `onError` 报告，不影响写入和其他消费者。

## 前提

- **单写者**：同一个目录只能有一个进程在写。xsb 里由 Hub 独占项目来保证（见 `@xsb/hub` 的 `daemon.ts`）。
- `append(stream, events, { sync: false })` 只写不 fsync：用于丢了也无妨的提交（后端的流式输出）；下一次同步的提交连同它一起落盘。
- `Streams.list` / `remove` 和 `Projections.remove`：删除一个流连同它的快照（会话删除）。

## 测试

```bash
npm test -w @xsb/store
```
