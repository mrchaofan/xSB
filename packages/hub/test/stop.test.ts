import assert from "node:assert/strict";
import { contextPolicy } from "../src/context.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { Addr, Task } from "@xsb/protocol";
import { Store } from "@xsb/store";
import { Hooks, isVeto } from "../src/hooks.ts";
import { Kernel, USER } from "../src/kernel.ts";
import { State, ops } from "../src/state.ts";
import type { MailItem } from "../src/state.ts";
import type { Input } from "../src/session.ts";

function setup(t: test.TestContext, cleanup = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xsb-stop-"));
  if (cleanup) t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = new State(new Store(dir));
  state.load();
  const A = { agentId: "a", sessionId: "sa" }, B = { agentId: "b", sessionId: "sb" }, C = { agentId: "c", sessionId: "sc" };
  for (const to of [A, B, C]) state.commit([
    ops.putAgent({ id: to.agentId, name: to.agentId, description: "", backend: "mock", workspace: dir, createdAt: "" }),
    ops.putSession({ id: to.sessionId, agentId: to.agentId, main: true, createdAt: "", updatedAt: "" }),
  ]);
  const hooks = new Hooks<any, any>({ log() {}, vetoed() {}, deadLetter() {} });
  const busy = new Set<string>();
  const kernel = new Kernel(state, hooks, (to) => ({ exists: true, busy: busy.has(to.sessionId) }));
  /** What the user asks of a session; its message id is `m-<title>`. */
  const give = (to: Addr, title: string) => kernel.dispatchUser(to, [{ type: "text", text: title }], `m-${title}`);
  const hand = (task: Task) => { kernel.started(task.id); return state.tasks.get(task.id)!; };
  const stopped = (task: Task) => state.tasks.get(task.id)!.status === "cancelled";
  return { dir, state, hooks, busy, kernel, A, B, C, give, hand, stopped };
}

test("user stop cancels the entire accepted backlog of a session as one snapshot", async (t) => {
  const { state, hooks, busy, kernel, B, C, give, hand, stopped } = setup(t);
  const running = hand(give(B, "running"));
  busy.add(B.sessionId);
  const queued = give(B, "queued");
  const message = kernel.post({ to: B, from: { kind: "user" }, kind: "message", prompt: [{ type: "text", text: "old instructions" }] }).item;
  assert.equal(state.ledger.get(message.id)?.state, "submitted", "it goes into the running turn");
  const elsewhere = hand(give(C, "another session"));
  const withdrawn: string[] = [];
  hooks.on("message.withdrawn", (items: MailItem[]) => { withdrawn.push(...items.map((m) => m.id)); });
  assert.equal(kernel.stopSessions([{ to: B, pending: [], sent: [], inserted: [] }]), undefined);
  assert.ok([running, queued].every(stopped), "the stop ends the tasks when it is committed, before the backend confirms");
  assert.equal(state.mail.has(message.id), false);
  assert.equal(state.ledger.get(message.id)?.state, "discarded_unseen");
  await hooks.settled();
  assert.ok([running, queued].every((task) => state.tasks.get(task.id)!.ended?.stopper.kind === "user"));
  assert.ok(withdrawn.includes(message.id));
  assert.equal(state.tasks.get(elsewhere.id)?.status, "running", "another session's work is not in the snapshot");
  busy.clear();
  const fresh = give(B, "fresh");
  assert.equal(state.tasks.get(fresh.id)?.status, "queued", "work after the snapshot is a new request");
});

test("user stop keeps inserted input in the ledger and withdraws only what was not sent", async (t) => {
  const { state, kernel, B, give, hand } = setup(t);
  const task = hand(give(B, "running"));
  const inserted = state.mail.get(`m-${task.title}`)!;
  kernel.mark(inserted.id, "inserted");
  const sent = kernel.post({ to: B, from: { kind: "user" }, kind: "message", prompt: [{ type: "text", text: "sent" }] }).item;
  const withdrawn: string[] = [];
  kernel.hooks.on("message.withdrawn", (items: MailItem[]) => { withdrawn.push(...items.map((m) => m.id)); });
  kernel.stopSessions([{ to: B, pending: [sent.id], sent: [sent.id], inserted: [inserted.id] }]);
  assert.equal(state.ledger.get(inserted.id)?.state, "inserted");
  assert.equal(state.mail.has(sent.id), false, "a pending input leaves the inbox");
  assert.equal(state.ledger.get(sent.id)?.state, "submitted", "a sent input awaits its insertion receipt");
  await kernel.hooks.settled();
  assert.ok(!withdrawn.includes(sent.id) && !withdrawn.includes(inserted.id));
});

test("ordinary task cancellation preserves unrelated queued work", (t) => {
  const { state, kernel, B, give, hand, stopped } = setup(t);
  const running = hand(give(B, "cancel only this"));
  const queued = give(B, "keep this");
  const message = kernel.post({ to: B, from: { kind: "system" }, kind: "message", prompt: [{ type: "text", text: "keep message" }] }).item;
  assert.equal(kernel.stop(running, USER, { status: "cancelled", reason: "cancelled", result: "cancel one" }), undefined);
  assert.ok(stopped(running));
  assert.equal(state.tasks.get(queued.id)?.status, "queued");
  assert.ok(state.mail.has(message.id));
  assert.ok(state.mail.has(`m-${queued.title}`));
});

test("cancelled idle waits for an in-flight prompt's real insertion receipt", async (t) => {
  const { LiveSession } = await import("../src/session.ts");
  const { deferred } = await import("../src/util.ts");
  const { state, hooks, kernel, B, dir } = setup(t);
  const hub = {
    state, kernel, paths: { dir }, stopping: false,
    agentChanged() {}, log() {}, permissions: { cancel() {} }, policy: () => contextPolicy("mock"),
    delivery: { turnEnded() {} }, rotateBridge() {},
  };
  const session = new LiveSession(hub as any, state.sessions.get(B.sessionId)!);
  const input = (id: string, inserted: boolean): Input => ({
    messageId: id, origin: { kind: "user" as const, messageId: id },
    prompt: [{ type: "text" as const, text: id }], content: [{ type: "text" as const, text: id }],
    inserted: deferred<void>(), sent: "prompt" as const, in: inserted,
  });
  const first = input("first", true), pending = input("pending", false);
  pending.batch = [pending];
  const turn = { id: "old", first, inputs: [first, pending], held: [], items: [], inserted: true, started: true, done: deferred<any>() };
  session.current = turn;
  Object.assign(session, { backend: { cancel() {}, caps: {} } });
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "running" });
  session.beginUserStop();
  session.cancelUserWork();
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "cancelled" });
  assert.equal(session.current, turn, "idle alone does not mislabel pending input as unseen");
  (session as any).landed([pending]);
  assert.equal(session.current, undefined);
  await hooks.settled();
  assert.equal(state.ledger.get("pending")?.state, "inserted_unprocessed");
});

test("stop timeout revokes the old tools and closes the backend before unfreezing", async (t) => {
  const { LiveSession } = await import("../src/session.ts");
  const { deferred } = await import("../src/util.ts");
  const { state, kernel, B, dir } = setup(t);
  const effects: string[] = [];
  const hub = {
    state, kernel, paths: { dir }, stopping: false,
    agentChanged() {}, log() {}, permissions: { cancel() {} }, policy: () => contextPolicy("mock"),
    delivery: { turnEnded() {} }, rotateBridge() { effects.push("revoke"); },
    backends: { stop() { effects.push("remove process"); } },
  };
  const session = new LiveSession(hub as any, state.sessions.get(B.sessionId)!);
  const first = {
    messageId: "timeout", origin: { kind: "user" as const, messageId: "timeout" },
    prompt: [], content: [], in: true, inserted: deferred<void>(),
  };
  session.current = { id: "old", first, inputs: [first], held: [], items: [], inserted: true, started: true, done: deferred<any>() };
  Object.assign(session, { backend: { cancel() { effects.push("cancel"); }, stop() { effects.push("close transport"); } } });
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "running" });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  session.beginUserStop();
  session.cancelUserWork();
  assert.equal(session.acceptsTools, false);
  t.mock.timers.tick(10_000);
  assert.deepEqual(effects, ["cancel", "close transport", "revoke", "remove process"]);
  assert.equal(session.current, undefined);
  assert.equal(session.acceptsTools, true);
});
