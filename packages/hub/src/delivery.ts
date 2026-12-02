/**
 * What the user does, carried to the kernel and the sessions, in that order: the kernel records and decides, the
 * session runs turns.
 *
 *   says   (`fromUser`)  the kernel accepts the message, the session takes it into its running turn or as a new turn
 *   stops  (`userStop`)  the kernel commits the stop, then the session cancels the backend
 *   quits  (`restart`)   the next start settles what was left, and says so in the conversations
 */
import { errorMessage, RpcError } from "@xsb/protocol";
import type { ContentBlock, OriginMeta, Task } from "@xsb/protocol";
import type { Client } from "./acp-server.ts";
import type { Hub } from "./hub.ts";
import { isVeto } from "./hooks.ts";
import type { Veto } from "./hooks.ts";
import { TAKEN_IN, USER } from "./kernel.ts";
import { discardReason } from "./session.ts";
import type { Input, LiveSession } from "./session.ts";
import { sessionStream } from "./state.ts";
import { EXECUTION } from "./projectors.ts";
import { newId } from "./util.ts";

export class Delivery {
  private hub: Hub;

  constructor(hub: Hub) {
    this.hub = hub;
  }

  /**
   * What the user says in a session (docs/TURN-LIFECYCLE.md 2). Resolves when it is inserted into the conversation; a
   * message that could not get there is recorded as discarded.
   */
  async fromUser(session: LiveSession, prompt: ContentBlock[], origin: OriginMeta, client?: Client): Promise<{ messageId: string }> {
    const { kernel, state } = this.hub;
    const messageId = origin.messageId ?? newId("m");
    if (this.known(messageId)) return this.again(session, messageId);
    const to = { agentId: session.agentId, sessionId: session.id };
    let input: Input;
    let refused: Error | undefined;
    try {
      const accepted = state.atomic(() => {
        session.feed.accept(messageId, { ...origin, messageId }, prompt, client);
        return kernel.accept(to, prompt, messageId);
      });
      if (isVeto(accepted)) throw refused = new Error(`the message was refused: ${accepted.veto}`);
      this.hub.archive.newInput(session);
      const { item } = accepted;
      const request = { origin: { ...USER, messageId, taskId: item.taskId, role: item.kind }, prompt: accepted.prompt, item, from: client };
      input = session.steer(request) ?? session.enqueue(request);
    } catch (e) {
      if (state.healthy) state.atomic(() => {
        if (!state.ledger.has(messageId)) {
          session.feed.accept(messageId, { ...origin, messageId }, prompt, client);
          kernel.mark(messageId, "discarded_unseen", to);
        }
        // Its content is in its `Accepted` record.
        session.feed.discarded({ messageId, origin: { ...USER, messageId }, content: [] }, e === refused ? "refused" : discardReason(e), errorMessage(e));
      });
      throw e;
    }
    await input.inserted.promise;
    return { messageId };
  }

  /** Whether xsb has accepted a message of this id: a client sending it again gets no second copy. */
  known(messageId: string): boolean {
    return this.hub.state.mail.has(messageId) || this.hub.state.ledger.has(messageId);
  }

  /** The answer to a message sent again: what became of the one accepted, once it is known. */
  private async again(session: LiveSession, messageId: string): Promise<{ messageId: string }> {
    const state = this.hub.state.ledger.get(messageId)?.state;
    if (state && TAKEN_IN.has(state)) return { messageId };
    if (state === "insertion_uncertain") throw new RpcError(-32602, "Insertion could not be confirmed. Verify the outcome before sending new instructions.", { errorKind: "execution_uncertain" });
    if (state === "discarded_unseen") throw new RpcError(-32602, "This message did not get into the model's conversation; it is recorded so.", { errorKind: "discarded" });
    const pending = session.insertionOf(messageId);
    if (!pending) throw RpcError.cancelled();
    await pending;
    return { messageId };
  }

  /** Message states by id: "unknown" for one xsb never accepted. */
  status(messageIds: string[]): Record<string, string> {
    const { ledger, mail } = this.hub.state;
    return Object.fromEntries(messageIds.map((id) => [id, ledger.get(id)?.state ?? (mail.has(id) ? "inboxed" : "unknown")]));
  }

  /** The user stops the session (Esc): the stop is committed first, then the session cancels the backend's foreground. */
  userStop(session: LiveSession): Veto | void {
    const stopped = this.hub.state.atomic(() => {
      const answer = this.hub.kernel.stopSession({ agentId: session.agentId, sessionId: session.id });
      if (!isVeto(answer)) this.hub.state.afterCommit(() => session.cancelUserWork());
      return answer;
    });
    if (isVeto(stopped)) this.hub.log(`user stop refused: ${stopped.veto}`);
    return stopped;
  }

  /** The user stops a task. An open one is its session's work: that session is stopped, as with Esc. */
  cancelTask(task: Task): Veto | void {
    const session = this.hub.live.get(task.to.sessionId);
    if (session && this.hub.kernel.openTask(session.id)?.id === task.id) return this.userStop(session);
    return this.hub.kernel.stop(task, "Cancelled by the user.");
  }

  /**
   * Settle what the last hub left unfinished (`Kernel.restart`), a session at a time; nothing is given again.
   * `abandoned`: the user quit and chose not to have the work continued.
   */
  restart(abandoned: boolean): void {
    const { state } = this.hub;
    for (const sessionId of state.sessions.keys()) {
      const stream = sessionStream(sessionId);
      state.atomic(() => {
        const { turnId, run } = state.view(stream, EXECUTION);
        const settled = this.hub.kernel.restart(sessionId, abandoned);
        for (const item of settled.dropped) {
          state.commit(stream, [{ type: "xsb.input.discarded", data: {
            messageId: item.id, origin: { ...USER, messageId: item.id, ...(item.taskId ? { taskId: item.taskId } : {}) }, content: item.prompt,
            reason: item.reason } }]);
        }
        if (run) state.commit(stream, [{ type: "xsb.run.interrupted", data: { run: { ...run, state: "idle", stopReason: "error" }, reason: "hub_restart" } }]);
        if (turnId) state.commit(stream, [{ type: "xsb.turn.interrupted", data: { turnId, reason: "hub_restart" } }]);
        if (settled.taken.length) this.hub.live.get(sessionId)?.feed.interrupted(settled.taken.length, turnId);
      });
    }
  }
}
