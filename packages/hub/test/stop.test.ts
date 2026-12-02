import assert from "node:assert/strict";
import { backendLimits } from "../src/config.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { Addr, Task } from "@xsb/protocol";
import { Store } from "@xsb/store";
import { Hooks, isVeto } from "../src/hooks.ts";
import { Kernel, USER } from "../src/kernel.ts";
import { State, ops } from "../src/state.ts";
import type { Input } from "../src/session.ts";

function setup(t: test.TestContext, cleanup = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xsb-stop-"));
  if (cleanup) t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = new State(new Store(dir));
  state.load();
  const A = { agentId: "a", sessionId: "sa" }, B = { agentId: "b", sessionId: "sb" }, C = { agentId: "c", sessionId: "sc" };
  for (const to of [A, B, C]) state.commit([
    ops.putAgent({ id: to.agentId, name: to.agentId, description: "", backend: "mock", workspace: dir, createdAt: "" }),
    ops.putSession({ id: to.sessionId, agentId: to.agentId, main: true, conversed: false, openForms: [], createdAt: "", updatedAt: "" }),
  ]);
  const hooks = new Hooks<any, any>({ log() {}, vetoed() {}, deadLetter() {} });
  const kernel = new Kernel(state, hooks);
  /** What the user says in a session; its message id is `m-<said>`. */
  const say = (to: Addr, said: string) => {
    const accepted = kernel.accept(to, [{ type: "text", text: said }], `m-${said}`);
    assert.ok(!isVeto(accepted));
    return accepted.item;
  };
  /** What the user asks of a session with no open task. */
  const give = (to: Addr, title: string) => state.tasks.get(say(to, title).taskId!)!;
  /** The backend is given input of a session: it is in flight until its receipt. */
  const offer = (to: Addr, id: string) => kernel.given([{ messageId: id, about: { ...to, from: { kind: "user" }, taskId: state.mail.get(id)?.taskId } }], "backend", id);
  const hand = (task: Task) => { offer(task.to, `m-${task.title}`); return state.tasks.get(task.id)!; };
  const stopped = (task: Task) => state.tasks.get(task.id)!.status === "cancelled";
  return { dir, state, hooks, kernel, A, B, C, say, give, offer, hand, stopped };
}

test("user stop cancels the entire accepted backlog of a session as one snapshot", async (t) => {
  const { state, hooks, kernel, B, C, say, give, hand, stopped } = setup(t);
  const running = hand(give(B, "running"));
  const queued = say(B, "queued"), message = say(B, "old instructions");
  assert.equal(queued.taskId, running.id, "what the user says while a task is open is more of it");
  assert.equal(state.ledger.get(message.id)?.state, "submitted", "it goes into the running turn");
  const elsewhere = hand(give(C, "another session"));
  assert.equal(kernel.stopSession(B), undefined);
  assert.ok(stopped(running), "the stop ends the task when it is committed, before the backend confirms");
  for (const id of [queued.id, message.id]) {
    assert.equal(state.mail.has(id), false);
    assert.equal(state.ledger.get(id)?.state, "discarded_unseen", "unread input is withdrawn, in the same transaction");
  }
  await hooks.settled();
  assert.equal(state.tasks.get(running.id)!.ended?.stopper.kind, "user");
  assert.equal(state.tasks.get(elsewhere.id)?.status, "running", "another session's work is not in the snapshot");
  const fresh = give(B, "fresh");
  assert.notEqual(fresh.id, running.id);
  assert.equal(state.tasks.get(fresh.id)?.status, "queued", "work after the snapshot is a new request");
});

test("user stop keeps inserted input in the ledger and withdraws only what was not sent", async (t) => {
  const { state, kernel, B, say, give, offer, hand } = setup(t);
  const task = hand(give(B, "running"));
  const inserted = state.mail.get(`m-${task.title}`)!;
  kernel.mark(inserted.id, "inserted");
  const sent = say(B, "sent");
  offer(B, sent.id);
  const unsent = say(B, "unsent");
  kernel.stopSession(B);
  assert.equal(state.ledger.get(inserted.id)?.state, "inserted");
  assert.equal(state.mail.has(sent.id), false, "a pending input leaves the inbox");
  assert.equal(state.ledger.get(sent.id)?.state, "submitted", "a sent input awaits its insertion receipt");
  assert.equal(state.ledger.get(unsent.id)?.state, "discarded_unseen", "only what was not sent is withdrawn");
});

test("ordinary task cancellation preserves unrelated queued work", (t) => {
  const { state, kernel, B, C, give, hand, stopped } = setup(t);
  const running = hand(give(B, "cancel only this"));
  const queued = give(C, "keep this");
  assert.equal(kernel.stop(running, USER, { status: "cancelled", reason: "cancelled", result: "cancel one" }), undefined);
  assert.ok(stopped(running));
  assert.equal(state.tasks.get(queued.id)?.status, "queued");
  assert.ok(state.mail.has(`m-${queued.title}`));
});

test("cancelled idle waits for an in-flight prompt's real insertion receipt", async (t) => {
  const { LiveSession } = await import("../src/session.ts");
  const { deferred } = await import("../src/util.ts");
  const { state, hooks, kernel, B, dir } = setup(t);
  const hub = {
    state, kernel, hooks, paths: { dir }, stopping: false,
    agentChanged() {}, log() {}, requests: { cancel() {} }, limits: () => backendLimits("mock"),
    rotateBridge() {},
  };
  const session = new LiveSession(hub as any, state.sessions.get(B.sessionId)!);
  const input = (id: string, inserted: boolean): Input => ({
    messageId: id, origin: { kind: "user" as const, messageId: id },
    content: [{ type: "text" as const, text: id }],
    inserted: deferred<void>(), in: inserted,
  });
  const first = input("first", true), pending = input("pending", false);
  first.batch = { inputs: [first], prefaces: [], backendSessionId: "backend" };
  pending.batch = { inputs: [pending], prefaces: [], backendSessionId: "backend" };
  const turn = { id: "old", first, inputs: [first, pending], held: [], inserted: true, started: true, done: deferred<any>() };
  session.current = turn;
  Object.assign(session.binding, { backend: { cancel() {}, caps: {} } });
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "running" });
  session.cancelUserWork();
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "cancelled" });
  assert.equal(session.current, turn, "idle alone does not mislabel pending input as unseen");
  (session as any).batchInserted(pending.batch);
  assert.equal(session.current, undefined);
  await hooks.settled();
  assert.equal(state.ledger.get("pending")?.state, "inserted_unprocessed");
});

test("stop timeout revokes the old tools and closes the backend before unfreezing", async (t) => {
  const { LiveSession } = await import("../src/session.ts");
  const { deferred } = await import("../src/util.ts");
  const { state, hooks, kernel, B, dir } = setup(t);
  const effects: string[] = [];
  const hub = {
    state, kernel, hooks, paths: { dir }, stopping: false,
    agentChanged() {}, log() {}, requests: { cancel() {} }, limits: () => backendLimits("mock"),
    rotateBridge() { effects.push("revoke"); },
    backends: { stop() { effects.push("remove process"); } },
  };
  const session = new LiveSession(hub as any, state.sessions.get(B.sessionId)!);
  const first = {
    messageId: "timeout", origin: { kind: "user" as const, messageId: "timeout" },
    prompt: [], content: [], in: true, inserted: deferred<void>(),
  };
  session.current = { id: "old", first, inputs: [first], held: [], inserted: true, started: true, done: deferred<any>() };
  Object.assign(session.binding, { backend: { cancel() { effects.push("cancel"); }, stop() { effects.push("close transport"); } } });
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "running" });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  session.cancelUserWork();
  assert.equal(session.acceptsTools, false);
  t.mock.timers.tick(10_000);
  assert.deepEqual(effects, ["cancel", "close transport", "revoke", "remove process"]);
  assert.equal(session.current, undefined);
  assert.equal(session.acceptsTools, true);
});
