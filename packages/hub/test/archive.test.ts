import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Hub } from "../src/hub.ts";
import { sessionStream } from "../src/state.ts";
import { records } from "./fixtures.ts";

const day = 86_400_000;
function setup(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xsb-archive-"));
  const priorHome = process.env.XSB_HOME;
  process.env.XSB_HOME = path.join(dir, "home");
  t.after(() => {
    if (priorHome === undefined) delete process.env.XSB_HOME;
    else process.env.XSB_HOME = priorHome;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const hub = new Hub(dir);
  return { hub, dir };
}

test("over seven full days archives old conversations; disabling, restoring and restarting keep the user's choices", t => {
  const start = Date.UTC(2026, 0, 1);
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const { hub, dir } = setup(t);
  const active = hub.createConversation();
  const id = active.agentId;
  const oldInput = { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "First answer" } } };
  active.feed.emit(oldInput.update as any);
  assert.deepEqual(hub.archive.sweep(start + 7 * day), { autoArchive: true });
  assert.equal(hub.agent(id).archivedAt, undefined, "the exact boundary stays visible");
  hub.archive.setPreference(false);
  t.mock.timers.setTime(start + 8 * day);
  active.note("xsb.title.set", { title: "Renamed" });
  assert.deepEqual(hub.archive.sweep(), { autoArchive: false });
  assert.equal(hub.agent(id).archivedAt, undefined);
  assert.ok(hub.archive.update(id, true).archivedAt, "manual archive with the preference off");
  assert.equal(hub.purgeDeleted().conversations, 0);
  let restarted = new Hub(dir);
  assert.ok(restarted.agent(id).archivedAt);
  assert.deepEqual(restarted.archive.sweep(), { autoArchive: false });
  assert.deepEqual(records(restarted.state, active.id), [oldInput]);
  restarted.archive.update(id, false);
  restarted.archive.setPreference(true);
  restarted = new Hub(dir);
  restarted.archive.sweep(start + 15 * day);
  assert.equal(restarted.agent(id).archivedAt, undefined);
  restarted.archive.sweep(start + 15 * day + 1);
  assert.equal(restarted.agent(id).archivedAt, new Date(start + 15 * day + 1).toISOString());
});

test("old records use message timestamps and ignore title or settings updates", t => {
  const { hub } = setup(t);
  const earlier = new Date("2025-01-01T00:00:00Z").getTime();
  t.mock.timers.enable({ apis: ["Date"], now: earlier });
  const talked = hub.createConversation(), quiet = hub.createConversation();
  t.mock.timers.setTime(earlier + 10 * day);
  talked.feed.emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Task finished." } });
  quiet.note("xsb.title.set", { title: "Recently renamed" });
  quiet.note("xsb.config.selected", { selected: { model: "new" } });
  quiet.feed.emit({ sessionUpdate: "session_info_update", title: "Recently renamed" });
  const read = t.mock.method(hub.state.streams, "read"), readBack = t.mock.method(hub.state.streams, "readBackward");
  hub.archive.sweep();
  assert.equal(hub.agent(talked.agentId).archivedAt, undefined);
  assert.ok(hub.agent(quiet.agentId).archivedAt);
  hub.archive.sweep();
  assert.equal(read.mock.callCount() + readBack.mock.callCount(), 0, "the clock is a view: sweeping reads no stream");
  hub.archive.sweep(earlier + 17 * day + 1);
  assert.ok(hub.agent(talked.agentId).archivedAt);
});

test("a workspace left open archives conversations when they cross the seven-day boundary", t => {
  const start = Date.UTC(2026, 0, 1);
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: start });
  const { hub } = setup(t);
  const chat = hub.createConversation();
  t.mock.timers.setTime(start + 7 * day);
  hub.archive.start();
  try {
    assert.equal(hub.agent(chat.agentId).archivedAt, undefined);
    t.mock.timers.tick(60_000);
    assert.ok(hub.agent(chat.agentId).archivedAt);
  } finally { hub.archive.close(); }
});

test("a working turn or an unfinished task keeps the conversation visible without interrupting it", t => {
  const { hub } = setup(t);
  const root = hub.createConversation();
  let working = true;
  Object.defineProperty(root, "busy", { get: () => working });
  const dayEight = Date.now() + 8 * day;
  assert.throws(() => hub.archive.update(root.agentId, true), (e: any) => e.data?.reason === "archive_busy");
  hub.archive.sweep(dayEight);
  assert.equal(hub.agent(root.agentId).archivedAt, undefined);
  assert.ok(working);
  working = false;
  const address = { agentId: root.agentId, sessionId: root.id };
  const job = { id: "j", title: "queued work", instructions: "", initiator: { kind: "user" } as const,
    to: address, status: "running" as const, createdAt: root.rec.createdAt, updatedAt: root.rec.createdAt };
  hub.state.commit(sessionStream(root.id), [{ type: "xsb.task.created", data: { task: job } }]);
  assert.equal(hub.agentInfo(hub.agent(root.agentId), hub.archive.blockedAgents()).archiveBlocked, true);
  hub.archive.sweep(dayEight);
  assert.equal(hub.agent(root.agentId).archivedAt, undefined);
  hub.state.commit(sessionStream(root.id), [{ type: "xsb.task.ended", data: { taskId: job.id, status: "completed", reason: "completed", stopper: { kind: "user" }, result: "", at: new Date().toISOString() } }]);
  assert.ok(hub.archive.update(root.agentId, true).archivedAt);
});
