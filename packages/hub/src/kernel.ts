/**
 * The kernel: the user's tasks, the inboxes, the ledger. It knows principals, tasks, messages and events, and nothing
 * of ACP, sessions, backends or clients: it can run, and be tested, without any of them.
 *
 * What the user says in a session is a message to it; the first one of a piece of work is the user's task there.
 * It decides what happens; what is to be done because of it is for the hooks (hooks.ts) and the effector registered
 * on them (delivery.ts). Extensions decide on its decision points: whether a task may be stopped (`task.pre_stop`),
 * whether a turn's end completes it (`task.pre_complete`), how a message reaches its session (`message.pre_deliver`,
 * by default `deliveryPolicy`), what the session is given (`message.pre_submit`), and what becomes of a run no turn
 * owns (`acp.pre_unowned_run`).
 *
 * A task ends when its executor's turn does (`turnEnded`: the turn's last message is the result), or when it is
 * stopped. All ends go through `finish`, one transaction.
 */
import { isTerminal, textOf } from "@xsb/protocol";
import type { Addr, ExecutionSource, BackendRun, ContentBlock, EndReason, LedgerEntry, LedgerState, Origin, Principal, SessionUpdate, StopReason, Task, TaskStatus } from "@xsb/protocol";
import type { Op } from "@xsb/store";
import type { Hooks, Veto } from "./hooks.ts";
import { isVeto } from "./hooks.ts";
import { ledgerHook } from "./ledger.ts";
import type { MailItem, State } from "./state.ts";
import { ops } from "./state.ts";
import { Paths } from "./paths.ts";
import { newId, now } from "./util.ts";

/** How a message reaches its session. `turn`: as a turn of its own, now or after the running one. `interject`: into the running turn. `drop`: it cannot be delivered. */
export type Route = "turn" | "interject" | "drop";

/** What the kernel is to know of a session to route to it. The effector that runs sessions answers (delivery.ts). */
export type Recipient = {
  /** Its agent exists. */
  exists: boolean;
  /** It works on something, or has something waiting to run. */
  busy: boolean;
  turn?: { id: string; taskIds: string[] };
};

export type Delivery = { to: Addr; from: Origin; item: MailItem; route?: Route };
/** What a session is to be given for a message: may be rewritten, or vetoed (then it is not delivered). */
export type Submission = { to: Addr; from: Origin; item: MailItem; prompt: ContentBlock[] };
/** A task its executor's turn ended with: `verdict` says whether that ends it, and how. */
export type Completion = { task: Task; result: string; verdict: "complete" | "fail"; why?: string };

export type KernelDecide = {
  "task.pre_stop": { task: Task; stopper: Principal };
  "task.pre_complete": Completion;
  "message.pre_deliver": Delivery;
  "message.pre_submit": Submission;
  /** Policy for backend execution with no turn owner; observing it never creates a turn or task. */
  "acp.pre_unowned_run": { agentId: string; sessionId: string; run: BackendRun; action: "show" | "stop" };
};

export type Receipt = { messageId: string; about: Omit<LedgerEntry, "messageId" | "state" | "ts">; inserted: boolean; outcome?: "inserted" | "not_inserted" | "unknown" };

export type KernelObserve = Record<import("./lifecycle.ts").LifecyclePoint, import("./lifecycle.ts").LifecycleEvent> & {
  "task.created": Task;
  /** It reached its executor: the model was given it. */
  "task.started": Task;
  /** Any change of a task, for whoever shows them. */
  "task.changed": Task;
  "task.ended": { ended: { task: Task; was: TaskStatus }[] };
  "message.routed": { item: MailItem; route: Route };
  /** Taken back out before they reached anyone. */
  "message.withdrawn": MailItem[];
  /** An input reached the model's conversation (`inserted`), or will not (-32800, or stopped before). */
  "message.insertion_receipt": Receipt;
  "message.discarded": LedgerEntry;
  /** Every change of the ledger. */
  "message.ledger": LedgerEntry;
  "acp.session_update": { agentId: string; sessionId: string; source: ExecutionSource; update: SessionUpdate };
  /** Also emitted when an insertion receipt claims an already-running, unowned execution. */
  "acp.run_started": { agentId: string; sessionId: string; run: BackendRun };
  "acp.run_ended": { agentId: string; sessionId: string; run: BackendRun; stopReason: StopReason; origin?: unknown };
  "acp.turn_changed": { agentId: string; sessionId: string };
  "acp.turn_ended": { agentId: string; sessionId: string; turnId?: string; stopReason: StopReason; failed: boolean };
  /** The backend session was replaced: what it held is gone. */
  "acp.session_renewed": { agentId: string; sessionId: string };
};

export type KernelHooks = Hooks<KernelDecide, KernelObserve>;

export const USER: Principal = { kind: "user" };
export const SYSTEM: Principal = { kind: "system" };

/** How a task ends, as `finish` records it. */
type End = { task: Task; status: TaskStatus; result: string; reason: EndReason; stopper: Principal };
/** How a stop ends what it stops. */
type Stop = { status: "cancelled" | "failed"; reason: EndReason; result: string };

/** A task the user initiates with what they said. */
function userTask(to: Addr, prompt: ContentBlock[]): Task {
  const said = textOf(prompt).trim();
  const title = said.split("\n")[0].slice(0, 80) || "(attachment)";
  return { id: newId("t"), title, instructions: said, initiator: USER, to, status: "queued", createdAt: now(), updatedAt: now() };
}

export class Kernel {
  readonly state: State;
  readonly hooks: KernelHooks;
  private recipient: (to: Addr) => Recipient;

  constructor(state: State, hooks: KernelHooks, recipient: (to: Addr) => Recipient) {
    this.state = state;
    this.hooks = hooks;
    this.recipient = recipient;
    hooks.decider("message.pre_deliver", (p) => ({ ...p, route: p.route ?? this.deliveryPolicy(p) }));
    hooks.decider("acp.pre_unowned_run", (p) => ({ ...p, action: p.action ?? "show" }));
    ledgerHook(this);
  }

  /**
   * The one delivery pipeline: the user's word goes into the running work of a busy session; otherwise it is a turn
   * of its own, now if the session is idle, after its running turn if not.
   */
  private deliveryPolicy({ to }: Delivery): Route {
    const r = this.recipient(to);
    return !r.exists ? "drop" : r.busy ? "interject" : "turn";
  }

  // ---- queries ------------------------------------------------------------------

  /** The tasks a session was handed and has not finished: the context it works in. */
  openTasks(sessionId: string): Task[] {
    return [...this.state.tasks.values()].filter((t) => t.to.sessionId === sessionId && t.status === "running");
  }

  /** Whether the work a session's turn runs for was stopped: committed, before the backend has confirmed it. */
  workStopped(to: Addr): boolean {
    const turn = this.recipient(to).turn;
    const tasks = turn ? turn.taskIds.map((id) => this.state.tasks.get(id)).filter((t): t is Task => !!t) : this.openTasks(to.sessionId);
    return tasks.length > 0 && tasks.every((t) => t.status === "cancelled" || t.status === "interrupted");
  }

  /** The user's task of a session that has not ended: what the user says there belongs to it. */
  userTask(sessionId: string): Task | undefined {
    return [...this.state.tasks.values()].find((t) => t.to.sessionId === sessionId && !isTerminal(t.status));
  }

  // ---- tasks --------------------------------------------------------------------

  /**
   * What the user asks of an agent in one of its sessions: a task the user initiates, given as the user's own message
   * (`messageId`).
   */
  dispatchUser(to: Addr, prompt: ContentBlock[], messageId: string): Task {
    const task = userTask(to, prompt);
    const mail: MailItem = { id: messageId, to, from: { kind: "user" }, kind: "task", taskId: task.id, prompt, ts: now() };
    this.write([ops.putTask(task)], { changed: [task], created: [task], mail: [mail] });
    return task;
  }

  /**
   * What the user said that is a turn of its own without having been a task: it went into work that ended before
   * the model took it, or a stop kept it from the model. It is the user's task now, given already.
   */
  adoptUser(to: Addr, prompt: ContentBlock[]): Task {
    const task = userTask(to, prompt);
    this.write([ops.putTask(task)], { changed: [task], created: [task] });
    this.started(task.id);
    return task;
  }

  /** The task reached its executor. */
  started(taskId: string): void {
    const task = this.state.tasks.get(taskId);
    if (task?.status !== "queued") return;
    const running = { ...task, status: "running" as const, updatedAt: now() };
    this.write([ops.putTask(running)], { changed: [running] });
    this.state.afterCommit(() => this.hooks.emit("task.started", running));
  }

  /**
   * A turn of a session ended: what it means for the tasks the session has open (implicit completion). Ended
   * normally, each ends with the record of the work on it (`record`) as its result, as `task.pre_complete` judges it.
   * Ended by the model's limits or refusal, they fail with it. Failed, they are errors. Stopped, they were stopped
   * already, by whoever stopped the turn.
   */
  turnEnded(sessionId: string, stopReason: StopReason, record: (task: Task) => string, failure?: string, consumed: string[] = []): void {
    this.state.atomic(() => {
      this.ack(consumed);
      for (const task of this.openTasks(sessionId)) {
        if (failure) {
          this.fail(task, failure);
          continue;
        }
        if (stopReason === "cancelled") continue;
        const said = record(task);
        if (stopReason !== "end_turn") {
          this.finish([{ task, status: "failed", result: `${said}\n(The turn ended: ${stopReason}.)`.trim(), reason: "failed", stopper: SYSTEM }]);
          continue;
        }
        const decided = this.hooks.decide("task.pre_complete", { task, result: said, verdict: "complete" });
        if (isVeto(decided)) continue;
        if (decided.verdict === "fail") this.finish([{ task, status: "failed", result: `${said}\n${decided.why ?? ""}`.trim(), reason: "error", stopper: SYSTEM }]);
        else this.finish([{ task, status: "completed", result: decided.result, reason: "completed", stopper: SYSTEM }]);
      }
    });
  }

  /** Stop one task for `stopper`: it ends now, and what has not reached its executor is taken back. */
  stop(task: Task, stopper: Principal, end: Stop): Veto | void {
    const current = this.state.tasks.get(task.id) ?? task;
    if (isTerminal(current.status)) return;
    const asked = this.hooks.decide("task.pre_stop", { task: current, stopper });
    if (isVeto(asked)) return asked;
    this.stopMany([current], stopper, end);
  }

  /** User stop is a snapshot of all these sessions' accepted work, committed before the backend is cancelled. */
  stopSessions(scopes: { to: Addr; pending: string[]; sent: string[]; inserted: string[] }[], extra: Op[] = []): Veto | void {
    return this.state.atomic(() => {
      const scope = new Set(scopes.map(s => s.to.sessionId));
      const roots = [...this.state.tasks.values()].filter((t) => scope.has(t.to.sessionId) && !isTerminal(t.status));
      for (const task of roots) {
        const asked = this.hooks.decide("task.pre_stop", { task, stopper: USER });
        if (isVeto(asked)) return asked;
      }
      const ids = new Set(scopes.flatMap(s => s.pending));
      const sent = new Set(scopes.flatMap(s => s.sent)), inserted = new Set(scopes.flatMap(s => s.inserted));
      const mail = [...this.state.mail.values()].filter((m) => scope.has(m.to.sessionId) && !inserted.has(m.id) && (this.withdrawable(m) || this.state.ledger.get(m.id)?.state === "submitted" || ids.has(m.id)));
      const end: Stop = { status: "cancelled", reason: "cancelled", result: `The user stopped ${scopes.map(s => s.to.agentId).join(", ")}'s current and queued work.` };
      this.stopMany(roots, USER, end, [...extra, ...mail.map((m) => ops.ack(m.id))], mail.filter((m) => !sent.has(m.id)));
    });
  }

  /** The tasks end as `end` says, in one transaction with taking back their mail: what is not in a conversation yet never will be. */
  private stopMany(roots: Task[], stopper: Principal, end: Stop, first: Op[] = [], taken: MailItem[] = []): void {
    const ids = new Set(roots.map((t) => t.id));
    const mail = [...this.state.mail.values()].filter((m) => m.kind === "task" && ids.has(m.taskId!));
    const withdrawn = [...taken, ...mail.filter((m) => this.withdrawable(m) && !taken.some((t) => t.id === m.id))];
    const result = (task: Task): string => end.status === "failed" ? end.result : `${end.result} ${task.status === "running" ? `${task.to.agentId} had it, and was stopped.` : "It had not been handed over."}`;
    this.finish(roots.map((task) => ({ task, status: end.status, reason: end.reason, stopper, result: result(task) })), [...first, ...mail.map((m) => ops.ack(m.id))], withdrawn);
  }

  /** Tasks reached their end: in one transaction, record each end. The user sees it in the session and the task list. */
  private finish(ends: End[], first: Op[] = [], withdrawn: MailItem[] = []): void {
    const list: Op[] = [...first];
    const changed: Task[] = [];
    for (const { task, status, result, reason, stopper } of ends) {
      const finished: Task = { ...task, status, result, ended: { reason, stopper }, updatedAt: now() };
      list.push(ops.putTask(finished));
      changed.push(finished);
    }
    const was = new Map(ends.map((e) => [e.task.id, this.state.tasks.get(e.task.id)?.status ?? e.task.status]));
    this.write(list, { changed, withdrawn, ended: changed.map((task) => ({ task, was: was.get(task.id)! })) });
  }

  /** Whether mail has not reached its session's model yet, and can still be taken back. */
  private withdrawable(item: MailItem): boolean {
    const state = this.state.ledger.get(item.id)?.state;
    return state === "queued" || state === "inboxed";
  }

  // ---- mail ---------------------------------------------------------------------

  /** Post a message to an inbox. Returns it and how it goes. */
  post(item: Omit<MailItem, "id" | "ts"> & { id?: string }): { item: MailItem; route: Route } {
    const full: MailItem = { ...item, id: item.id ?? newId("m"), ts: now() };
    return { item: full, route: this.write([], { mail: [full] })[0] };
  }

  /** Mail that a turn has read, or a tool call returned: it leaves the inbox. */
  ack(ids: string[]): void {
    const open = ids.filter((id) => this.state.mail.has(id));
    if (open.length) this.state.commit(open.map(ops.ack));
  }

  /**
   * The ledger moves one way: a message that reached a state does not go back to an earlier one, and one that was
   * seen or discarded stays so.
   */
  mark(messageId: string, state: LedgerState, about?: Receipt["about"], discardReason?: import("@xsb/protocol").DiscardReason): void {
    const base = this.ledgerEntry(messageId, state, about);
    const entry = base && { ...base, ...(discardReason ? { discardReason } : {}) };
    if (!entry) return;
    this.state.commit([ops.mark(entry)]);
    this.state.afterCommit(() => this.ledgerChanged(entry));
  }

  /** Durable intent before a backend write; restart cannot mistake an unanswered submission for unsent mail. */
  offered(inputs: { messageId: string; about: Receipt["about"] }[], backendSessionId: string, key: string): void {
    const entries: LedgerEntry[] = inputs.flatMap(({ messageId, about }) => {
      const prior = this.state.ledger.get(messageId);
      if (prior && (TAKEN_IN.has(prior.state) || DISCARDED.has(prior.state))) return [];
      return [{ ...(prior ?? about), messageId, state: "submitted", ts: now(), offered: { backendSessionId, key } }];
    });
    if (!entries.length) return;
    this.state.commit(entries.map(ops.mark));
    this.state.afterCommit(() => { for (const entry of entries) this.ledgerChanged(entry); });
  }

  /** The backend answered that it did not take them: a restart no longer has their insertion in doubt. */
  declined(messageIds: string[]): void {
    const entries = messageIds.flatMap((id) => {
      const prior = this.state.ledger.get(id);
      return prior?.offered ? [{ ...prior, offered: undefined }] : [];
    });
    if (entries.length) this.state.commit(entries.map(ops.mark));
  }

  private ledgerEntry(messageId: string, state: LedgerState, about?: Receipt["about"]): LedgerEntry | undefined {
    const prior = this.state.ledger.get(messageId);
    if (prior && RANK[state] <= RANK[prior.state]) return;
    // What got into the conversation is not said afterwards never to have: only a renewed session drops it unprocessed.
    if (state === "discarded_unseen" && prior?.state === "inserted") return;
    if (!prior && !about) return;
    return { ...(prior ?? about!), messageId, state, ts: now(), ...(state !== "insertion_uncertain" ? { offered: undefined } : {}) };
  }

  private ledgerChanged(entry: LedgerEntry): void {
    this.hooks.emit("message.ledger", entry);
    if (DISCARDED.has(entry.state)) this.hooks.emit("message.discarded", entry);
  }

  /**
   * Commit `list` with the mail it posts, then route the mail and tell the observers. Mail goes out only once all of
   * it is committed. Returns the route of each item of `out.mail`.
   */
  private write(
    list: Op[],
    out: { changed?: Task[]; created?: Task[]; mail?: MailItem[]; withdrawn?: MailItem[]; ended?: { task: Task; was: TaskStatus }[] },
  ): Route[] {
    const mail = out.mail ?? [];
    const routes: Route[] = [];
    const receipts = new Map<string, LedgerEntry>();
    for (const item of out.withdrawn ?? []) {
      const entry = this.ledgerEntry(item.id, "discarded_unseen");
      if (entry) receipts.set(item.id, entry);
    }
    this.state.commit([...list, ...mail.map(ops.enqueue), ...[...receipts.values()].map(ops.mark)]);
    this.state.afterCommit(() => {
      for (const entry of receipts.values()) this.ledgerChanged(entry);
      for (const task of out.created ?? []) this.hooks.emit("task.created", task);
      for (const task of out.changed ?? []) this.hooks.emit("task.changed", task);
      if (out.withdrawn?.length) {
        this.hooks.emit("message.withdrawn", out.withdrawn);
      }
      if (out.ended?.length) this.hooks.emit("task.ended", { ended: out.ended });
      routes.push(...mail.map((item) => this.route(item)));
    });
    return routes;
  }

  /** Terminal input/task state is authoritative at routing, deferred delivery and dequeue, not just on restart. */
  settleTerminalInput(item: MailItem): boolean {
    const task = item.kind === "task" ? this.state.tasks.get(item.taskId!) : undefined;
    const state = this.state.ledger.get(item.id)?.state;
    const discarded = !!state && DISCARDED.has(state);
    if (discarded || (task && isTerminal(task.status))) {
      // A durable terminal receipt/task cannot become executable again after restart or a deferred route.
      const remove = [ops.ack(item.id)];
      if (discarded && task && !isTerminal(task.status)) {
        this.finish([{ task, status: "failed", result: state === "insertion_uncertain" ? "Insertion could not be confirmed after interruption. Verify the outcome; this input was not replayed." : "The input was discarded; it was not replayed.", reason: "error", stopper: SYSTEM }], remove);
      } else this.state.commit(remove);
      return true;
    }
    return false;
  }

  /** The pipeline: decide how mail reaches its session (`message.pre_deliver`), and say so; the effectors act on it. */
  route(item: MailItem): Route {
    if (this.settleTerminalInput(item)) return "drop";
    const decided = this.hooks.decide("message.pre_deliver", { to: item.to, from: item.from, item });
    const route: Route = isVeto(decided) ? "drop" : (decided.route ?? "turn");
    if (route === "drop") {
      this.reject(item, isVeto(decided) ? decided.veto : `agent "${item.to.agentId}" no longer exists`);
      return route;
    }
    this.mark(item.id, route === "turn" && this.recipient(item.to).busy ? "queued" : "submitted", aboutOf(item));
    this.hooks.emit("message.routed", { item, route });
    return route;
  }

  /** Mail that cannot be delivered leaves the inbox unseen; a task that cannot be is an error. */
  reject(item: MailItem, why: string): void {
    this.state.atomic(() => {
      this.mark(item.id, "discarded_unseen", aboutOf(item));
      this.ack([item.id]);
      const task = item.kind === "task" ? this.state.tasks.get(item.taskId!) : undefined;
      if (task) this.stop(task, SYSTEM, { status: "failed", reason: "error", result: `It could not be delivered: ${why}.` });
    });
  }

  /** The executor's turn that had a task could not run: the task is an error. */
  private fail(task: Task, why: string): void {
    this.stop(task, SYSTEM, { status: "failed", reason: "error", result: `The agent could not run the task: ${why}` });
  }

  // ---- start -------------------------------------------------------------------

  /**
   * Give up what the last stop left unfinished, instead of picking it up: the user quit in the middle of it and does
   * not want it to go on by itself. One transaction: all mail leaves the inboxes, every open task ends as
   * `interrupted` (stopped by the user).
   */
  abandon(): { mail: number; tasks: number } {
    const { state } = this;
    const mail = [...state.mail.values()];
    const open = [...state.tasks.values()].filter((task) => !isTerminal(task.status));
    const result = "xsb was quit while this was unfinished, and the user chose not to have it continued. It is interrupted.";
    const ended = open.map((task) => ({ ...task, status: "interrupted" as const, result, ended: { reason: "interrupted" as const, stopper: USER }, updatedAt: now() }));
    for (const item of mail) this.mark(item.id, "discarded_unseen");
    this.write([...mail.map((item) => ops.ack(item.id)), ...ended.map(ops.putTask)], {
      changed: ended,
      ended: ended.map((task) => ({ task, was: open.find((t) => t.id === task.id)!.status })),
    });
    return { mail: mail.length, tasks: open.length };
  }

  /**
   * Pick up what the last stop left unfinished: nothing is given again.
   *
   * Mail the backend had taken in (inserted, seen, or inserted and left unprocessed) is in the backend session the
   * conversation resumes: sending it again would have the model read, and maybe act on, it twice. It is settled where
   * it stands, and a task it carried ends as one whose outcome is unknown, as a replay is never made. Returns it, by
   * session, for the conversations to say that their work was cut short.
   */
  resume(): Map<string, MailItem[]> {
    const taken = new Map<string, MailItem[]>();
    const uncertain = "xsb stopped while this was in the conversation, so how far it got is unknown. It was not given again; verify its results before going on.";
    for (const item of [...this.state.mail.values()]) {
      const entry = this.state.ledger.get(item.id);
      if (!entry || !TAKEN_IN.has(entry.state) && !DISCARDED.has(entry.state)) {
        // Never replay pre-restart instructions.
        this.state.atomic(() => {
          this.mark(item.id, entry?.offered ? "insertion_uncertain" : "discarded_unseen", undefined, "interrupted");
          const task = item.taskId ? this.state.tasks.get(item.taskId) : undefined;
          const origin = { ...item.from, messageId: item.id, ...(item.taskId ? { taskId: item.taskId } : {}) };
          const content = item.prompt ?? [{ type: "text", text: task?.instructions ?? "" }];
          this.state.commit([{ file: Paths.transcript(item.to.agentId, item.to.sessionId), rec: { ts: now(), update: {
            sessionUpdate: "session_info_update", _meta: { "dev.xsb/discarded": { messageId: item.id, origin, content, reason: "interrupted" } },
          } } }]);
          this.ack([item.id]);
          if (task && item.kind === "task" && !isTerminal(task.status)) this.fail(task, "Sending was interrupted by restart. This input was not sent again.");
        });
        continue;
      }
      if (this.settleTerminalInput(item)) continue;
      (taken.get(item.to.sessionId) ?? taken.set(item.to.sessionId, []).get(item.to.sessionId)!).push(item);
      const task = item.taskId ? this.state.tasks.get(item.taskId) : undefined;
      this.state.atomic(() => {
        this.ack([item.id]);
        if (task && item.kind === "task") this.fail(task, uncertain);
      });
    }
    const unfinished = [...this.state.tasks.values()].filter(task => !isTerminal(task.status));
    if (unfinished.length) this.finish(unfinished.map(task => ({ task, status: "failed" as const,
      result: "Sending was interrupted by restart. This work was not resumed automatically.", reason: "error" as const, stopper: SYSTEM })));
    return taken;
  }
}

/** Ledger states of mail a backend had taken into its conversation (`seen`: records from before receipts). */
export const TAKEN_IN = new Set<LedgerState>(["inserted", "seen", "inserted_unprocessed"]);
/** Ledger states of mail that ended without getting into the conversation, or without knowing whether it did. */
const DISCARDED = new Set<LedgerState>(["discarded_unseen", "insertion_uncertain"]);

/** What the ledger says a message is about. */
export const aboutOf = (item: MailItem): Receipt["about"] =>
  ({ agentId: item.to.agentId, sessionId: item.to.sessionId, from: item.from, ...(item.taskId ? { taskId: item.taskId } : {}) });

const RANK: Record<LedgerState, number> = { inboxed: 0, queued: 0, submitted: 1, inserted: 2, inserted_unprocessed: 3, seen: 4, discarded_unseen: 4, insertion_uncertain: 1.5 };
