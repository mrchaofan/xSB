/**
 * The kernel alone: no hub, no sessions, no backend, no ACP. A scratch store and the hooks; what a session would
 * report is reported by hand. What is checked here holds for every backend.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Addr, Task } from "@xsb/protocol";
import { Hooks, isVeto } from "../src/hooks.ts";
import type { HookReports } from "../src/hooks.ts";
import { Kernel, SYSTEM, USER } from "../src/kernel.ts";
import type { KernelHooks, TurnReport } from "../src/kernel.ts";
import { Paths } from "../src/paths.ts";
import { PROJECT, State, sessionStream } from "../src/state.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xsb-kernel-"));
const paths = new Paths(dir);
const logged: string[] = [];
const state = new State(paths, line => logged.push(line));
for (const id of ["a", "b", "c"]) state.commit(PROJECT, [{ type: "xsb.agent.created", data: { agent: { id, name: id, description: "", backend: "mock", workspace: dir, createdAt: "" } } }]);
for (const [agentId, sessionId] of [["b", "sb"], ["b", "sx"], ["b", "s1"], ["b", "s2"], ["b", "s3"], ["a", "s4"], ["a", "s5"]]) {
  state.commit(sessionStream(sessionId), [{ type: "xsb.session.started", data: { agentId, main: false } }]);
  state.commit(PROJECT, [{ type: "xsb.session.created", data: { sessionId, agentId, main: false } }]);
}
/** What a hub start settles, session by session. */
const restart = (k: Kernel, abandoned: boolean, sessions: Iterable<string> = k.state.sessions.keys()) => {
  const all = { dropped: [] as ReturnType<Kernel["restart"]>["dropped"], taken: [] as ReturnType<Kernel["restart"]>["taken"] };
  for (const sessionId of sessions) {
    const { dropped, taken } = k.restart(sessionId, abandoned);
    all.dropped.push(...dropped);
    all.taken.push(...taken);
  }
  return all;
};

const vetoes: string[] = [];
const reports: HookReports = { vetoed: (point, _p, veto) => vetoes.push(`${point}: ${veto.veto}`) };
const hooks: KernelHooks = new Hooks(reports);
const kernel = new Kernel(state, hooks);

const B: Addr = { agentId: "b", sessionId: "sb" };
let n = 0;
/** What the user says in a session: accepted, or refused. */
const say = (to: Addr, text: string, k = kernel) => k.accept(to, [{ type: "text", text }], `msg-${++n}`);
/** What the user asks of a session with no open task: a task, given as their own message. */
const give = (to: Addr, title: string): Task => {
  const accepted = say(to, title);
  assert.ok(!isVeto(accepted) && accepted.item.kind === "task");
  return state.tasks.get(accepted.item.taskId!)!;
};
const mailOf = (task: Task) => [...state.mail.values()].find((m) => m.taskId === task.id && m.kind === "task")!;
/** The executor was given it. */
const handed = (task: Task): Task => {
  const item = mailOf(task);
  kernel.given([{ messageId: item.id, about: { agentId: task.to.agentId, sessionId: task.to.sessionId, taskId: task.id } }], "backend-1", item.id);
  return state.tasks.get(task.id)!;
};
const ended = (task: Task, report: Omit<TurnReport, "taskId" | "inserted"> & { inserted?: string[] }, record = "", k = kernel) =>
  k.turnEnded({ taskId: task.id, inserted: [], ...report }, () => record);

// Done and stopped share one pipeline: the end says why and who.
{
  const t = handed(give(B, "done"));
  assert.equal(t.initiator.kind, "user");
  assert.equal(t.status, "running");
  ended(t, { stopReason: "end_turn" }, "DONE");
  assert.deepEqual([state.tasks.get(t.id)!.status, state.tasks.get(t.id)!.result], ["completed", "DONE"]);
  assert.deepEqual(state.tasks.get(t.id)!.ended, { reason: "completed", stopper: SYSTEM });
  const u = handed(give(B, "by the user"));
  const stopped = kernel.stop(u, "Cancelled by the user.");
  assert.equal(stopped, undefined, "the task ends at once");
  assert.equal(state.tasks.get(u.id)!.status, "cancelled");
  assert.deepEqual(state.tasks.get(u.id)!.ended, { reason: "cancelled", stopper: USER });
  assert.equal(kernel.stop(state.tasks.get(u.id)!, ""), undefined, "an ended task is not stopped again");
  console.log("ok 1 one end for done and stopped");
}

// task.pre_stop: a veto of a user stop keeps the task and is reported for the audit; a decider that throws vetoes
// (fail-closed). What the hub fails is not asked: it ends however the deciders would answer.
{
  const t = give(B, "kept");
  const audit = new Hooks(reports) as KernelHooks;
  const guarded = new Kernel(state, audit);
  let keep = true;
  audit.decider("task.pre_stop", (p) => (keep ? { veto: "keep it" } : p));
  const refused = guarded.stop(t, "");
  assert.ok(isVeto(refused));
  assert.equal(state.tasks.get(t.id)!.status, "queued");
  assert.match(vetoes.at(-1)!, /^task.pre_stop: keep it/);
  keep = false;
  audit.decider("task.pre_stop", () => { throw new Error("quota"); });
  const thrown = guarded.stop(t, "");
  assert.deepEqual(thrown, { veto: "task.pre_stop: quota" });
  assert.equal(state.tasks.get(t.id)!.status, "queued");
  const whole = guarded.stopSession(B);
  assert.ok(isVeto(whole), "a user stop of a session is vetoed as a whole");
  assert.equal(state.tasks.get(t.id)!.status, "queued");
  assert.ok(state.mail.has(mailOf(t).id), "nothing was taken back by the vetoed stop");
  kernel.stop(t, "");
  const failed = give(B, "failed by the hub");
  const asked = vetoes.length;
  guarded.turnEnded({ taskId: failed.id, stopReason: "end_turn", failure: "could not bind", inserted: [] }, () => "");
  assert.deepEqual([state.tasks.get(failed.id)!.status, state.tasks.get(failed.id)!.ended], ["failed", { reason: "error", stopper: SYSTEM }]);
  assert.equal(vetoes.length, asked, "task.pre_stop is not asked");
  console.log("ok 2 deciders veto user stops, fail-closed; the hub's failures are not asked");
}

// One open task per session; `message.pre_submit` decides what is delivered, and as what.
{
  const first = say(B, "opens a task"), more = say(B, "more of it");
  assert.ok(!isVeto(first) && !isVeto(more));
  assert.equal(first.item.kind, "task");
  assert.deepEqual([more.item.kind, more.item.taskId], ["message", first.item.taskId], "what the user says next is more of the open task");
  assert.equal(kernel.openTask(B.sessionId)!.id, first.item.taskId);
  assert.equal(state.ledger.get(first.item.id)!.state, "submitted");
  assert.equal(state.ledger.get(more.item.id)!.state, "submitted");
  let policy = true;
  const again: boolean[] = [];
  hooks.decider("message.pre_submit", (p) => {
    again.push(p.again);
    const said = p.item.prompt[0]?.type === "text" ? p.item.prompt[0].text : "";
    if (policy && said === "boom") throw new Error("broken policy");
    if (policy && said === "nobody") return { veto: "not deliverable" };
    return policy && said === "rewrite me" ? { ...p, prompt: [{ type: "text", text: "rewritten" }] } : p;
  });
  const boom = say(B, "boom");
  assert.ok(isVeto(boom), "a delivery policy that throws refuses it (fail-closed)");
  assert.equal(state.ledger.get(`msg-${n}`)!.state, "discarded_unseen");
  assert.ok(!state.mail.has(`msg-${n}`));
  assert.equal(state.tasks.get(first.item.taskId!)!.status, "queued", "a refused message of an open task leaves the task alone");
  const rewritten = say(B, "rewrite me");
  assert.ok(!isVeto(rewritten));
  assert.deepEqual(rewritten.prompt, [{ type: "text", text: "rewritten" }]);
  assert.deepEqual(rewritten.item.prompt, [{ type: "text", text: "rewrite me" }], "the mail keeps what the user said");
  kernel.stop(state.tasks.get(first.item.taskId!)!, "");
  const lost = say(B, "nobody");
  assert.ok(isVeto(lost));
  const lostTask = [...state.tasks.values()].at(-1)!;
  assert.equal(lostTask.status, "failed", "a task that cannot be delivered is an error");
  assert.equal(lostTask.ended?.reason, "error");
  assert.equal(kernel.openTask(B.sessionId), undefined);
  assert.ok(again.length && again.every((a) => !a), "each was given for the first time");
  policy = false;
  console.log("ok 3 one open task; delivery decisions");
}

// Implicit completion: a turn's end ends its task with the record of the work, as task.pre_complete judges.
{
  const plain = handed(give(B, "implicit"));
  ended(plain, { stopReason: "end_turn" }, "THE ANSWER");
  assert.deepEqual([state.tasks.get(plain.id)!.status, state.tasks.get(plain.id)!.result], ["completed", "THE ANSWER"]);

  const limited = handed(give(B, "limited"));
  ended(limited, { stopReason: "max_tokens" }, "half");
  assert.equal(state.tasks.get(limited.id)!.status, "failed");
  assert.match(state.tasks.get(limited.id)!.result!, /half\n\(The turn ended: max_tokens\.\)/);

  const cancelled = handed(give(B, "cancelled turn"));
  ended(cancelled, { stopReason: "cancelled" }, "cut");
  assert.equal(state.tasks.get(cancelled.id)!.status, "running", "a cancelled turn's task ends by its stop, not by it");
  ended(cancelled, { stopReason: "end_turn", continues: true }, "unfinished");
  assert.equal(state.tasks.get(cancelled.id)!.status, "running", "input carried into the next turn carries the task");
  ended(cancelled, { stopReason: "end_turn", failure: "backend crashed" }, "later");
  assert.equal(state.tasks.get(cancelled.id)!.status, "failed");
  assert.equal(state.tasks.get(cancelled.id)!.ended?.reason, "error");

  const never = give(B, "never given");
  ended(never, { stopReason: "end_turn", failure: "could not bind" });
  assert.equal(state.tasks.get(never.id)!.status, "failed", "a failed turn fails its task even if it never reached the model");

  const judged = new Hooks(reports) as KernelHooks;
  const judging = new Kernel(state, judged);
  judged.decider("task.pre_complete", (p) => (p.result === "BAD" ? { ...p, verdict: "fail", why: "rejected" } : p));
  const bad = handed(give(B, "judged"));
  ended(bad, { stopReason: "end_turn" }, "BAD", judging);
  assert.deepEqual([state.tasks.get(bad.id)!.status, state.tasks.get(bad.id)!.result, state.tasks.get(bad.id)!.ended?.reason], ["failed", "BAD\nrejected", "error"]);
  judged.decider("task.pre_complete", () => { throw new Error("judge down"); });
  const vetoed = handed(give(B, "unjudged"));
  ended(vetoed, { stopReason: "end_turn" }, "OK", judging);
  assert.equal(state.tasks.get(vetoed.id)!.status, "running", "a throwing judge does not complete it (fail-closed)");
  kernel.stop(state.tasks.get(vetoed.id)!, "");

  const old = handed(give(B, "pre-upgrade task"));
  const oldRecord = { ...old, produces: "frame", inputs: ["character/lead"] };
  state.commit(sessionStream(old.to.sessionId), [{ type: "xsb.task.created", data: { task: oldRecord } }]);
  ended(old, { stopReason: "end_turn" }, "Frame saved to shot.png");
  assert.equal(state.tasks.get(old.id)!.status, "completed");
  assert.equal(state.tasks.get(old.id)!.result, "Frame saved to shot.png");
  console.log("ok 4 implicit completion");
}

// The ledger only moves forward, from the receipts and the end of their turn; the stop of a turn decides the rest.
{
  const about = { agentId: "b", sessionId: "sx" };
  kernel.receipt("m1", about, "inserted");
  kernel.receipt("m2", about, "not_inserted");
  kernel.turnEnded({ stopReason: "cancelled", inserted: ["m1"] }, () => "");
  assert.equal(state.ledger.get("m1")!.state, "inserted_unprocessed");
  assert.equal(state.ledger.get("m2")!.state, "discarded_unseen", "-32800: it never got in");
  kernel.mark("m1", "submitted");
  assert.equal(state.ledger.get("m1")!.state, "inserted_unprocessed", "never back");
  kernel.receipt("m3", about, "inserted");
  kernel.turnEnded({ stopReason: "end_turn", failure: "backend gone", inserted: ["m3"] }, () => "");
  assert.equal(state.ledger.get("m3")!.state, "inserted_unprocessed", "a failure cannot revoke the insertion");
  kernel.receipt("m4", about, "inserted");
  kernel.turnEnded({ stopReason: "end_turn", inserted: ["m4"] }, () => "");
  kernel.mark("m4", "discarded_unseen");
  assert.equal(state.ledger.get("m4")!.state, "inserted", "what got in is not said never to have");
  kernel.receipt("m5", about, "unknown");
  assert.equal(state.ledger.get("m5")!.state, "insertion_uncertain");
  kernel.receipt("m5", about, "inserted");
  assert.equal(state.ledger.get("m5")!.state, "inserted", "real evidence of insertion still upgrades it");
  console.log("ok 5 ledger");
}

// Observers get the kernel's events as they are committed, with the views already current; one that throws, or
// rejects, is logged and keeps neither the commit nor the others from the event.
{
  let tries = 0;
  const seen: string[] = [];
  const offs = [
    state.on("xsb.task.created", () => {
      tries++;
      throw new Error("broken");
    }),
    state.on("xsb.task.", async ({ event }) => { if (event.type === "xsb.task.ended") throw new Error("broken later"); }),
    state.on("xsb.", ({ event, stream, seq }) => {
      const data = event.data as any;
      const id = data.taskId ?? data.task?.id ?? data.entry?.messageId ?? data.item?.id;
      const status = data.task ? state.tasks.get(id)?.status : data.taskId ? state.tasks.get(id)?.status : data.entry?.state;
      assert.equal(stream, sessionStream(B.sessionId));
      assert.ok(seq > 0, "committed");
      seen.push(`${event.type} ${status ?? ""}`.trim());
    }),
  ];
  const t = give(B, "observed");
  assert.equal(state.tasks.get(t.id)!.status, "queued", "the commit stands");
  kernel.stop(t, "");
  await new Promise(setImmediate);
  for (const off of offs) off();
  assert.equal(tries, 1);
  assert.deepEqual(seen, [
    "xsb.task.created queued", "xsb.inbox.added", "xsb.ledger.marked submitted",
    "xsb.ledger.marked discarded_unseen", "xsb.inbox.removed", "xsb.task.ended cancelled",
  ]);
  assert.deepEqual(logged.map(line => line.replace(/ on .*/, "")), ["subscriber xsb.task.created failed", "observer xsb.task. failed"]);
  console.log("ok 6 observers");
}

// A stop ends its task when it is committed: a turn that ends afterwards does not complete it, a restart keeps it
// stopped, and what got into the conversation is not said never to have.
{
  const t = handed(give(B, "stopped across a restart"));
  const mail = mailOf(t);
  kernel.mark(mail.id, "inserted");
  assert.equal(kernel.stopSession(B), undefined);
  assert.deepEqual([state.tasks.get(t.id)!.status, state.tasks.get(t.id)!.ended], ["cancelled", { reason: "cancelled", stopper: USER }]);
  assert.equal(kernel.stop(state.tasks.get(t.id)!, ""), undefined, "stopped once");
  assert.equal(state.ledger.get(mail.id)!.state, "inserted", "the ledger keeps what happened");
  ended(t, { stopReason: "end_turn" }, "unrelated words");
  assert.equal(state.tasks.get(t.id)!.status, "cancelled", "a turn's end does not complete a stopped task");
  const again = new State(paths);
  restart(new Kernel(again, new Hooks(reports)), false);
  assert.equal(again.tasks.get(t.id)!.status, "cancelled");
  console.log("ok 7 a stop survives a restart; the ledger is not rewritten");
}

// A restart never replays: unsent mail is discarded, mail in doubt is uncertain, taken-in mail is settled; the tasks fail.
{
  const [S1, S2, S3] = ["s1", "s2", "s3"].map((sessionId) => ({ agentId: "b", sessionId }));
  const unsent = give(S1, "never sent");
  const offered = handed(give(S2, "offered, unanswered"));
  const inside = handed(give(S3, "in the conversation"));
  const insideMail = mailOf(inside);
  kernel.mark(insideMail.id, "inserted");
  const ids = [unsent, offered, inside].map((t) => mailOf(t).id);
  const { dropped, taken } = restart(kernel, false, [S1.sessionId, S2.sessionId, S3.sessionId]);
  assert.equal(state.mail.size, 0, "nothing waits to be given again");
  assert.equal(state.ledger.get(ids[0])!.state, "discarded_unseen");
  assert.equal(state.ledger.get(ids[1])!.state, "insertion_uncertain");
  assert.equal(state.ledger.get(ids[2])!.state, "inserted");
  assert.deepEqual(dropped.map((m) => m.id).sort(), ids.slice(0, 2).sort());
  assert.deepEqual(taken.map((m) => m.id), [insideMail.id]);
  assert.ok([unsent, offered, inside].every((t) => state.tasks.get(t.id)!.status === "failed"));
  assert.match(state.tasks.get(inside.id)!.result!, /how far it got is unknown/);
  console.log("ok 8 restart does not replay");
}

// Abandoned: the same settlement, but what was open ends as interrupted by the user.
{
  const left = give({ agentId: "a", sessionId: "s4" }, "left open");
  const running = handed(give({ agentId: "a", sessionId: "s5" }, "left running"));
  const [leftId, offeredId] = [mailOf(left).id, mailOf(running).id];
  restart(kernel, true);
  assert.equal(state.mail.size, 0);
  assert.ok([left, running].every((t) => state.tasks.get(t.id)!.status === "interrupted" && state.tasks.get(t.id)!.ended!.stopper.kind === "user"));
  assert.equal(state.ledger.get(offeredId)!.state, "insertion_uncertain", "what the backend was offered is in doubt, not unseen");
  assert.equal(state.ledger.get(leftId)!.discardReason, "abandoned");
  console.log("ok 9 abandoned");
}

// Durable terminal prompts/tasks cannot become work again, when a session would take them or when the hub restarts.
{
  const message = say(B, "discarded");
  assert.ok(!isVeto(message));
  kernel.mark(message.item.id, "discarded_unseen");
  const task = state.tasks.get(message.item.taskId!)!;
  handed(task);
  ended(task, { stopReason: "end_turn" }, "done");
  assert.ok(state.mail.has(message.item.id), "its mail is still in the inbox");
  restart(kernel, false);
  assert.ok(!state.mail.has(message.item.id));
  assert.equal(state.tasks.get(task.id)!.status, "completed");
  // A discarded input settles its open task as an error rather than being given.
  const late = give(B, "discarded before delivery");
  const lateMail = mailOf(late);
  kernel.mark(lateMail.id, "discarded_unseen");
  assert.equal(kernel.settled(lateMail), true);
  assert.equal(state.tasks.get(late.id)!.status, "failed");
  assert.ok(!state.mail.has(lateMail.id));
  console.log("ok 10 terminal input is not replayed");
}
fs.rmSync(dir, { recursive: true, force: true });
console.log("kernel: ok");
