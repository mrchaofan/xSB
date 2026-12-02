/**
 * What a session records in its conversation (the transcript) and shows its clients: the backend's updates as the hub
 * attributes them, the boundaries of what the model sees, and the user's messages as they fare
 * (docs/TURN-LIFECYCLE.md 5): accepted, waiting or being sent, in the conversation, or discarded.
 */
import { Accepted, Boundaries, ConversationEvent, DeliveredAs, Discarded, InsertionTrace, MessageDelivery, OriginExt, Question, RpcError, TurnFailure, errorMessage, userVisibleUpdate } from "@xsb/protocol";
import type { Boundary, ContentBlock, ConversationEntry, DiscardReason, OriginMeta, SessionState, SessionUpdate } from "@xsb/protocol";
import type { Client } from "./acp-server.ts";
import { historyUpdate } from "./history.ts";
import { Paths } from "./paths.ts";
import type { Input, LiveSession, TurnEnd } from "./session.ts";
import type { SessionRec } from "./state.ts";
import { newId, now } from "./util.ts";

// Break millisecond ties when replaying related sessions in file-change order.
let toolEventOrder = 0;

export class SessionFeed {
  /** The state of the session's work its clients were shown last. */
  state: SessionState = "idle";
  private session: LiveSession;

  constructor(session: LiveSession) {
    this.session = session;
  }

  /** Record an update and show it to every attached client but `except`. `sessionPatch` is saved with the record. */
  emit(update: SessionUpdate, except?: Client, sessionPatch?: Partial<SessionRec>): void {
    const { state } = this.session.hub;
    const file = Paths.transcript(this.session.agentId, this.session.id);
    const durable = !!sessionPatch || update.sessionUpdate === "user_message_chunk" || !!update._meta?.[Accepted.key] ||
      !!update._meta?.[Discarded.key] || !!update._meta?.[MessageDelivery.key] || !!update._meta?.[Question.key] || !!update._meta?.[ConversationEvent.key];
    const eventId = newId("event");
    const record = { ts: now(), eventId, update,
      ...(update.sessionUpdate === "tool_call_update" && { toolOrder: ++toolEventOrder }) };
    const initialOffset = state.store.bytes(file);
    if (sessionPatch) this.session.save(sessionPatch, { file, rec: record });
    else if (durable) state.commit([{ file, rec: record }]);
    else state.store.append(file, record, false);
    state.afterCommit(() => {
      // WAL tags change physical line lengths. Resolve durable image cursors after the whole transaction landed.
      const needsOffset = update.sessionUpdate === "user_message_chunk" && update.content?.type === "image" ||
        (update._meta?.[Discarded.key] as import("@xsb/protocol").Discarded | undefined)?.content.some(block => block.type === "image");
      const offset = durable && needsOffset ? [...this.recordOffset(file, eventId)][0] ?? initialOffset : initialOffset;
      for (const client of this.session.clients) if (client !== except) {
        const view = client.history ? historyUpdate(update, this.session.id, offset) : userVisibleUpdate(update);
        if (view) client.conn.notify("session/update", { sessionId: this.session.id, update: view });
      }
    });
  }

  /** Record, and show, where what the model sees of this session starts anew. */
  boundary(boundary: Boundary, sessionPatch?: Partial<SessionRec>): void {
    this.emit({ sessionUpdate: "session_info_update", _meta: { [Boundaries.key]: boundary } }, undefined, sessionPatch);
    // A new backend session has none of what the old one held; a compaction keeps the session and its summary.
    if (boundary.kind !== "compacted") this.session.hub.hooks.emit("acp.session_renewed", { agentId: this.session.agentId, sessionId: this.session.id });
  }

  /** Show the state of the session's work, as its clients see it: the hub's turns, not the backend's runs. Not recorded. */
  showState(state: SessionState, end?: TurnEnd): void {
    this.state = state;
    const error = end?.failure ? { code: end.failure instanceof RpcError ? end.failure.code : -32603, message: errorMessage(end.failure), data: (end.failure as RpcError).data } : undefined;
    const update = { sessionUpdate: "state_update", state, background: this.session.background.list, ...(end ? { stopReason: end.stopReason } : {}), ...(error ? { error } : {}) };
    for (const client of this.session.clients) client.conn.notify("session/update", { sessionId: this.session.id, update });
  }

  /**
   * The user's message, accepted: recorded as waiting, so that what the user sees of it (also after a restart) is
   * what became of it: waiting, in the conversation, or discarded (docs/TURN-LIFECYCLE.md 5).
   */
  accept(messageId: string, origin: OriginMeta, content: ContentBlock[], from?: Client): void {
    // A client that did not opt in to its own input (`OriginExt`) is not sent it, as in plain ACP.
    this.emit({ sessionUpdate: "session_info_update", _meta: { [Accepted.key]: { messageId, origin, content } } } as SessionUpdate, from?.echo ? undefined : from);
  }

  /**
   * The user's message ended before it was this session's input (refused, expired, abandoned, dropped on a restart):
   * recorded as discarded. Its content is in its `Accepted` record.
   */
  unaccepted(messageId: string, reason: DiscardReason, detail?: string): void {
    this.emit({ sessionUpdate: "session_info_update", _meta: { [Discarded.key]: { messageId, origin: { kind: "user", messageId }, content: [], reason, ...(detail ? { detail } : {}) } } } as SessionUpdate);
  }

  /** How an input on its way stands, shown when that changes: waiting (and whether it can be cancelled) or sending. */
  delivery(input: Input, view: MessageDelivery): void {
    const key = JSON.stringify(view);
    if (input.deliveryShown === key) return;
    input.deliveryShown = key;
    this.emit({ sessionUpdate: "session_info_update", _meta: { [MessageDelivery.key]: view } });
  }

  /** An input got into the conversation, in the turn `turnId`: recorded as the user's message. */
  inserted({ messageId, origin, content, from, deliveredAs, batch }: Input, turnId?: string): void {
    const meta = { [OriginExt.key]: { ...origin, ...(origin.turnId || turnId ? { turnId: origin.turnId ?? turnId } : {}) },
      ...(batch?.backendSessionId && batch.backendMessageId ? { [InsertionTrace.key]: { phase: "linked", backendSessionId: batch.backendSessionId, nativeMessageId: batch.backendMessageId } } : {}),
      ...(deliveredAs ? { [DeliveredAs.key]: deliveredAs } : {}) };
    const except = from?.echo ? undefined : from;
    for (const block of content) {
      this.emit({ sessionUpdate: "user_message_chunk", content: block, messageId, _meta: meta }, except);
    }
  }

  /** The model never saw this input (see `Discarded` in @xsb/protocol): recorded, with why. */
  discarded({ messageId, origin, content }: Input, reason: DiscardReason, detail?: string): void {
    this.emit({ sessionUpdate: "session_info_update", _meta: { [Discarded.key]: { messageId, origin, content, reason, ...(detail ? { detail } : {}) } } } as SessionUpdate);
  }

  /** The backend showed or removed a plan: the session keeps the plans it shows, for clients that attach later. */
  planChanged(update: SessionUpdate): void {
    const { rec } = this.session;
    if (update.sessionUpdate === "plan_update" && typeof update.plan?.planId === "string") this.session.save({ plans: { ...rec.plans, [update.plan.planId]: update.plan } });
    if (update.sessionUpdate === "plan_removed" && typeof update.planId === "string" && rec.plans && Object.hasOwn(rec.plans, update.planId)) {
      const { [update.planId]: _, ...plans } = rec.plans;
      this.session.save({ plans: Object.keys(plans).length ? plans : undefined });
    }
  }

  /** The plans the old backend session showed: a new one holds none of them. */
  dropPlans(): void {
    const plans = Object.keys(this.session.rec.plans ?? {});
    if (!plans.length) return;
    this.session.save({ plans: undefined });
    for (const planId of plans) this.emit({ sessionUpdate: "plan_removed", planId });
  }

  /**
   * After a restart: the turn in which this conversation had taken in `count` inputs was cut short when xsb stopped.
   * They are not given again (Kernel.restart); the transcript says so, where the user sees it.
   */
  interrupted(count: number): void {
    this.emit({ sessionUpdate: "session_info_update", _meta: { [TurnFailure.key]: {
      message: `xsb stopped while this conversation was working on ${count === 1 ? "an input" : `${count} inputs`} it had already read. They were not given again, so how far the work got is unknown; check its results before going on.`,
      data: { errorKind: "execution_uncertain" } } } } as SessionUpdate);
  }

  /** A host-authorized source publishes prepared Markdown into this conversation, atomically with its caller's state. */
  appendConversationEntry(id: string, source: ConversationEntry["source"], markdown: string, withdrawn?: true): void {
    const entry: ConversationEntry = { schemaVersion: 1, sessionId: this.session.id, id, source, markdown, ...(withdrawn && { withdrawn }) };
    this.emit({ sessionUpdate: "session_info_update", _meta: { [ConversationEvent.key]: entry } });
  }

  private *recordOffset(file: string, eventId: string): Generator<number> {
    for (const entry of this.session.hub.state.store.readBackwardEntries(file)) if (entry.record.eventId === eventId) {
      yield entry.offset; return;
    }
  }
}
