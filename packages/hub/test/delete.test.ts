// Deleting a conversation and cleaning up the project (hub.ts deleteConversation / purgeDeleted, state.ts forget).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Hub } from "../src/hub.ts";
import { Paths } from "../src/paths.ts";
import { initProject } from "../src/config.ts";

function setup(t: test.TestContext) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "xsb-delete-")));
  const saved = process.env.XSB_HOME;
  process.env.XSB_HOME = path.join(dir, "home");
  const paths = new Paths(path.join(dir, "project"));
  fs.mkdirSync(paths.dir, { recursive: true });
  initProject(paths);
  t.after(() => {
    if (saved === undefined) delete process.env.XSB_HOME; else process.env.XSB_HOME = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const hub = new Hub(paths.project);
  const stopped: string[] = [];
  hub.backends.stop = ((id: string) => void stopped.push(id)) as any;
  return { hub, paths, stopped };
}

/** A conversation plus a workspace file produced during it. */
function conversation(hub: Hub, paths: Paths, name: string) {
  const session = hub.createConversation("claude", name);
  session.feed.emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x".repeat(1000) } });
  const transcript = path.join(paths.streams, "sessions", `${session.id}.jsonl`);
  const file = path.join(paths.project, `${name}.png`);
  fs.writeFileSync(file, "y".repeat(500));
  return { session, transcript, file };
}

const listed = (hub: Hub) => [...hub.state.agents.values()].filter((a) => a.conversation && !a.deleted).map((a) => a.name);

test("a deleted conversation leaves the list at once; cleaning up removes its files and records for good", async (t) => {
  const { hub, paths, stopped } = setup(t);
  const kept = conversation(hub, paths, "kept");
  const gone = conversation(hub, paths, "gone");
  await hub.deleteConversation(gone.session.agentId);
  assert.deepEqual(listed(hub), ["kept"]);
  assert.deepEqual(stopped, [gone.session.agentId]);
  assert.ok(fs.existsSync(gone.transcript), "its files stay until the cleanup");

  const freed = hub.purgeDeleted();
  assert.equal(freed.conversations, 1);
  assert.ok(freed.bytes >= 1000, `freed ${freed.bytes} bytes`);
  assert.ok(!fs.existsSync(paths.agentDir(gone.session.agentId)));
  assert.ok(!fs.existsSync(gone.transcript), "its stream goes");
  assert.ok(fs.existsSync(gone.file), "the produced file belongs to the workspace");
  assert.ok(fs.existsSync(kept.transcript) && fs.existsSync(kept.file), "the other conversation is untouched");
  assert.deepEqual(hub.purgeDeleted(), { conversations: 0, bytes: 0 }, "a second cleanup has nothing left");

  // What is on disk says the same after a restart.
  const again = new Hub(paths.project);
  assert.deepEqual([...again.state.agents.values()].map((a) => a.name), ["kept"]);
  assert.ok(!again.state.sessions.has(gone.session.id));
  assert.ok(fs.existsSync(gone.file));
  hub.state.close();
  const snapshots = fs.readdirSync(paths.projections, { recursive: true }).map(String);
  assert.ok(!snapshots.some((file) => file.includes(gone.session.id)), "and so do the snapshots of its views");
});

test("deleting a conversation that is working stops it first, then deletes it", async (t) => {
  const { hub, paths } = setup(t);
  const busy = conversation(hub, paths, "busy");
  let working = true;
  Object.defineProperty(busy.session, "busy", { get: () => working });
  const stops: string[] = [];
  hub.delivery.userStop = ((s: any) => { stops.push(s.id); setTimeout(() => { working = false; }, 10); }) as any;
  await hub.deleteConversation(busy.session.agentId);
  assert.deepEqual(stops, [busy.session.id], "the user's stop, once");
  assert.deepEqual(listed(hub), []);
});

test("a conversation whose work does not end after the stop is not deleted", async (t) => {
  const { hub, paths } = setup(t);
  const busy = conversation(hub, paths, "busy");
  Object.defineProperty(busy.session, "busy", { get: () => true });
  hub.delivery.userStop = (() => {}) as any;
  let clock = Date.now();
  t.mock.method(Date, "now", () => (clock += 5_000));
  await assert.rejects(hub.deleteConversation(busy.session.agentId), (e: any) => e.data?.reason === "conversation_busy");
  assert.deepEqual(listed(hub), ["busy"]);
});
