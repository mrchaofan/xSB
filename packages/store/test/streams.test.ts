import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Blobs, FEATURES, openManifest, Streams, writeManifest, type Corruption } from "../src/index.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xsb-streams-"));
const ev = (n: number) => ({ type: "test.n", data: { n } });
const ns = (commits: Iterable<{ events: any[] }>) => [...commits].map(c => c.events[0].data.n);

// Appends get consecutive seqs, survive reopening, and read back forward from any seq.
{
  const root = path.join(dir, "basic");
  const streams = new Streams(root);
  assert.equal(streams.seq("sessions/a"), 0);
  assert.deepEqual([...streams.read("sessions/a")], []);
  for (let n = 1; n <= 5; n++) assert.equal(streams.append("sessions/a", [ev(n), { type: "test.other", data: null }]).seq, n);
  const reopened = new Streams(root);
  assert.equal(reopened.seq("sessions/a"), 5);
  assert.deepEqual([...reopened.read("sessions/a")].map(c => c.seq), [1, 2, 3, 4, 5]);
  assert.deepEqual(ns(reopened.read("sessions/a", 3)), [4, 5]);
  assert.deepEqual(reopened.get("sessions/a", 2)?.events[0].data, { n: 2 });
  assert.equal(reopened.get("sessions/a", 9), undefined);
  assert.equal(reopened.append("sessions/a", [ev(6)]).seq, 6);
  assert.ok(fs.existsSync(path.join(root, "sessions/a.jsonl")));
  assert.throws(() => streams.append("x", []), /at least one/);
  assert.throws(() => streams.append("x", [{ data: 1 } as any]), /type/);
  for (const bad of ["../x", "a//b", "a/000002", ""]) assert.throws(() => streams.seq(bad), /Invalid stream/, bad);
}

// Unknown event types, versions and fields pass through untouched.
{
  const streams = new Streams(path.join(dir, "lenient"));
  streams.append("s", [{ type: "ext.future.thing", v: 7, data: { a: 1 }, extra: true }]);
  fs.appendFileSync(path.join(dir, "lenient", "s.jsonl"), JSON.stringify({ seq: 2, ts: "t", events: [{ type: "x" }], later: { y: 1 } }) + "\n");
  const reopened = new Streams(path.join(dir, "lenient"));
  const [first, second] = [...reopened.read("s")];
  assert.deepEqual(first.events, [{ type: "ext.future.thing", v: 7, data: { a: 1 }, extra: true }]);
  assert.deepEqual(second.later, { y: 1 });
  assert.equal(reopened.append("s", [ev(3)]).seq, 3);
}

// A torn or unreadable last line is cut off on open; a bad line in the middle is skipped and reported.
{
  const root = path.join(dir, "torn");
  const streams = new Streams(root);
  streams.append("s", [ev(1)]);
  streams.append("s", [ev(2)]);
  const file = path.join(root, "s.jsonl");
  const good = fs.statSync(file).size;
  fs.appendFileSync(file, '{"seq":3,"ts":"t","events":[{"type":"te');
  const reportsRO: Corruption[] = [];
  const readOnly = new Streams(root, { readOnly: true, onCorrupt: c => reportsRO.push(c) });
  assert.equal(readOnly.seq("s"), 2);
  assert.deepEqual(ns(readOnly.read("s")), [1, 2]);
  assert.equal(fs.statSync(file).size > good, true, "read-only leaves the file as it is");
  assert.throws(() => readOnly.append("s", [ev(3)]), /read-only/);
  assert.deepEqual(reportsRO, []);
  const reopened = new Streams(root);
  assert.equal(reopened.seq("s"), 2);
  assert.equal(fs.statSync(file).size, good);
  assert.equal(reopened.append("s", [ev(3)]).seq, 3);

  // A complete line that is not JSON is unreadable too, when it is the last one.
  fs.appendFileSync(file, "garbage\n");
  const again = new Streams(root);
  assert.equal(again.seq("s"), 3);
  assert.equal(again.append("s", [ev(4)]).seq, 4);

  // In the middle it is skipped, reported, and does not stop reading.
  const lines = fs.readFileSync(file, "utf8").split("\n");
  lines[1] = "{broken";
  fs.writeFileSync(file, lines.join("\n"));
  const reports: Corruption[] = [];
  const middle = new Streams(root, { onCorrupt: c => reports.push(c) });
  assert.equal(middle.seq("s"), 4);
  assert.deepEqual(ns(middle.read("s")), [1, 3, 4]);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].offset, lines[0].length + 1);
  assert.deepEqual(ns(middle.readBackward("s")), [4, 3, 1]);
  assert.equal(reports.length, 2);
}

// Backward reading gives the same commits newest first, whatever the chunk cuts through, and stops when the reader
// does.
{
  const root = path.join(dir, "backward");
  const writer = new Streams(root);
  for (let n = 1; n <= 40; n++) writer.append("s", [{ type: "test.n", data: { n, text: "长生".repeat(n % 7) } }]);
  for (const chunkBytes of [1, 3, 7, 64, 1 << 16]) {
    const streams = new Streams(root, { chunkBytes });
    const forward = [...streams.read("s")].map(c => c.seq);
    assert.deepEqual(forward, Array.from({ length: 40 }, (_, i) => i + 1), `chunk ${chunkBytes}`);
    assert.deepEqual([...streams.readBackward("s")].map(c => c.seq), forward.slice().reverse(), `chunk ${chunkBytes}`);
    assert.deepEqual([...streams.readBackward("s", 4)].map(c => c.seq), [3, 2, 1]);
  }
  const seen: number[] = [];
  for (const commit of writer.readBackward("s")) {
    seen.push(commit.seq);
    if (commit.seq === 38) break;
  }
  assert.deepEqual(seen, [40, 39, 38]);
}

// A stream past the segment size continues in `<name>/000002.jsonl`…; reading spans segments without the caller
// knowing, also after reopening and with a torn tail in the newest segment.
{
  const root = path.join(dir, "segments");
  const streams = new Streams(root, { segmentBytes: 300 });
  for (let n = 1; n <= 30; n++) streams.append("sessions/long", [ev(n)]);
  const files = fs.readdirSync(path.join(root, "sessions/long")).sort();
  assert.ok(fs.existsSync(path.join(root, "sessions/long.jsonl")));
  assert.ok(files.length >= 3 && files[0] === "000002.jsonl", files.join());
  const reopened = new Streams(root, { segmentBytes: 300, chunkBytes: 16 });
  assert.equal(reopened.seq("sessions/long"), 30);
  assert.deepEqual(ns(reopened.read("sessions/long")), Array.from({ length: 30 }, (_, i) => i + 1));
  assert.deepEqual(ns(reopened.read("sessions/long", 17)), Array.from({ length: 13 }, (_, i) => i + 18));
  assert.deepEqual(ns(reopened.readBackward("sessions/long", 12)), Array.from({ length: 11 }, (_, i) => 11 - i));
  for (const seq of [1, 9, 17, 30]) assert.equal(reopened.get("sessions/long", seq)?.seq, seq);
  fs.appendFileSync(path.join(root, "sessions/long", files.at(-1)!), '{"seq":31');
  const repaired = new Streams(root, { segmentBytes: 300 });
  assert.equal(repaired.append("sessions/long", [ev(31)]).seq, 31);
  assert.deepEqual(ns(repaired.readBackward("sessions/long")).slice(0, 2), [31, 30]);
}

// Blobs are named by content: written once, atomically, and found again by hash.
{
  const blobs = new Blobs(path.join(dir, "blobs"));
  const sha = blobs.put("hello");
  assert.equal(sha, "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");
  assert.equal(blobs.put(Buffer.from("hello")), sha);
  assert.equal(blobs.put(new TextEncoder().encode("hello")), sha);
  assert.equal(blobs.get(sha)?.toString(), "hello");
  assert.ok(blobs.has(sha));
  const file = path.join(dir, "blobs", sha);
  const before = fs.statSync(file).mtimeMs;
  fs.utimesSync(file, 0, 0);
  blobs.put("hello");
  assert.equal(fs.statSync(file).mtimeMs, 0, "an existing blob is not written again");
  assert.notEqual(before, 0);
  assert.deepEqual(fs.readdirSync(path.join(dir, "blobs")), [sha], "no temporary file is left behind");
  const other = "0".repeat(64);
  assert.equal(blobs.has(other), false);
  assert.equal(blobs.get(other), undefined);
  assert.throws(() => blobs.get("../x"), /Invalid blob/);
}

// Listing and removing streams; an unsynced commit is as readable as a synced one.
{
  const root = path.join(dir, "listing");
  const streams = new Streams(root, { segmentBytes: 64 });
  streams.append("project", [ev(1)]);
  streams.append("sessions/a", [ev(1)], { sync: false });
  for (let n = 1; n <= 5; n++) streams.append("sessions/b", [ev(n)]);
  assert.deepEqual(streams.list(), ["project"]);
  assert.deepEqual(streams.list("sessions"), ["sessions/a", "sessions/b"]);
  assert.deepEqual(ns(new Streams(root).read("sessions/a")), [1]);
  streams.remove("sessions/b");
  assert.deepEqual(streams.list("sessions"), ["sessions/a"]);
  assert.equal(new Streams(root).seq("sessions/b"), 0);
  assert.equal(fs.existsSync(path.join(root, "sessions", "b")), false);
  assert.throws(() => new Streams(root, { readOnly: true }).remove("sessions/a"), /read-only/);
}

// The manifest: created on first open, read-only when it requires what this build does not know, and keeps the
// fields it does not know.
{
  const root = path.join(dir, "manifest");
  const created = openManifest(root, { id: "p1", root: "/work" });
  assert.deepEqual(created, { manifest: { format: 1, id: "p1", root: "/work", requires: [] }, readOnly: false, missing: [] });
  assert.equal(openManifest(root, { id: "other", root: "/x" }).manifest.id, "p1");

  fs.writeFileSync(path.join(root, "manifest.json"), JSON.stringify({ format: 1, id: "p1", root: "/work", requires: ["sharded-streams"], future: { a: 1 } }));
  const opened = openManifest(root, { id: "p1", root: "/work" });
  assert.equal(opened.readOnly, true);
  assert.deepEqual(opened.missing, ["sharded-streams"]);
  FEATURES.add("sharded-streams");
  try { assert.equal(openManifest(root, { id: "p1", root: "/work" }).readOnly, false); } finally { FEATURES.delete("sharded-streams"); }

  writeManifest(root, { ...opened.manifest, root: "/moved" });
  const saved = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));
  assert.deepEqual(saved, { format: 1, id: "p1", root: "/moved", requires: ["sharded-streams"], future: { a: 1 } });

  fs.writeFileSync(path.join(root, "manifest.json"), JSON.stringify({ format: 2, id: "p1", root: "/work" }));
  assert.equal(openManifest(root, { id: "p1", root: "/work" }).readOnly, true);
  fs.writeFileSync(path.join(root, "manifest.json"), "{");
  assert.throws(() => openManifest(root, { id: "p1", root: "/work" }));
}

fs.rmSync(dir, { recursive: true, force: true });
console.log("streams: ok");
