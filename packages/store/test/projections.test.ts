import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Projections, Streams, type At, type Event, type Projector, type ProjectionError } from "../src/index.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xsb-projections-"));

type Count = { total: number; folded: number[] };
const counter = (version = 1, calls = { n: 0 }): Projector<Count> => ({
  name: "count",
  version,
  types: ["xsb.add"],
  init: () => ({ total: 0, folded: [] }),
  apply(state, event, at) {
    calls.n++;
    state.total += (event.data as any).n;
    state.folded.push(at.seq);
  },
});
const titles: Projector<{ title?: string }> = {
  name: "title",
  version: 1,
  types: ["xsb.title."],
  init: () => ({}),
  apply(state, event) { state.title = (event.data as any).title; },
};
const add = (n: number): Event => ({ type: "xsb.add", data: { n } });

function open(root: string, options: { version?: number; calls?: { n: number }; every?: number } = {}) {
  const errors: [unknown, ProjectionError][] = [];
  const streams = new Streams(path.join(root, "streams"));
  const projections = new Projections(streams, path.join(root, "projections"), { snapshotEvery: options.every ?? 1000, onError: (e, w) => errors.push([e, w]) });
  const count = counter(options.version, options.calls);
  projections.register(count);
  projections.register(titles);
  return { streams, projections, count, errors };
}

// Replay folds only the events a projector asks for; later appends fold in before `append` returns. Unknown event
// types reach no projector and break nothing.
{
  const root = path.join(dir, "replay");
  const first = open(root);
  first.streams.append("s", [add(1), { type: "ext.someone.else", data: { n: 100 } }]);
  first.streams.append("s", [{ type: "xsb.title.set", data: { title: "a" } }, { type: "zzz.unknown", v: 9 }]);
  assert.deepEqual(first.projections.view("s", first.count), { total: 1, folded: [1] });
  assert.equal(first.projections.view("s", titles).title, "a");
  first.projections.append("s", [add(2), add(3)]);
  assert.deepEqual(first.projections.view("s", first.count), { total: 6, folded: [1, 3, 3] });
  assert.deepEqual([...first.projections.project("s").keys()], ["count", "title"]);
  assert.deepEqual(first.errors, []);
  assert.throws(() => first.projections.register({ ...titles, name: "late" }), /before projecting/);
  assert.throws(() => new Projections(first.streams, root).register({ ...titles, name: "a/b" }), /Invalid projector/);
  const fresh = new Projections(first.streams, root);
  fresh.register(titles);
  assert.throws(() => fresh.register(titles), /already registered/);
}

// Snapshots: written on close (and every N commits), used on the next start so only the tail is folded, and thrown
// away when the projector version changed, the file is unreadable, or the stream was replaced.
{
  const root = path.join(dir, "snapshots");
  const snapshot = path.join(root, "projections", "count@1", `${encodeURIComponent("sessions/a")}.json`);
  const first = open(root);
  for (let n = 1; n <= 10; n++) first.projections.append("sessions/a", [add(n)]);
  assert.equal(first.projections.view("sessions/a", first.count).total, 55);
  first.projections.close();
  assert.equal(JSON.parse(fs.readFileSync(snapshot, "utf8")).seq, 10);

  first.streams.append("sessions/a", [add(100)]);
  const calls = { n: 0 };
  const hit = open(root, { calls });
  assert.equal(hit.projections.view("sessions/a", hit.count).total, 155);
  assert.equal(calls.n, 1, "only the commit after the snapshot is folded");

  const bumped = { n: 0 };
  const v2 = open(root, { version: 2, calls: bumped });
  assert.equal(v2.projections.view("sessions/a", v2.count).total, 155);
  assert.equal(bumped.n, 11, "another version replays everything");

  fs.writeFileSync(snapshot, "{not json");
  const broken = { n: 0 };
  const corrupt = open(root, { calls: broken });
  assert.equal(corrupt.projections.view("sessions/a", corrupt.count).total, 155);
  assert.equal(broken.n, 11);

  // The stream is replaced by a shorter one: the snapshot is ahead of it.
  const shorter = open(root);
  shorter.projections.view("sessions/a", shorter.count);
  shorter.projections.close();
  fs.rmSync(path.join(root, "streams", "sessions"), { recursive: true });
  const replaced = open(root);
  replaced.streams.append("sessions/a", [add(1)]);
  assert.deepEqual(replaced.projections.view("sessions/a", replaced.count), { total: 1, folded: [1] });
  replaced.projections.close();

  // Replaced by one of at least the same length: the commit at the snapshot's seq is another commit.
  fs.rmSync(path.join(root, "streams", "sessions"), { recursive: true });
  const same = open(root);
  same.streams.append("sessions/a", [add(5)]);
  same.streams.append("sessions/a", [add(6)]);
  assert.deepEqual(same.projections.view("sessions/a", same.count), { total: 11, folded: [1, 2] });
}

// Snapshots are also written every N commits, so a crash before `close` loses little replay.
{
  const root = path.join(dir, "every");
  const first = open(root, { every: 3 });
  for (let n = 1; n <= 7; n++) first.projections.append("s", [add(n)]);
  first.projections.view("s", first.count);
  first.projections.append("s", [add(8)]);
  const snapshot = path.join(root, "projections", "count@1", "s.json");
  // Not loaded until the 7th commit; loading replayed 7 ≥ 3 and snapshotted; the 8th is 1 past that.
  assert.equal(JSON.parse(fs.readFileSync(snapshot, "utf8")).seq, 7);
  first.projections.append("s", [add(9)]);
  first.projections.append("s", [add(10)]);
  assert.equal(JSON.parse(fs.readFileSync(snapshot, "utf8")).seq, 10);
}

// Upcasters lift old events step by step to the current structure before projectors and subscribers see them.
{
  const root = path.join(dir, "upcast");
  const { streams, projections, count, errors } = open(root);
  projections.upcast("xsb.add", 1, data => ({ value: (data as any).n }));
  projections.upcast("xsb.add", 2, data => ({ n: (data as any).value * 10 }));
  assert.throws(() => projections.upcast("xsb.add", 1, data => data), /already registered/);
  streams.append("s", [{ type: "xsb.add", data: { n: 1 } }]);
  streams.append("s", [{ type: "xsb.add", v: 2, data: { value: 2 } }]);
  streams.append("s", [{ type: "xsb.add", v: 3, data: { n: 3 } }]);
  const seen: Event[] = [];
  projections.on("xsb.add", event => { seen.push(event); });
  assert.equal(projections.view("s", count).total, 33);
  projections.append("s", [{ type: "xsb.add", data: { n: 4 } }]);
  assert.equal(projections.view("s", count).total, 73);
  assert.deepEqual(seen, [{ type: "xsb.add", v: 3, data: { n: 40 } }]);
  assert.deepEqual(streams.get("s", 4)?.events, [{ type: "xsb.add", data: { n: 4 } }], "the stream keeps what was written");
  assert.deepEqual(errors, []);
}

// Subscribers get committed events in commit order, also events appended from inside a subscriber; one that
// throws is reported and does not stop the write or the others. A failing projector is isolated the same way.
{
  const root = path.join(dir, "subscribers");
  const { streams, projections, errors } = open(root);
  const log: string[] = [];
  projections.on("xsb.", (event, at) => {
    log.push(`a ${event.type} ${at.seq}`);
    if (event.type === "xsb.turn.started") projections.append("s", [{ type: "xsb.turn.observed", data: {} }]);
  });
  projections.on("xsb.turn.", () => { throw new Error("observer bug"); });
  const off = projections.on("xsb.turn.", (event, at) => { log.push(`c ${event.type} ${at.seq}`); });
  projections.on("ext.", () => log.push("never"));
  const commit = projections.append("s", [{ type: "xsb.turn.started", data: {} }, { type: "xsb.input.accepted", data: {} }]);
  assert.equal(commit.seq, 1);
  assert.deepEqual(log, [
    "a xsb.turn.started 1", "c xsb.turn.started 1",
    "a xsb.input.accepted 1",
    "a xsb.turn.observed 2", "c xsb.turn.observed 2",
  ]);
  assert.deepEqual(errors.map(([e, where]) => [(e as Error).message, where]), [
    ["observer bug", { consumer: "subscriber xsb.turn.", stream: "s", seq: 1, ts: commit.ts }],
    ["observer bug", { consumer: "subscriber xsb.turn.", stream: "s", seq: 2, ts: (where => where.ts)(errors[1][1]) }],
  ]);
  off();
  log.length = 0;
  projections.append("s", [{ type: "xsb.turn.ended", data: {} }]);
  assert.deepEqual(log, ["a xsb.turn.ended 3"]);

  // Published events reach the subscribers in the same order, with seq 0, and are neither stored nor folded.
  log.length = 0;
  projections.publish("s", [{ type: "xsb.title.set", data: { title: "not folded" } }]);
  assert.deepEqual(log, ["a xsb.title.set 0"]);
  assert.equal(projections.view("s", titles).title, undefined);
  assert.equal(streams.seq("s"), 3, "nothing was written");

  const bad: Projector<{ n: number }> = { name: "bad", version: 1, types: [""], init: () => ({ n: 0 }), apply: (state, _event: Event, at: At) => { if (at.seq === 2) throw new Error("projector bug"); state.n++; } };
  const other = new Projections(new Streams(path.join(root, "streams")), path.join(root, "projections"), { onError: (e) => errors.push([e, undefined as any]) });
  other.register(bad);
  other.register(titles);
  other.append("s", [{ type: "xsb.title.set", data: { title: "still folded" } }]);
  assert.equal(other.view("s", bad).n, 4, "every event but the one that threw");
  assert.equal(other.view("s", titles).title, "still folded");
  assert.equal((errors.at(-1)![0] as Error).message, "projector bug");
}

// Removing a stream drops its views, its snapshots and its commits; the projector sees each commit's time.
{
  const root = path.join(dir, "remove");
  const { streams, projections } = open(root);
  const stamps: Projector<{ ts: string[] }> = { name: "stamps", version: 1, types: [""], init: () => ({ ts: [] }), apply: (state, _e, at) => { state.ts.push(at.ts); } };
  const other = new Projections(streams, path.join(root, "projections"));
  other.register(stamps);
  const commit = other.append("gone", [add(1)]);
  assert.deepEqual(other.view("gone", stamps).ts, [commit.ts]);
  projections.append("gone", [add(2)]);
  assert.equal(projections.view("gone", counter()).total, 3);
  projections.close();
  assert.ok(fs.readdirSync(path.join(root, "projections")).length);
  projections.remove("gone");
  assert.equal(streams.seq("gone"), 0);
  assert.deepEqual(fs.readdirSync(path.join(root, "projections", "count@1")), []);
  assert.equal(projections.view("gone", counter()).total, 0);
}

fs.rmSync(dir, { recursive: true, force: true });
console.log("projections: ok");
