/**
 * The kernel: the user's tasks, the inboxes, the ledger, and the hooks on them. It knows principals, tasks, messages
 * and events, and nothing of ACP, sessions, backends or clients: it can run, and be tested, without any of them.
 *
 * It is called, and never calls back. Delivery (delivery.ts) brings what the user does: what they say (`accept`), their
 * stops (`stopSession`, `stop`), and what a restart finds (`restart`). A session (session.ts) reports, through the
 * narrow `SessionLedger`, what its backend did with the inputs: given (`given`), not taken (`declined`), receipted
 * (`receipt`), and how its turn ended (`turnEnded`).
 *
 * A session has at most one open task of the user's: what the user says while none is open opens one, what they say
 * until it ends is more of it. It ends with the turn that runs it (`turnEnded`), or when it is stopped; every end goes
 * through `end`. Extensions decide whether a task may be stopped (`task.pre_stop`), whether a turn's end completes it
 * (`task.pre_complete`), whether a message is delivered (`message.pre_deliver`) and what the session is given for it
 * (`message.pre_submit`).
 */
import { isTerminal, textOf } from "@xsb/protocol";
import type { Addr, ContentBlock, DiscardReason, EndReason, LedgerEntry, LedgerState, Origin, Principal, StopReason, Task, TaskStatus } from "@xsb/protocol";
import type { Hooks, Veto } from "./hooks.ts";
import { isVeto } from "./hooks.ts";
import type { MailItem, State } from "./state.ts";
import { ops } from "./state.ts";
import { newId, now } from "./util.ts";

/** A message about to be delivered: a veto refuses it. */
export type Delivering = { to: Addr; from: Origin; item: MailItem };
/** What a session is to be given for a message: may be rewritten, or vetoed (then it is refused). */
export type Submission = { to: Addr; from: Origin; item: MailItem; prompt: ContentBlock[] };
/** A task its executor's turn ended with: `verdict` says whether that ends it, and how. */
export type Completion = { task: Task; result: string; verdict: "complete" | "fail"; why?: string };

export type KernelDecide = {
  "task.pre_stop": { task: Task; stopper: Principal };
  "task.pre_complete": Completion;
  "message.pre_deliver": Delivering;
  "message.pre_submit": Submission;
};

export type KernelObserve = {
  "task.created": Task;
  /** It reached its executor: the backend was given it. */
  "task.started": Task;
  /** Any change of a task, for whoever shows them. */
  "task.changed": Task;
  "task.ended": { task: Task; was: TaskStatus };
  /** Every change of the ledger: what became of a message, and why. */
  "message.ledger": LedgerEntry;
};

export type KernelHooks = Hooks<KernelDecide, KernelObserve>;

/** What the ledger says a message is about. */
export type About = Omit<LedgerEntry, "messageId" | "state" | "ts">;

/** How a session's turn ended, as the session reports it (`turnEnded`). */
export type TurnReport = {
  /** The user's task the turn's input belongs to, if any. */
  taskId?: string;
  stopReason: StopReason;
  failure?: string;
  /** The turn's inputs that got into the conversation. */
  inserted: string[];
  /** Input of the turn goes on in the next one: so does its task. */
  continues?: boolean;
};

/** What a session may tell the kernel: no more. */
export type SessionLedger = Pick<Kernel, "submission" | "withdraw" | "settled" | "given" | "declined" | "receipt" | "turnEnded">;

export const USER: Principal = { kind: "user" };
export const SYSTEM: Principal = { kind: "system" };

/** How a stop ends what it stops. */
type Stop = { status: "cancelled" | "failed"; reason: EndReason; result: string };

/** A task the user initiates with what they said. */
function newTask(to: Addr, prompt: ContentBlock[]): Task {
  const said = textOf(prompt).trim();
  const title = said.split("\n")[0].slice(0, 80) || "(attachment)";
  return { id: newId("t"), title, instructions: said, initiator: USER, to, status: "queued", createdAt: now(), updatedAt: now() };
}

export class Kernel {
  readonly state: State;
  readonly hooks: KernelHooks;

  constructor(state: State, hooks: KernelHooks) {
    this.state = state;
    this.hooks = hooks;
  }

  /** The user's task of a session that has not ended: there is at most one. */
  openTask(sessionId: string): Task | undefined {
    for (const task of this.state.tasks.values()) if (task.to.sessionId === sessionId && !isTerminal(task.status)) return task;
  }

  // ---- the user -----------------------------------------------------------------

  /**
   * What the user says in a session, as message `messageId`: more of its open task, or the first of a new one. It goes
   * into the inbox unless `message.pre_deliver` refuses it; `message.pre_submit` makes what the session is given. One
   * transaction: a refused message is discarded unseen, and a task it opened fails.
   */
  accept(to: Addr, prompt: ContentBlock[], messageId: string): { item: MailItem; prompt: ContentBlock[] } | Veto {
    return this.state.atomic(() => {
      const open = this.openTask(to.sessionId);
      const task = open ?? newTask(to, prompt);
      const item: MailItem = { id: messageId, to, from: { kind: "user" }, kind: open ? "message" : "task", taskId: task.id, prompt, ts: now() };
      this.state.commit([...(open ? [] : [ops.putTask(task)]), ops.enqueue(item)]);
      if (!open) this.state.afterCommit(() => { this.hooks.emit("task.created", task); this.hooks.emit("task.changed", task); });
      const delivered = this.hooks.decide("message.pre_deliver", { to, from: item.from, item });
      if (isVeto(delivered)) return this.reject(item, delivered);
      this.mark(messageId, "submitted", aboutOf(item));
      const given = this.submission(item);
      return isVeto(given) ? given : { item, prompt: given };
    });
  }

  /**
   * The user stops a session. Its open task ends (cancelled, the user the stopper), and what the user said there that
   * is not in the conversation leaves the inbox: discarded unseen if the backend was never given it, left to its
   * receipt if it was. One transaction, committed before the backend is told (docs/TURN-LIFECYCLE.md 3).
   */
  stopSession(to: Addr): Veto | void {
    return this.state.atomic(() => {
      const task = this.openTask(to.sessionId);
      const asked = task && this.hooks.decide("task.pre_stop", { task, stopper: USER });
      if (isVeto(asked)) return asked;
      this.takeBack([...this.state.mail.values()].filter((m) => m.to.sessionId === to.sessionId && !this.takenIn(m.id)));
      if (task) this.halt(task, USER, { status: "cancelled", reason: "cancelled",
        result: `The user stopped ${to.agentId}'s current and queued work. ${task.status === "running" ? `${to.agentId} had it, and was stopped.` : "It had not been handed over."}` });
    });
  }

  /** Stop one task for `stopper`, as `task.pre_stop` allows: it ends now, and its first message leaves the inbox. */
  stop(task: Task, stopper: Principal, end: Stop): Veto | void {
    const current = this.state.tasks.get(task.id) ?? task;
    if (isTerminal(current.status)) return;
    const asked = this.hooks.decide("task.pre_stop", { task: current, stopper });
    if (isVeto(asked)) return asked;
    this.halt(current, stopper, end);
  }

  /** The task ends as `end` says, in one transaction with its first message leaving the inbox. */
  private halt(task: Task, stopper: Principal, end: Stop): void {
    this.state.atomic(() => {
      this.takeBack([...this.state.mail.values()].filter((m) => m.kind === "task" && m.taskId === task.id));
      this.end(task, end.status, end.reason, stopper, end.result);
    });
  }

  /**
   * Settle what the last hub left unfinished; nothing is given again. Mail the backend had taken in stays as the ledger
   * has it (`taken`); mail it was offered is in doubt (`insertion_uncertain`), the rest is discarded unseen (`dropped`).
   * The inboxes empty. Every open task ends: failed, or interrupted by the user if they chose not to have the work
   * continued (`abandoned`). One transaction.
   */
  restart(abandoned: boolean): { dropped: MailItem[]; taken: MailItem[] } {
    const dropped: MailItem[] = [], taken: MailItem[] = [];
    this.state.atomic(() => {
      const reason: DiscardReason = abandoned ? "abandoned" : "interrupted";
      for (const item of this.state.mail.values()) {
        const entry = this.state.ledger.get(item.id);
        if (this.takenIn(item.id)) taken.push(item);
        else if (!entry || !DISCARDED.has(entry.state)) {
          this.mark(item.id, entry?.offered ? "insertion_uncertain" : "discarded_unseen", aboutOf(item), reason);
          dropped.push(item);
        }
      }
      this.ack([...this.state.mail.keys()]);
      const inside = new Set(taken.map((m) => m.taskId));
      for (const task of [...this.state.tasks.values()].filter((t) => !isTerminal(t.status))) {
        if (abandoned) this.end(task, "interrupted", "interrupted", USER, "xsb was quit while this was unfinished, and the user chose not to have it continued. It is interrupted.");
        else this.end(task, "failed", "error", SYSTEM, inside.has(task.id)
          ? "xsb stopped while this was in the conversation, so how far it got is unknown. It was not given again; verify its results before going on."
          : "Sending was interrupted by restart. This work was not resumed automatically.");
      }
    });
    return { dropped, taken };
  }

  // ---- what a session reports (SessionLedger) ------------------------------------

  /** What the session is given for mail (`message.pre_submit`); a veto refuses the mail (`reject`). */
  submission(item: MailItem): ContentBlock[] | Veto {
    const decided = this.hooks.decide("message.pre_submit", { to: item.to, from: item.from, item, prompt: item.prompt ?? [] });
    return isVeto(decided) ? this.reject(item, decided) : decided.prompt;
  }

  /** The user takes back input the hub still holds: the first message of a task stops the task, any other is discarded. */
  withdraw(item: MailItem): Veto | void {
    const task = item.kind === "task" ? this.state.tasks.get(item.taskId!) : undefined;
    if (task) return this.stop(task, USER, { status: "cancelled", reason: "cancelled", result: "The user cancelled this queued input." });
    this.state.atomic(() => this.takeBack([item]));
  }

  /** Whether input can no longer be given: it was discarded, or the task it opened ended. It leaves the inbox. */
  settled(item: MailItem): boolean {
    const task = item.kind === "task" ? this.state.tasks.get(item.taskId!) : undefined;
    const state = this.state.ledger.get(item.id)?.state;
    const discarded = !!state && DISCARDED.has(state);
    if (!discarded && !(task && isTerminal(task.status))) return false;
    this.state.atomic(() => {
      this.ack([item.id]);
      if (discarded && task && !isTerminal(task.status)) this.end(task, "failed", "error", SYSTEM, "Its input was discarded; it was not given again.");
    });
    return true;
  }

  /**
   * Inputs are about to be written to backend session `backendSessionId`, as one prompt (`key`). Recorded first
   * (`offered`), so that a restart cannot mistake an unanswered one for one never sent; the tasks they bring are
   * their executor's now (`task.started`).
   */
  given(inputs: { messageId: string; about: About }[], backendSessionId: string, key: string): void {
    this.state.atomic(() => {
      for (const { messageId, about } of inputs) {
        const prior = this.state.ledger.get(messageId);
        if (!prior || !TAKEN_IN.has(prior.state) && !DISCARDED.has(prior.state)) this.put({ ...(prior ?? about), messageId, state: "submitted", ts: now(), offered: { backendSessionId, key } });
        const task = about.taskId ? this.state.tasks.get(about.taskId) : undefined;
        if (task?.status !== "queued") continue;
        const running = { ...task, status: "running" as const, updatedAt: now() };
        this.state.commit([ops.putTask(running)]);
        this.state.afterCommit(() => { this.hooks.emit("task.changed", running); this.hooks.emit("task.started", running); });
      }
    });
  }

  /** The backend answered that it did not take them (-32800): a restart no longer has their insertion in doubt. */
  declined(messageIds: string[]): void {
    this.state.atomic(() => {
      for (const id of messageIds) {
        const prior = this.state.ledger.get(id);
        if (prior?.offered) this.put({ ...prior, offered: undefined, ts: now() });
      }
    });
  }

  /**
   * An input's insertion receipt: it got into the backend's conversation, did not (`not_inserted`), or whether it did
   * cannot be known (`unknown`). Input that did not get in leaves the inbox: it is never given again. Its task, if its
   * insertion is in doubt, fails as unconfirmed: the user is to check what became of it.
   */
  receipt(messageId: string, about: About, outcome: "inserted" | "not_inserted" | "unknown"): void {
    this.state.atomic(() => {
      this.mark(messageId, outcome === "inserted" ? "inserted" : outcome === "unknown" ? "insertion_uncertain" : "discarded_unseen", about);
      if (outcome !== "inserted") this.ack([messageId]);
      const task = outcome === "unknown" && about.taskId ? this.state.tasks.get(about.taskId) : undefined;
      if (task) this.stop(task, SYSTEM, { status: "failed", reason: "error", result: "Insertion could not be confirmed: the agent may or may not have received this input. It was not given again; verify the outcome." });
    });
  }

  /**
   * A turn of a session ended. In one transaction: what it inserted leaves the inbox, unprocessed unless the turn
   * ended normally; and its task ends with it (implicit completion), unless the next turn goes on with it. Ended by
   * the model (`end_turn`), the task ends with the record of the work on it (`record`) as its result, as
   * `task.pre_complete` judges it. Ended by the model's limits or refusal, it fails. Failed, it is an error, also if it
   * never reached the model. Stopped, it was stopped already.
   */
  turnEnded(report: TurnReport, record: () => string): void {
    const { stopReason, failure } = report;
    this.state.atomic(() => {
      for (const id of report.inserted) this.mark(id, failure || stopReason === "cancelled" ? "inserted_unprocessed" : "inserted");
      this.ack(report.inserted);
      const task = report.taskId ? this.state.tasks.get(report.taskId) : undefined;
      if (!task || isTerminal(task.status)) return;
      if (failure) return void this.stop(task, SYSTEM, { status: "failed", reason: "error", result: `The agent could not run the task: ${failure}` });
      if (stopReason === "cancelled" || report.continues || task.status !== "running") return;
      const said = record();
      if (stopReason !== "end_turn") return this.end(task, "failed", "failed", SYSTEM, `${said}\n(The turn ended: ${stopReason}.)`.trim());
      const decided = this.hooks.decide("task.pre_complete", { task, result: said, verdict: "complete" });
      if (isVeto(decided)) return;
      if (decided.verdict === "fail") this.end(task, "failed", "error", SYSTEM, `${said}\n${decided.why ?? ""}`.trim());
      else this.end(task, "completed", "completed", SYSTEM, decided.result);
    });
  }

  // ---- the ledger and the inbox ---------------------------------------------------

  /**
   * The ledger moves one way: a message that reached a state does not go back to an earlier one, and what got into the
   * conversation is not said afterwards never to have.
   */
  mark(messageId: string, state: LedgerState, about?: About, discardReason?: DiscardReason): void {
    const prior = this.state.ledger.get(messageId);
    if (prior && RANK[state] <= RANK[prior.state]) return;
    if (state === "discarded_unseen" && prior?.state === "inserted") return;
    if (!prior && !about) return;
    this.put({ ...(prior ?? about!), messageId, state, ts: now(), ...(state !== "insertion_uncertain" ? { offered: undefined } : {}), ...(discardReason ? { discardReason } : {}) });
  }

  private put(entry: LedgerEntry): void {
    this.state.commit([ops.mark(entry)]);
    this.state.afterCommit(() => this.hooks.emit("message.ledger", entry));
  }

  /** Mail that a turn is done with, or that will never be given: it leaves the inbox. */
  private ack(ids: string[]): void {
    const open = ids.filter((id) => this.state.mail.has(id));
    if (open.length) this.state.commit(open.map(ops.ack));
  }

  private takenIn(messageId: string): boolean {
    const state = this.state.ledger.get(messageId)?.state;
    return !!state && TAKEN_IN.has(state);
  }

  /** Mail leaves the inbox; what the backend was never given, or was given and declined, is discarded unseen. */
  private takeBack(mail: MailItem[]): void {
    for (const item of mail) if (!this.takenIn(item.id) && !this.state.ledger.get(item.id)?.offered) this.mark(item.id, "discarded_unseen", aboutOf(item));
    this.ack(mail.map((m) => m.id));
  }

  /** Mail that cannot be delivered is discarded unseen; a task it opened is an error. Returns the veto that refused it. */
  private reject(item: MailItem, veto: Veto): Veto {
    this.state.atomic(() => {
      this.mark(item.id, "discarded_unseen", aboutOf(item));
      this.ack([item.id]);
      const task = item.kind === "task" ? this.state.tasks.get(item.taskId!) : undefined;
      if (task) this.stop(task, SYSTEM, { status: "failed", reason: "error", result: `It could not be delivered: ${veto.veto}.` });
    });
    return veto;
  }

  /** A task reaches its end. The user sees it in the session and the task list. */
  private end(task: Task, status: TaskStatus, reason: EndReason, stopper: Principal, result: string): void {
    const ended: Task = { ...task, status, result, ended: { reason, stopper }, updatedAt: now() };
    this.state.commit([ops.putTask(ended)]);
    this.state.afterCommit(() => {
      this.hooks.emit("task.changed", ended);
      this.hooks.emit("task.ended", { task: ended, was: task.status });
    });
  }
}

/** Ledger states of mail a backend had taken into its conversation (`seen`: records from before receipts). */
export const TAKEN_IN = new Set<LedgerState>(["inserted", "seen", "inserted_unprocessed"]);
/** Ledger states of mail that ended without getting into the conversation, or without knowing whether it did. */
const DISCARDED = new Set<LedgerState>(["discarded_unseen", "insertion_uncertain"]);

const aboutOf = (item: MailItem): About =>
  ({ agentId: item.to.agentId, sessionId: item.to.sessionId, from: item.from, ...(item.taskId ? { taskId: item.taskId } : {}) });

const RANK: Record<LedgerState, number> = { inboxed: 0, queued: 0, submitted: 1, inserted: 2, inserted_unprocessed: 3, seen: 4, discarded_unseen: 4, insertion_uncertain: 1.5 };
