import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { Agents, Connection, History, PROTOCOL_VERSION, Tasks, text } from "@xsb/protocol";
import type { Projector } from "@xsb/store";
import { Hub } from "../src/hub.ts";
import { Paths } from "../src/paths.ts";
import { hubSocket, readHubInfo, stopHub } from "../src/daemon.ts";
import { FILES } from "../src/history.ts";
import { AGENTS, INBOX, LEDGER, SESSION, SESSIONS, TASKS } from "../src/projectors.ts";
import { PUBLICATIONS } from "../src/publications.ts";
import { PROJECT, sessionStream } from "../src/state.ts";
import type { State } from "../src/state.ts";
import { TRANSCRIPT } from "../src/transcript.ts";
import { bind, records } from "./fixtures.ts";

function scratch(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xsb-storage-"));
  const prior = process.env.XSB_HOME;
  process.env.XSB_HOME = path.join(dir, "global");
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); if (prior === undefined) delete process.env.XSB_HOME; else process.env.XSB_HOME = prior; });
  return dir;
}
function hub(t: test.TestContext, project = path.join(scratch(t), "project")) {
  const h = new Hub(project); h.stopping = true;
  t.after(async () => { await h.hooks.settled(); await h.backends.close(); });
  return h;
}

const PROJECTORS: Projector<unknown>[] = [AGENTS, SESSIONS, SESSION, TASKS, INBOX, LEDGER, TRANSCRIPT, FILES, PUBLICATIONS];
/** Every view of every stream the project lists, as a copy through JSON. */
function views(state: State): Record<string, Record<string, unknown>> {
  const streams = [PROJECT, ...[...state.sessions.keys()].map(sessionStream)];
  return JSON.parse(JSON.stringify(Object.fromEntries(streams.map(stream => [stream, Object.fromEntries(PROJECTORS.map(p => [p.name, state.view(stream, p)]))]))));
}

test("a restart rebuilds every view from the streams, from scratch or from snapshots, as it was", async t => {
  const h = hub(t), s = h.createConversation("claude", "Named"), other = h.createConversation();
  const to = { agentId: s.agentId, sessionId: s.id };
  // A turn's worth of what the hub records: input, its task and ledger, the backend's binding, updates and usage.
  s.feed.accept("m1", { kind: "user", messageId: "m1" }, [text("draw a cat"), { type: "image", mimeType: "image/png", data: "aW1hZ2U=" }]);
  const accepted = h.kernel.accept(to, [text("draw a cat")], "m1");
  assert.ok(!("veto" in accepted));
  bind(s, "backend-1", true);
  h.kernel.given([{ messageId: "m1", about: { ...to, from: { kind: "user" }, taskId: accepted.item.taskId } }], "backend-1", "m1");
  s.note("xsb.turn.started", { turnId: "turn-1", taskId: accepted.item.taskId });
  s.feed.emit({ sessionUpdate: "plan_update", plan: { planId: "p", entries: [] } } as any);
  s.feed.emit({ sessionUpdate: "tool_call_update", toolCallId: "w", status: "completed", content: [{ type: "diff", changes: [{ operation: "add", path: "cat.png" }] }] } as any);
  s.feed.emit({ sessionUpdate: "agent_message_chunk", content: text("Here is ") });
  s.feed.emit({ sessionUpdate: "agent_message_chunk", content: text("the cat.") });
  s.note("xsb.usage.reported", { used: 1200, size: 200000 });
  h.kernel.receipt("m1", { ...to, from: { kind: "user" }, taskId: accepted.item.taskId }, "inserted");
  h.kernel.turnEnded({ taskId: accepted.item.taskId, stopReason: "end_turn", inserted: ["m1"] }, () => "Here is the cat.");
  s.note("xsb.turn.ended", { turnId: "turn-1", stopReason: "end_turn" });
  s.feed.appendConversationEntry("publication_x", { kind: "plugin", id: "p", label: "P" }, "## Done");
  h.setAgent(other.agentId, { title: "Renamed", avatar: "fox" });
  h.archive.update(other.agentId, true);
  await h.hooks.settled();
  const before = views(h.state);
  const live = Object.fromEntries(PROJECTORS.map(p => [p.name, h.state.view(sessionStream(s.id), p)]));
  assert.deepEqual(before[sessionStream(s.id)], live, "every view survives JSON");
  assert.equal(h.state.tasks.get(accepted.item.taskId!)?.status, "completed");
  assert.equal(s.rec.conversed, true);
  assert.deepEqual(Object.keys(s.rec.plans ?? {}), ["p"]);

  fs.rmSync(h.paths.projections, { recursive: true, force: true });
  assert.deepEqual(views(new Hub(h.paths.project).state), before, "replayed from the streams alone");
  h.state.close();
  assert.ok(fs.readdirSync(h.paths.projections).length, "snapshots were written");
  const snapshotted = new Hub(h.paths.project);
  const read = t.mock.method(snapshotted.state.streams, "read");
  assert.deepEqual(views(snapshotted.state), before, "restored from snapshots");
  assert.ok(read.mock.calls.every(call => (call.arguments[1] ?? 0) > 0), "with no replay from the start");
});

test("events and fields this build does not know pass by: the project opens and folds as before", t => {
  const h = hub(t), s = h.createConversation();
  const before = views(h.state);
  h.state.commit(PROJECT, [{ type: "ext.future.registered", data: { anything: [1, 2] } }, { type: "xsb.agent.reshaped", v: 3, data: { agentId: s.agentId } }]);
  h.state.commit(sessionStream(s.id), [{ type: "xsb.title.set", data: { title: "Kept", future: { nested: true } } }, { type: "xsb.turn.teleported", data: {} }]);
  const reopened = new Hub(h.paths.project);
  assert.equal(reopened.session(s.id).rec.title, "Kept");
  // Besides the title, only the time of the session's last event moved.
  const known = (all: ReturnType<typeof views>) => {
    for (const stream of Object.values(all)) {
      const rec = (stream.session as { rec?: Record<string, unknown> }).rec;
      if (rec) { delete rec.updatedAt; delete rec.title; }
    }
    return all;
  };
  assert.deepEqual(known(views(reopened.state)), known(before));
});

test("a torn last commit is cut off at the next start: it never happened", t => {
  const h = hub(t), s = h.createConversation();
  s.note("xsb.title.set", { title: "Kept" });
  const file = path.join(h.paths.streams, `${sessionStream(s.id)}.jsonl`);
  const size = fs.statSync(file).size;
  fs.appendFileSync(file, JSON.stringify({ seq: 99, ts: "", events: [{ type: "xsb.title.set", data: { title: "Torn" } }] }).slice(0, 40));
  const after = new Hub(h.paths.project); after.stopping = true;
  assert.equal(after.session(s.id).rec.title, "Kept");
  assert.equal(fs.statSync(file).size, size, "the torn tail is gone from the file");
  after.session(s.id).note("xsb.title.set", { title: "Next" });
  assert.equal(new Hub(h.paths.project).session(s.id).rec.title, "Next");
  assert.deepEqual([...after.state.streams.read(sessionStream(s.id))].map(c => c.seq), [1, 2, 3], "and the next commit follows the last whole one");
});

test("a manifest requiring an unknown feature opens the project read-only: reads work, every write is refused", async t => {
  const dir = scratch(t), project = path.join(dir, "project");
  const first = new Hub(project); first.stopping = true;
  const s = first.createConversation("claude", "Old work");
  s.feed.emit({ sessionUpdate: "agent_message_chunk", content: text("history to keep") });
  await first.hooks.settled(); await first.backends.close();
  const manifest = path.join(first.paths.dir, "manifest.json");
  fs.writeFileSync(manifest, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifest, "utf8")), requires: ["sharded-streams"] }));
  const streams = () => fs.readdirSync(first.paths.streams, { recursive: true }).map(String).sort().map(f => [f, fs.statSync(path.join(first.paths.streams, f)).size]);
  const bytes = streams(), manifestText = fs.readFileSync(manifest, "utf8");

  const h = new Hub(project);
  assert.equal(h.readOnly, true);
  assert.deepEqual(h.paths.missing, ["sharded-streams"]);
  await h.start();
  const socket = net.connect(h.paths.socket("acp")); await once(socket, "connect");
  const client = new Connection(socket, socket);
  t.after(async () => { client.close(); socket.destroy(); await h.shutdown(); });
  await client.request("initialize", { protocolVersion: PROTOCOL_VERSION, info: { name: "reader", version: "0" }, capabilities: { _meta: { [Agents.capability]: {}, [History.capability]: {} } } });
  const { agents } = await client.request<{ agents: { id: string; name: string }[] }>(Agents.list, {});
  assert.deepEqual(agents.map(a => a.name), ["Old work"]);
  const page = await client.request<{ updates: any[] }>(History.page, { sessionId: s.id });
  assert.ok(page.updates.some(u => u.content?.text === "history to keep"));
  assert.deepEqual((await client.request<{ tasks: unknown[] }>(Tasks.list, {})).tasks, []);
  for (const [method, params] of [
    ["session/prompt", { sessionId: s.id, prompt: [text("hi")] }],
    ["session/new", { cwd: project, mcpServers: [] }],
    [Agents.set, { agentId: s.agentId, title: "Renamed" }],
    [Agents.delete, { agentId: s.agentId }],
  ] as const) {
    await assert.rejects(client.request(method, params), (e: any) => e.data?.reason === "read_only" && /requires sharded-streams/.test(e.message), method);
  }
  client.notify("session/cancel", { sessionId: s.id });
  await client.request(Agents.list, {});
  assert.deepEqual(streams(), bytes, "nothing was written");
  assert.equal(fs.readFileSync(manifest, "utf8"), manifestText, "the manifest is left as the newer build wrote it");
  assert.throws(() => h.state.commit(PROJECT, [{ type: "xsb.agent.deleted", data: {} }]), /read-only/);
});

test("project relocation keeps identity and resolves managed paths while preserving external paths", async t => {
  const dir = scratch(t), first = path.join(dir, "old"), second = path.join(dir, "new"), h = new Hub(first); h.stopping = true;
  const s = h.createConversation(); bind(s, "old-binding");
  const external = path.join(dir, "external.txt");
  const file = h.paths.reference(path.join(first, "report.txt"));
  const outside = h.paths.reference(external);
  await h.hooks.settled(); fs.renameSync(first, second);
  const after = new Hub(second); after.stopping = true;
  assert.equal(after.paths.projectId, h.paths.projectId);
  assert.equal(after.agent(s.agentId).workspace, second);
  assert.equal(after.paths.resolveStored(file), path.join(second, "report.txt"));
  assert.equal(after.paths.resolveStored(outside), external);
  assert.equal(after.session(s.id).rec.renew, "project_moved");
  assert.equal(after.session(s.id).rec.backendSessionId, undefined);
});

test("a full project copy gets its own stable identity", t => {
  const dir = scratch(t), original = new Paths(path.join(dir, "original"));
  original.prepare();
  const originalId = original.projectId;
  const copy = new Paths(path.join(dir, "copy"));
  fs.cpSync(original.project, copy.project, { recursive: true });
  // A window started opening the copy first, but has not yet updated its UUID when the source opens.
  original.prepare([copy.project]);
  assert.equal(original.projectId, originalId);
  copy.prepare();
  assert.notEqual(copy.projectId, original.projectId);
  assert.equal(copy.resolveStored(path.join(original.project, "report.txt")), path.join(copy.project, "report.txt"));
  const reopened = new Paths(copy.project); reopened.prepare();
  assert.equal(reopened.projectId, copy.projectId);
  assert.equal(new Paths(original.project).projectId, original.projectId);
});

test("two Hubs opening copies concurrently retain independent UUIDs after the common source is gone", async t => {
  const dir = scratch(t), original = new Paths(path.join(dir, "gone"));
  original.prepare();
  const copies = ["first", "second"].map(name => {
    const copy = new Paths(path.join(dir, name));
    fs.cpSync(original.project, copy.project, { recursive: true });
    return copy;
  });
  fs.rmSync(original.project, { recursive: true });
  const [first, second] = copies;
  const results = await Promise.allSettled([hubSocket(first, true), hubSocket(second, true, process.env, [first.project])]);
  let secondId: string;
  try {
    for (const result of results) if (result.status === "rejected") throw result.reason;
    assert.equal(first.projectId, original.projectId);
    secondId = second.projectId;
    assert.notEqual(secondId, first.projectId);
  } finally {
    for (const result of results) if (result.status === "fulfilled") result.value.destroy();
    for (const copy of copies) stopHub(copy);
    for (let i = 0; copies.some(p => readHubInfo(p)) && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 20));
  }
  for (const copy of copies) assert.equal(readHubInfo(copy), null);
  second.prepare(); first.prepare();
  assert.equal(second.projectId, secondId);
  assert.equal(first.projectId, original.projectId);
});

test("relocation preserves the UUID through path aliases and reuse of the old directory", t => {
  const dir = scratch(t), first = new Paths(path.join(dir, "first"));
  first.prepare();
  const alias = new Paths(path.join(dir, "alias"));
  fs.symlinkSync(first.project, alias.project, "junction");
  alias.prepare([first.project]);
  assert.equal(alias.projectId, first.projectId);
  first.prepare();
  assert.equal(first.projectId, alias.projectId);

  const moved = new Paths(path.join(dir, "moved"));
  fs.renameSync(first.project, moved.project);
  const unrelated = new Paths(first.project); unrelated.prepare();
  moved.prepare([unrelated.project]);
  assert.equal(moved.projectId, first.projectId);
  assert.notEqual(moved.projectId, unrelated.projectId);
});

test("what an interrupted creation or purge leaves, the next start removes", async t => {
  const h = hub(t), s = h.createConversation();
  fs.mkdirSync(h.paths.agentDir(s.agentId), { recursive: true });
  fs.writeFileSync(h.paths.instructions(s.agentId), "be brief");
  // A creation cut short: the session's stream is written, the project never listed it.
  h.state.commit(sessionStream("ses_orphan"), [{ type: "xsb.session.started", data: { agentId: "chat_never", main: true } }]);
  await h.deleteConversation(s.agentId);
  // A purge cut short: the project forgot the conversation, its stream and folder were still there.
  h.state.remove = () => { throw Error("interrupted purge"); };
  assert.throws(() => h.purgeDeleted(), /interrupted purge/);
  const stream = (id: string) => path.join(h.paths.streams, `${sessionStream(id)}.jsonl`);
  assert.ok(fs.existsSync(stream(s.id)) && fs.existsSync(stream("ses_orphan")));
  const restored = new Hub(h.paths.project); restored.stopping = true;
  assert.equal(restored.state.agent(s.agentId), undefined);
  assert.equal(restored.state.sessions.has(s.id), false);
  assert.ok(!fs.existsSync(stream(s.id)) && !fs.existsSync(stream("ses_orphan")));
  assert.equal(fs.existsSync(h.paths.agentDir(s.agentId)), false);
  assert.deepEqual(restored.purgeDeleted(), { conversations: 0, bytes: 0 });
  assert.deepEqual(records(restored.state, s.id), []);
});
