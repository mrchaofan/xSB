/**
 * The kernel alone: no hub, no sessions, no backend, no ACP. A scratch store, the hooks, and a stand-in for the
 * effectors that says how busy each session is. What is checked here holds for every backend.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Addr, Task } from "@xsb/protocol";
import { Store } from "@xsb/store";
import { Hooks, isVeto } from "../src/hooks.ts";
import type { HookReports } from "../src/hooks.ts";
import { Kernel, SYSTEM, USER } from "../src/kernel.ts";
import type { KernelHooks, Route } from "../src/kernel.ts";
import type { MailItem } from "../src/state.ts";
import { State, ops } from "../src/state.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xsb-kernel-"));
const state = new State(new Store(dir));
state.load();
for (const id of ["a", "b", "c"]) state.commit([ops.putAgent({ id, name: id, description: "", backend: "mock", workspace: dir, createdAt: "" })]);

const vetoes: string[] = [];
const dead: string[] = [];
const reports: HookReports = { log: () => {}, vetoed: (point, _p, veto) => vetoes.push(`${point}: ${veto.veto}`), deadLetter: (point) => dead.push(point) };
const hooks: KernelHooks = new Hooks(reports);
/** Sessions that are busy. */
const busy = new Set<string>();
const kernel = new Kernel(state, hooks, (to) => ({ exists: state.agents.has(to.agentId), busy: busy.has(to.sessionId), ...(busy.has(to.sessionId) ? { turn: { id: `turn-${to.sessionId}`, taskIds: [...state.tasks.values()].filter((t) => t.to.sessionId === to.sessionId && t.status === "running").map((t) => t.id) } } : {}) }));
const routed: { item: MailItem; route: Route }[] = [];
hooks.on("message.routed", (r) => void routed.push(r));

const B: Addr = { agentId: "b", sessionId: "sb" };
let n = 0;
/** What the user asks of a session: a task, given as their own message. */
const give = (to: Addr, title: string): Task => kernel.dispatchUser(to, [{ type: "text", text: title }], `msg-${++n}`);
const mailOf = (task: Task) => [...state.mail.values()].find((m) => m.taskId === task.id)!;
/** The executor was given it. */
const handed = (task: Task): Task => {
  kernel.started(task.id);
  return state.tasks.get(task.id)!;
};
const settle = () => hooks.settled();

// Unowned backend execution is a policy hook; its default does not touch business state.
{
  const p = { ...B, run: { id: "background", turnId: null }, action: "show" as const };
  const before = state.tasks.size;
  assert.deepEqual(hooks.decide("acp.pre_unowned_run", p), p);
  const customHooks: KernelHooks = new Hooks(reports);
  new Kernel(state, customHooks, () => ({ exists: true, busy: false }));
  customHooks.decider("acp.pre_unowned_run", p => ({ ...p, action: "stop" }));
  assert.equal((customHooks.decide("acp.pre_unowned_run", p) as typeof p).action, "stop");
  customHooks.decider("acp.pre_unowned_run", () => { throw new Error("policy failed"); });
  assert.ok(isVeto(customHooks.decide("acp.pre_unowned_run", p)));
  assert.equal(state.tasks.size, before);
}

// Done and stopped share one pipeline: the end says why and who.
{
  const t = handed(give(B, "done"));
  assert.equal(t.initiator.kind, "user");
  kernel.turnEnded("sb", "end_turn", () => "DONE");
  assert.deepEqual([state.tasks.get(t.id)!.status, state.tasks.get(t.id)!.result], ["completed", "DONE"]);
  assert.deepEqual(state.tasks.get(t.id)!.ended, { reason: "completed", stopper: SYSTEM });
  const u = handed(give(B, "by the user"));
  const stopped = kernel.stop(u, USER, { status: "cancelled", reason: "cancelled", result: "Cancelled by the user." });
  assert.equal(stopped, undefined, "the task ends at once");
  assert.equal(state.tasks.get(u.id)!.status, "cancelled");
  assert.deepEqual(state.tasks.get(u.id)!.ended, { reason: "cancelled", stopper: USER });
  assert.equal(kernel.stop(state.tasks.get(u.id)!, USER, { status: "cancelled", reason: "cancelled", result: "" }), undefined, "an ended task is not stopped again");
  console.log("ok 1 one end for done and stopped");
}

// task.pre_stop: a veto keeps the task and is reported for the audit; a decider that throws vetoes (fail-closed).
{
  const t = give(B, "kept");
  const audit = new Hooks(reports) as KernelHooks;
  const guarded = new Kernel(state, audit, () => ({ exists: true, busy: false }));
  audit.decider("task.pre_stop", (p) => (p.stopper.kind === "system" ? { veto: "not the system's" } : p));
  const refused = guarded.stop(t, SYSTEM, { status: "cancelled", reason: "cancelled", result: "" });
  assert.ok(isVeto(refused));
  assert.equal(state.tasks.get(t.id)!.status, "queued");
  assert.match(vetoes.at(-1)!, /^task.pre_stop: not the system's/);
  audit.decider("task.pre_stop", () => { throw new Error("quota"); });
  const thrown = guarded.stop(t, USER, { status: "cancelled", reason: "cancelled", result: "" });
  assert.deepEqual(thrown, { veto: "task.pre_stop: quota" });
  assert.equal(state.tasks.get(t.id)!.status, "queued");
  const whole = guarded.stopSessions([{ to: B, pending: [], sent: [], inserted: [] }]);
  assert.ok(isVeto(whole), "a user stop of a session is vetoed as a whole");
  assert.equal(state.tasks.get(t.id)!.status, "queued");
  assert.ok(state.mail.has(mailOf(t).id), "nothing was taken back by the vetoed stop");
  kernel.stop(t, USER, { status: "cancelled", reason: "cancelled", result: "" });
  console.log("ok 2 deciders veto, fail-closed");
}

// One pipeline, `message.pre_deliver`: the user's word goes into a busy session's running work, else is a turn.
{
  const say = (from: MailItem["from"], text: string, to: Addr = B) => kernel.post({ to, from, kind: "message", prompt: [{ type: "text", text }] });
  busy.add("sb");
  const user = say({ kind: "user" }, "from the user");
  assert.equal(user.route, "interject");
  assert.equal(state.ledger.get(user.item.id)!.state, "submitted");
  busy.clear();
  const idle = say({ kind: "user" }, "now idle");
  assert.equal(idle.route, "turn");
  assert.equal(state.ledger.get(idle.item.id)!.state, "submitted");
  const gone = say({ kind: "user" }, "nobody", { agentId: "ghost", sessionId: "sg" });
  assert.equal(gone.route, "drop");
  assert.equal(state.ledger.get(gone.item.id)!.state, "discarded_unseen");
  assert.ok(!state.mail.has(gone.item.id));
  const lost = give({ agentId: "ghost", sessionId: "sg" }, "a task for nobody");
  await settle();
  assert.equal(state.tasks.get(lost.id)!.status, "failed", "a task that cannot be delivered is an error");
  assert.equal(state.tasks.get(lost.id)!.ended?.reason, "error");
  hooks.decider("message.pre_deliver", (p) => { if (p.item.prompt?.[0]?.type === "text" && p.item.prompt[0].text === "boom") throw new Error("broken policy"); return p; });
  const boom = say({ kind: "user" }, "boom");
  assert.equal(boom.route, "drop", "a delivery policy that throws drops it (fail-closed)");
  assert.equal(state.ledger.get(boom.item.id)!.state, "discarded_unseen");
  kernel.ack([user.item.id, idle.item.id]);
  console.log("ok 3 arbitration");
}

// Implicit completion: a turn's end ends the session's tasks with its last words, as task.pre_complete judges.
{
  const plain = handed(give(B, "implicit"));
  kernel.turnEnded("sb", "end_turn", () => "THE ANSWER");
  assert.deepEqual([state.tasks.get(plain.id)!.status, state.tasks.get(plain.id)!.result], ["completed", "THE ANSWER"]);

  const limited = handed(give(B, "limited"));
  kernel.turnEnded("sb", "max_tokens", () => "half");
  assert.equal(state.tasks.get(limited.id)!.status, "failed");
  assert.match(state.tasks.get(limited.id)!.result!, /half\n\(The turn ended: max_tokens\.\)/);

  const cancelled = handed(give(B, "cancelled turn"));
  kernel.turnEnded("sb", "cancelled", () => "cut");
  assert.equal(state.tasks.get(cancelled.id)!.status, "running", "a cancelled turn's tasks end by their stop, not by it");
  kernel.turnEnded("sb", "end_turn", () => "later", "backend crashed");
  assert.equal(state.tasks.get(cancelled.id)!.status, "failed");
  assert.equal(state.tasks.get(cancelled.id)!.ended?.reason, "error");

  const judged = new Hooks(reports) as KernelHooks;
  const judging = new Kernel(state, judged, () => ({ exists: true, busy: false }));
  judged.decider("task.pre_complete", (p) => (p.result === "BAD" ? { ...p, verdict: "fail", why: "rejected" } : p));
  const bad = handed(give(B, "judged"));
  judging.turnEnded("sb", "end_turn", () => "BAD");
  assert.deepEqual([state.tasks.get(bad.id)!.status, state.tasks.get(bad.id)!.result, state.tasks.get(bad.id)!.ended?.reason], ["failed", "BAD\nrejected", "error"]);
  judged.decider("task.pre_complete", () => { throw new Error("judge down"); });
  const vetoed = handed(give(B, "unjudged"));
  judging.turnEnded("sb", "end_turn", () => "OK");
  assert.equal(state.tasks.get(vetoed.id)!.status, "running", "a throwing judge does not complete it (fail-closed)");
  kernel.stop(state.tasks.get(vetoed.id)!, USER, { status: "cancelled", reason: "cancelled", result: "" });

  const old = handed(give(B, "pre-upgrade task"));
  const oldRecord = { ...old, produces: "frame", inputs: ["character/lead"] };
  state.commit([ops.putTask(oldRecord)]);
  kernel.turnEnded("sb", "end_turn", () => "Frame saved to shot.png");
  assert.equal(state.tasks.get(old.id)!.status, "completed");
  assert.equal(state.tasks.get(old.id)!.result, "Frame saved to shot.png");
  console.log("ok 4 implicit completion");
}

// The ledger only moves forward, from the receipts and what follows them; the stop of a turn decides the rest.
{
  const about = { agentId: "b", sessionId: "sx", from: { kind: "user" } as const };
  const receipt = (messageId: string, inserted = true) => hooks.emit("message.insertion_receipt", { messageId, about, inserted });
  receipt("m1");
  receipt("m2", false);
  hooks.emit("acp.turn_ended", { agentId: "b", sessionId: "sx", turnId: "turn-sx", stopReason: "cancelled", failed: false });
  await settle();
  assert.equal(state.ledger.get("m1")!.state, "inserted_unprocessed");
  assert.equal(state.ledger.get("m2")!.state, "discarded_unseen", "-32800: it never got in");
  hooks.emit("acp.session_update", { agentId: "b", sessionId: "sx", source: { agentId: "b", sessionId: "sx", turnId: null }, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "on" } } as any });
  await settle();
  assert.equal(state.ledger.get("m1")!.state, "inserted_unprocessed", "output does not prove model receipt");
  kernel.mark("m1", "queued");
  assert.equal(state.ledger.get("m1")!.state, "inserted_unprocessed", "never back");
  receipt("m3");
  hooks.emit("acp.turn_ended", { agentId: "b", sessionId: "sx", turnId: "turn-sx", stopReason: "cancelled", failed: false });
  hooks.emit("acp.session_renewed", { agentId: "b", sessionId: "sx" });
  await settle();
  assert.equal(state.ledger.get("m3")!.state, "inserted_unprocessed", "renewal cannot revoke the original insertion");
  receipt("m4");
  await settle();
  kernel.mark("m4", "discarded_unseen");
  assert.equal(state.ledger.get("m4")!.state, "inserted", "what got in is not said never to have");
  console.log("ok 5 ledger");
}

// Observers: isolated, tried again, then a dead letter.
{
  let tries = 0;
  let others = 0;
  hooks.on("task.created", () => {
    tries++;
    throw new Error("broken");
  });
  hooks.on("task.created", () => void others++);
  const t = give(B, "observed");
  await settle();
  assert.deepEqual([tries, others, dead], [3, 1, ["task.created"]]);
  kernel.stop(t, USER, { status: "cancelled", reason: "cancelled", result: "" });
  console.log("ok 6 observers");
}

// A stop ends its task when it is committed: a turn that ends afterwards does not complete it, a restart keeps it
// stopped, and what got into the conversation is not said never to have.
{
  busy.add("sb");
  const t = handed(give(B, "stopped across a restart"));
  const mail = mailOf(t);
  kernel.mark(mail.id, "inserted");
  assert.equal(kernel.stop(t, USER, { status: "cancelled", reason: "cancelled", result: "no" }), undefined);
  assert.deepEqual([state.tasks.get(t.id)!.status, state.tasks.get(t.id)!.ended], ["cancelled", { reason: "cancelled", stopper: USER }]);
  assert.equal(kernel.stop(state.tasks.get(t.id)!, USER, { status: "cancelled", reason: "cancelled", result: "" }), undefined, "stopped once");
  assert.equal(state.ledger.get(mail.id)!.state, "inserted", "the ledger keeps what happened");
  kernel.turnEnded("sb", "end_turn", () => "unrelated words");
  assert.equal(state.tasks.get(t.id)!.status, "cancelled", "a turn's end does not complete a stopped task");
  const again = new State(new Store(dir));
  again.load();
  new Kernel(again, new Hooks(reports), () => ({ exists: true, busy: false })).resume();
  assert.equal(again.tasks.get(t.id)!.status, "cancelled");
  busy.delete("sb");
  console.log("ok 7 a stop survives a restart; the ledger is not rewritten");
}

// Resume never replays: unsent mail is discarded (its task fails), mail in doubt is uncertain, taken-in mail is settled.
{
  const unsent = give(B, "never sent");
  const offered = give(B, "offered, unanswered");
  kernel.offered([{ messageId: mailOf(offered).id, about: { agentId: "b", sessionId: "sb", from: { kind: "user" } } }], "backend-1", "k1");
  const inside = handed(give(B, "in the conversation"));
  const insideMail = mailOf(inside);
  kernel.mark(insideMail.id, "inserted");
  const ids = [unsent, offered, inside].map((t) => mailOf(t).id);
  await settle();
  routed.length = 0;
  const taken = kernel.resume();
  await settle();
  assert.equal(routed.length, 0, "nothing is routed again");
  assert.ok(ids.every((id) => !state.mail.has(id)));
  assert.equal(state.ledger.get(ids[0])!.state, "discarded_unseen");
  assert.equal(state.ledger.get(ids[1])!.state, "insertion_uncertain");
  assert.equal(state.ledger.get(ids[2])!.state, "inserted");
  assert.deepEqual(taken.get("sb")?.map((m) => m.id), [insideMail.id]);
  assert.ok([unsent, offered, inside].every((t) => state.tasks.get(t.id)!.status === "failed"));
  console.log("ok 8 resume does not replay");
}

// Abandon: everything open ends as interrupted by the user; all mail leaves the inboxes unseen.
{
  give(B, "left open");
  handed(give(B, "left running"));
  const { tasks, mail } = kernel.abandon();
  assert.equal(tasks, 2);
  assert.equal(mail, 2);
  assert.equal(state.mail.size, 0);
  assert.ok([...state.tasks.values()].every((t) => t.status !== "running" && t.status !== "queued"));
  assert.ok([...state.tasks.values()].filter((t) => t.status === "interrupted").every((t) => t.ended!.stopper.kind === "user"));
  console.log("ok 9 abandon");
}

// Durable terminal prompts/tasks cannot be routed into new work, at routing or when the hub resumes.
{
  const message = kernel.post({ to: B, from: { kind: "user" }, kind: "message", prompt: [{ type: "text", text: "discarded" }] }).item;
  kernel.mark(message.id, "discarded_unseen");
  const task = handed(give(B, "finished before mail acknowledgement"));
  const taskMail = mailOf(task);
  kernel.turnEnded("sb", "end_turn", () => "done");
  assert.ok(state.mail.has(taskMail.id));
  await settle();
  routed.length = 0;
  kernel.resume(); await settle();
  assert.ok(!routed.some(r => r.item.id === message.id || r.item.id === taskMail.id));
  assert.ok(!state.mail.has(message.id) && !state.mail.has(taskMail.id));
  assert.equal(state.tasks.get(task.id)!.status, "completed");
  // A discarded input settles its open task as an error rather than delivering it.
  const late = give(B, "discarded before delivery");
  const lateMail = mailOf(late);
  kernel.mark(lateMail.id, "discarded_unseen");
  assert.equal(kernel.route(lateMail), "drop");
  assert.equal(state.tasks.get(late.id)!.status, "failed");
  assert.ok(!state.mail.has(lateMail.id));
  console.log("ok 10 terminal input is not replayed");
}
fs.rmSync(dir, { recursive: true, force: true });
console.log("kernel: ok");
