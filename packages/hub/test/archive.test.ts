import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Hub } from "../src/hub.ts";
import { Paths } from "../src/paths.ts";
import { ops } from "../src/state.ts";
import { empty } from "../src/workflow-state.ts";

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
  const oldInput = { ts: new Date().toISOString(), update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "First answer" } } };
  const file = Paths.transcript(id, active.id);
  hub.state.store.append(file, oldInput);
  assert.deepEqual(hub.archive.sweep(start + 7 * day), { autoArchive: true });
  assert.equal(hub.agent(id).archivedAt, undefined, "the exact boundary stays visible");
  hub.archive.setPreference(false);
  t.mock.timers.setTime(start + 8 * day);
  active.save({ title: "Renamed" });
  assert.deepEqual(hub.archive.sweep(), { autoArchive: false });
  assert.equal(hub.agent(id).archivedAt, undefined);
  assert.ok(hub.archive.update(id, true).archivedAt, "manual archive with the preference off");
  assert.equal(hub.purgeDeleted().conversations, 0);
  let restarted = new Hub(dir);
  assert.ok(restarted.agent(id).archivedAt);
  assert.deepEqual(restarted.archive.sweep(), { autoArchive: false });
  assert.deepEqual(restarted.state.store.read(file), [oldInput]);
  restarted.archive.update(id, false);
  restarted.archive.setPreference(true);
  restarted = new Hub(dir);
  restarted.archive.sweep(start + 15 * day);
  assert.equal(restarted.agent(id).archivedAt, undefined);
  restarted.archive.sweep(start + 15 * day + 1);
  assert.equal(restarted.agent(id).archivedAt, new Date(start + 15 * day + 1).toISOString());
});

test("old records use message timestamps, including workflow nodes, and ignore title or settings updates", t => {
  const { hub } = setup(t);
  const earlier = new Date("2025-01-01T00:00:00Z").getTime();
  t.mock.timers.enable({ apis: ["Date"], now: earlier });
  const root = hub.createConversation(), quiet = hub.createConversation();
  const child = hub.createConversation("claude", "Task", {
    owner: root.id, node: "Task", bind: () => ops.workflow(empty(root.id)),
  });
  t.mock.timers.setTime(earlier + 10 * day);
  child.emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Task finished." } });
  quiet.save({ title: "Recently renamed", selectedConfig: { model: "new" } });
  quiet.emit({ sessionUpdate: "session_info_update", title: "Recently renamed" });
  const scanned = t.mock.method(hub.state.store, "readBackwardEntries");
  hub.archive.sweep();
  assert.equal(hub.agent(root.agentId).archivedAt, undefined);
  assert.ok(hub.agent(quiet.agentId).archivedAt);
  const calls = scanned.mock.callCount();
  hub.archive.sweep();
  assert.equal(scanned.mock.callCount(), calls, "unchanged logs are not reparsed");
  hub.archive.sweep(earlier + 17 * day + 1);
  assert.ok(hub.agent(root.agentId).archivedAt);
  assert.equal(hub.archive.root(hub.agent(child.agentId))?.id, root.agentId);
  assert.throws(() => hub.archive.update(child.agentId, true), /main conversation/);
  assert.equal(hub.agent(child.agentId).archivedAt, undefined, "the root owns membership");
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

test("a working child or a live background job keeps the root visible without interrupting it", t => {
  const { hub } = setup(t);
  const root = hub.createConversation();
  const child = hub.createConversation("claude", "Task", { owner: root.id, node: "Task", bind: () => ops.workflow(empty(root.id)) });
  let working = true;
  Object.defineProperty(child, "busy", { get: () => working });
  const dayEight = Date.now() + 8 * day;
  assert.throws(() => hub.archive.update(root.agentId, true), (e: any) => e.data?.reason === "archive_busy");
  hub.archive.sweep(dayEight);
  assert.equal(hub.agent(root.agentId).archivedAt, undefined);
  assert.ok(working);
  working = false;
  const address = { agentId: child.agentId, sessionId: child.id };
  const job = { id: "j", title: "async work", topic: "", instructions: "", initiator: { kind: "agent", agentId: child.agentId } as const,
    from: address, to: address, after: [], status: "running" as const, tool: { server: "s", name: "f", arguments: {} },
    createdAt: child.rec.createdAt, updatedAt: child.rec.createdAt };
  hub.state.commit([ops.putTask(job)]);
  assert.equal(hub.agentInfo(hub.agent(root.agentId), hub.archive.blockedRoots()).archiveBlocked, true);
  hub.archive.sweep(dayEight);
  assert.equal(hub.agent(root.agentId).archivedAt, undefined);
  hub.state.commit([ops.putTask({ ...job, status: "completed" })]);
  assert.ok(hub.archive.update(root.agentId, true).archivedAt);
});
