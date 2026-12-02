/**
 * Delivery: the effector between the kernel and the sessions. The kernel decides how a message reaches its session
 * (`message.routed`); this does it, in ACP v2 terms, and reports back what the sessions did:
 *
 *   turn       a turn of its own (LiveSession.enqueue)
 *   interject  into the running work (LiveSession.steer): the backend takes it at once, or holds it
 *
 * It also turns what the user says into the user's tasks (`fromUser`), stops the work of the user's stop, answers
 * the kernel's questions about sessions (`recipient`), takes back what the kernel withdrew, stops the turns that
 * only served work that was stopped, and tells the kernel how turns ended.
 */
import { errorMessage, RpcError } from "@xsb/protocol";
import type { Addr, ContentBlock, DiscardReason, OriginMeta, Task } from "@xsb/protocol";
import type { Client } from "./acp-server.ts";
import type { Hub } from "./hub.ts";
import { isVeto } from "./hooks.ts";
import type { Veto } from "./hooks.ts";
import { TAKEN_IN, USER, aboutOf } from "./kernel.ts";
import type { Recipient, Route } from "./kernel.ts";
import type { LiveSession, Turn, TurnEnd } from "./session.ts";
import type { MailItem } from "./state.ts";
import { taskRecord } from "./transcript.ts";
import { deferred, newId } from "./util.ts";
import type { Deferred } from "./util.ts";

/** A mail item as a session is given it. */
export type Delivered = { origin: OriginMeta; prompt: ContentBlock[]; item: MailItem; from?: Client };

export class Delivery {
  private hub: Hub;
  /** Message id -> the user's `session/prompt` that waits for its insertion, and the client that sent it. */
  private inserted = new Map<string, { done: Deferred<void>; client?: Client }>();

  constructor(hub: Hub) {
    this.hub = hub;
    const { hooks } = hub.kernel;
    hooks.on("message.routed", ({ item, route }) => this.deliver(item, route));
    // The user's message that ended without the session recording it (dropped, refused, abandoned at quit, or settled on a
    // restart) is recorded as discarded: what the user sees of it is what became of it.
    hooks.on("message.discarded", (entry) => {
      this.hub.live.get(entry.sessionId)?.unaccepted(entry.messageId, entry.discardReason ?? (entry.state === "insertion_uncertain" ? "uncertain" : this.hub.stopping ? "abandoned" : "refused"));
    });
    hooks.on("message.withdrawn", (items) => {
      for (const item of items) this.hub.live.get(item.to.sessionId)?.withdraw((m) => m.id === item.id);
    });
  }

  /** What the kernel is to know of a session. */
  recipient(to: Addr): Recipient {
    // Asking makes nothing: a session that is not registered is not there to deliver to.
    const session = this.hub.state.agents.has(to.agentId) ? this.hub.live.get(to.sessionId) : undefined;
    return {
      exists: !!session,
      busy: !!session?.busy,
      ...(session?.current && !session.current.cancelledBy ? {
        turn: { id: session.current.id, taskIds: session.taskIds() },
      } : {}),
    };
  }

  // ---- routes ---------------------------------------------------------------------

  private deliver(item: MailItem, route: Route): void {
    const user = this.inserted.get(item.id);
    const waiting = user?.done;
    if (route === "drop") return waiting?.reject(new Error(`agent "${item.to.agentId}" no longer exists`));
    if (!this.hub.state.mail.has(item.id) || !this.recipient(item.to).exists) return waiting?.reject(RpcError.cancelled());
    if (this.hub.kernel.settleTerminalInput(item)) return waiting?.reject(RpcError.cancelled());
    const session = this.hub.live.get(item.to.sessionId);
    if (!session) return waiting?.reject(new Error(`session ${item.to.sessionId} is not registered`));
    const rendered = this.render(item, session);
    const delivered = rendered && user?.client ? { ...rendered, from: user.client } : rendered;
    if (!delivered) return waiting?.reject(new Error("the message was refused"));
    const steered = route === "interject" && session.steer(delivered);
    const input = steered || session.enqueue(delivered);
    if (waiting) input.inserted.promise.then(waiting.resolve, waiting.reject);
  }

  /** The prompt a mail item becomes (`message.pre_submit` may rewrite it, or veto it: then it is not delivered). */
  render(item: MailItem, _session: LiveSession): Delivered | undefined {
    const { kernel } = this.hub;
    const decided = kernel.hooks.decide("message.pre_submit", { to: item.to, from: item.from, item, prompt: item.prompt ?? [] });
    if (isVeto(decided)) {
      kernel.reject(item, decided.veto);
      return undefined;
    }
    return { origin: { ...item.from, messageId: item.id, taskId: item.taskId, role: item.kind }, prompt: decided.prompt, item };
  }

  // ---- the user -----------------------------------------------------------------

  /**
   * What the user says in a session (docs/DESIGN.md 3.1, 1-2). Said while a task of the user's is open there, it is
   * more of it. Said while the session works on tasks, it goes into that work: no task of its own. Otherwise it is a new task the user initiates (into the
   * work under way, if there is any). Either way it is a message in the session's inbox like any other, from the user, which never waits
   * behind work (kernel.ts, `deliveryPolicy`). Resolves when it is inserted into the conversation.
   */
  async fromUser(session: LiveSession, prompt: ContentBlock[], origin: OriginMeta, client: Client): Promise<{ messageId: string }> {
    const { kernel } = this.hub;
    const messageId = origin.messageId ?? newId("m");
    if (this.known(messageId)) return this.again(session, messageId);
    // Sent again by the user: it is a message of its own, and the one it repeats is no longer owed (never both).
    if (origin.resendOf) session.resend(origin.resendOf, messageId);
    const to = { agentId: session.agentId, sessionId: session.id };
    const waiting = deferred<void>();
    this.inserted.set(messageId, { done: waiting, client });
    try {
      this.hub.state.atomic(() => {
        this.hub.archive.newInput(session);
        session.accept(messageId, { ...origin, messageId }, prompt, client);
        const open = kernel.userTask(session.id);
        if (open) kernel.post({ id: messageId, to, from: { kind: "user" }, kind: "message", taskId: open.id, prompt });
        else kernel.dispatchUser(to, prompt, messageId);
      });
      await waiting.promise;
      return { messageId };
    } catch (e) {
      if (this.hub.state.store.healthy) this.hub.state.atomic(() => {
        session.accept(messageId, { ...origin, messageId }, prompt, client);
        if (!this.hub.state.ledger.has(messageId)) kernel.mark(messageId, "discarded_unseen", { agentId: session.agentId, sessionId: session.id, from: { kind: "user" } });
        session.unaccepted(messageId, reasonOf(e), errorMessage(e));
      });
      throw e;
    } finally {
      this.inserted.delete(messageId);
    }
  }

  /** Whether xsb has accepted a message of this id: a client sending it again (it lost the answer) gets no second copy. */
  known(messageId: string): boolean {
    return this.inserted.has(messageId) || this.hub.state.mail.has(messageId) || this.hub.state.ledger.has(messageId);
  }

  /** The answer to a message sent again: what became of the one accepted, once it is known. */
  private async again(session: LiveSession, messageId: string): Promise<{ messageId: string }> {
    const state = this.hub.state.ledger.get(messageId)?.state;
    if (state && TAKEN_IN.has(state)) return { messageId };
    if (state === "insertion_uncertain") throw new RpcError(-32602, "Insertion could not be confirmed. Verify the outcome before sending new instructions.", { errorKind: "execution_uncertain" });
    if (state === "discarded_unseen") throw new RpcError(-32602, "This message did not get into the model's conversation; it is recorded so.", { errorKind: "discarded" });
    const pending = this.inserted.get(messageId)?.done.promise ?? session.insertionOf(messageId);
    if (pending) { await pending; return { messageId }; }
    // In the inbox, or routed after a restart and not yet in a session: wait for its routing to settle it.
    const waiting = deferred<void>();
    this.inserted.set(messageId, { done: waiting });
    try { await waiting.promise; return { messageId }; } finally { this.inserted.delete(messageId); }
  }

  /** What the states of messages are, by id (`Ledger.status`): "unknown" for one xsb never accepted. */
  status(messageIds: string[]): Record<string, string> {
    const { ledger, mail } = this.hub.state;
    return Object.fromEntries(messageIds.map((id) => [id, ledger.get(id)?.state ?? (mail.has(id) || this.inserted.has(id) ? "inboxed" : "unknown")]));
  }

  /**
   * The user stopped the session (Esc): its work stops, and so do the tasks it works on, the user being the stopper;
   * what they took along goes too. What the user says next is a task of its own: the user taking over.
   */
  userStop(session: LiveSession): void {
    this.userStopMany([session]);
  }

  /** The user stops a task. A running one is its session's current work: that session's work stops, as with Esc. */
  cancelTask(task: Task): Veto | void {
    const session = this.hub.live.get(task.to.sessionId);
    if (session && task.status === "running") return void this.userStop(session);
    return this.hub.kernel.stop(task, USER, { status: "cancelled", reason: "cancelled", result: "Cancelled by the user." });
  }

  userStopMany(sessions: LiveSession[], extra: import("@xsb/store").Op[] = []): boolean {
    const scopes = sessions.flatMap(session => {
      const inputs = session.beginUserStop();
      return inputs ? [{ session, ...inputs, to: { agentId: session.agentId, sessionId: session.id } }] : [];
    });
    if (!scopes.length) return false;
    const release = () => {
      for (const { session, cancelling } of scopes) session.abortUserStop(cancelling);
    };
    let stopped;
    try {
      stopped = scopes.length === sessions.length ? this.hub.kernel.stopSessions(scopes, extra)
        : { veto: "Another stop is being committed in the selected scope." };
    } catch (error) {
      release();
      throw error;
    }
    if (isVeto(stopped)) {
      release();
      this.hub.log(`user stop refused: ${stopped.veto}`);
      return false;
    }
    this.hub.state.afterCommit(() => {
      for (const { session } of scopes) {
        session.rec = this.hub.state.sessions.get(session.id) ?? session.rec;
        session.cancelUserWork();
      }
    }, release);
    return true;
  }

  // ---- turns ----------------------------------------------------------------------

  /**
   * A turn begins with what the user said without it being a task (`LiveSession.resume`, `pump`): unless a task of
   * the user's is open there, it is a new one, given already. Returns its id.
   */
  userTurn(session: LiveSession, input: { prompt: ContentBlock[] }): string | undefined {
    if (this.hub.kernel.userTask(session.id)) return undefined;
    return this.hub.kernel.adoptUser({ agentId: session.agentId, sessionId: session.id }, input.prompt).id;
  }

  /** Mail was given to the backend: the tasks it brings are its executor's now. */
  given(items: MailItem[]): void {
    for (const item of items) if (item.kind === "task") this.hub.kernel.started(item.taskId!);
  }

  /**
   * A turn ended. Its mail leaves the inbox. The kernel is told how it ended, which ends the tasks that ended with it
   * (implicit completion: the result is the record of the work on the task, transcript.ts), or fails them. The sender
   * of a message that could not be read is told.
   */
  turnEnded(session: LiveSession, turn: Turn, end: TurnEnd): void {
    this.hub.state.atomic(() => {
      const { kernel } = this.hub;
      for (const item of turn.items) {
        const input = turn.inputs.find(i => i.messageId === item.id);
        if (!input) continue;
        const state = input.in || input.receipted ? (!end.failure && end.stopReason !== "cancelled" ? "inserted" : "inserted_unprocessed") : "discarded_unseen";
        kernel.mark(item.id, state, aboutOf(item));
      }
      if (end.failure) {
        // The tasks the turn brought fail even when they had not reached the model: nothing else will run them.
        for (const item of turn.items) {
          const task = item.kind === "task" ? this.hub.state.tasks.get(item.taskId!) : undefined;
          if (task?.status === "queued") kernel.started(task.id);
        }
      }
      const record = (task: { id: string }): string => taskRecord(this.hub.state.store, session.agentId, session.id, task.id);
      kernel.turnEnded(session.id, end.stopReason, record, end.failure ? errorMessage(end.failure) : undefined, turn.items.map(m => m.id));
    });
  }
}

/** Why the user's message did not get to the session: its rejection, worded as a `DiscardReason`. */
function reasonOf(e: unknown): DiscardReason {
  const message = errorMessage(e);
  if (e instanceof RpcError && (e.data as any)?.errorKind === "execution_uncertain") return "uncertain";
  if (e instanceof RpcError && e.code === RpcError.CANCELLED) return "stopped";
  if (/Target turn has ended or changed|no longer exists|not registered|no longer active|expired/.test(message)) return "expired";
  return "refused";
}
