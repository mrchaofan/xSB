/**
 * What a session records in its transcript and shows its clients: the backend's updates as the hub attributes them,
 * the boundaries of what the model sees, the user's messages as they fare (docs/TURN-LIFECYCLE.md 5), and the composer
 * controls (`SessionControls.update`, to clients that asked for them): the backend's settings and commands, context
 * use, stoppable background work and prompt suggestions.
 */
import { Accepted, Boundaries, ConversationEvent, DeliveredAs, Discarded, InsertionTrace, MessageDelivery, OriginExt, Question, RpcError, SessionControls, TurnFailure, errorMessage, userVisibleUpdate } from "@xsb/protocol";
import type { Boundary, ContentBlock, ConversationEntry, DiscardReason, OriginMeta, PromptSuggestion, SessionState, SessionUpdate } from "@xsb/protocol";
import type { Client } from "./acp-server.ts";
import { airSuggestions } from "./air-compat.ts";
import { historyUpdate } from "./history.ts";
import type { Input, LiveSession, TurnEnd } from "./session.ts";
import type { SessionRec } from "./state.ts";
import { newId, now } from "./util.ts";

// Break millisecond ties when replaying related sessions in file-change order.
let toolEventOrder = 0;

export class SessionFeed {
  /** The state of the session's work its clients were shown last. */
  state: SessionState = "idle";
  private suggestions: PromptSuggestion[] = [];
  /** Standard ACP suggestions win over the legacy `promptSuggestions` metadata once seen. */
  private suggestionFormat?: "standard" | "air";
  private session: LiveSession;

  constructor(session: LiveSession) {
    this.session = session;
  }

  /** Record an update and show it to every attached client but `except`. `sessionPatch` is saved with the record. */
  emit(update: SessionUpdate, except?: Client, sessionPatch?: Partial<SessionRec>): void {
    const { state } = this.session.hub;
    const { file } = this.session.transcript;
    const meta = update._meta;
    const durable = !!sessionPatch || update.sessionUpdate === "user_message_chunk" ||
      [Accepted.key, Discarded.key, MessageDelivery.key, Question.key, ConversationEvent.key].some(key => !!meta?.[key]);
    const eventId = newId("event");
    const record = { ts: now(), eventId, update, ...(update.sessionUpdate === "tool_call_update" && { toolOrder: ++toolEventOrder }) };
    const initialOffset = state.store.bytes(file);
    if (sessionPatch) this.session.save(sessionPatch, { file, rec: record });
    else if (durable) state.commit([{ file, rec: record }]);
    else state.store.append(file, record, false);
    state.afterCommit(() => {
      // WAL tags change physical line lengths: resolve durable image cursors after the whole transaction landed.
      const needsOffset = update.sessionUpdate === "user_message_chunk" && update.content?.type === "image" ||
        (meta?.[Discarded.key] as Discarded | undefined)?.content.some(block => block.type === "image");
      let offset = initialOffset;
      if (durable && needsOffset) for (const line of this.session.transcript.backward()) if (line.record.eventId === eventId) { offset = line.offset; break; }
      for (const client of this.session.clients) if (client !== except) {
        const view = client.history ? historyUpdate(update, this.session.id, offset) : userVisibleUpdate(update);
        if (view) client.conn.notify("session/update", { sessionId: this.session.id, update: view });
      }
    });
  }

  /** Record, and show, where what the model sees of this session starts anew. */
  boundary(boundary: Boundary, sessionPatch?: Partial<SessionRec>): void {
    this.emit({ sessionUpdate: "session_info_update", _meta: { [Boundaries.key]: boundary } }, undefined, sessionPatch);
    // A compaction keeps the backend session and its summary.
    if (boundary.kind !== "compacted") this.session.hub.hooks.emit("acp.session_renewed", { agentId: this.session.agentId, sessionId: this.session.id });
  }

  /** The state of the session's work as clients see it: the hub's turns, not the backend's runs. Not recorded. */
  showState(state: SessionState, end?: TurnEnd): void {
    this.state = state;
    const error = end?.failure ? { code: end.failure instanceof RpcError ? end.failure.code : -32603, message: errorMessage(end.failure), data: (end.failure as RpcError).data } : undefined;
    const update = { sessionUpdate: "state_update", state, background: this.session.background.list, ...(end ? { stopReason: end.stopReason } : {}), ...(error ? { error } : {}) };
    for (const client of this.session.clients) client.conn.notify("session/update", { sessionId: this.session.id, update });
  }

  /** The user's message, recorded as waiting, so that what the user sees of it, also after a restart, is what became of it. */
  accept(messageId: string, origin: OriginMeta, content: ContentBlock[], from?: Client): void {
    // A client that did not opt in to its own input (`OriginExt`) is not sent it, as in plain ACP.
    this.emit({ sessionUpdate: "session_info_update", _meta: { [Accepted.key]: { messageId, origin, content } } } as SessionUpdate, from?.echo ? undefined : from);
  }

  /** How an input on its way stands, shown when that changes. */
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
    for (const block of content) this.emit({ sessionUpdate: "user_message_chunk", content: block, messageId, _meta: meta }, from?.echo ? undefined : from);
  }

  /** The model never saw this message (see `Discarded` in @xsb/protocol); a message refused before it was input has no content here. */
  discarded({ messageId, origin, content }: Pick<Input, "messageId" | "origin" | "content">, reason: DiscardReason, detail?: string): void {
    this.emit({ sessionUpdate: "session_info_update", _meta: { [Discarded.key]: { messageId, origin, content, reason, ...(detail ? { detail } : {}) } } } as SessionUpdate);
  }

  /** The session keeps the plans the backend shows, for clients that attach later. */
  planChanged(update: SessionUpdate): void {
    const { rec } = this.session;
    if (update.sessionUpdate === "plan_update" && typeof update.plan?.planId === "string") this.session.save({ plans: { ...rec.plans, [update.plan.planId]: update.plan } });
    if (update.sessionUpdate === "plan_removed" && typeof update.planId === "string" && rec.plans && Object.hasOwn(rec.plans, update.planId)) {
      const { [update.planId]: _, ...plans } = rec.plans;
      this.session.save({ plans: Object.keys(plans).length ? plans : undefined });
    }
  }

  /** A new backend session holds none of the old one's plans. */
  dropPlans(): void {
    const plans = Object.keys(this.session.rec.plans ?? {});
    if (!plans.length) return;
    this.session.save({ plans: undefined });
    for (const planId of plans) this.emit({ sessionUpdate: "plan_removed", planId });
  }

  /** After a restart: the turn that had taken in `count` inputs was cut short. They are not given again (Kernel.restart). */
  interrupted(count: number): void {
    this.emit({ sessionUpdate: "session_info_update", _meta: { [TurnFailure.key]: {
      message: `xsb stopped while this conversation was working on ${count === 1 ? "an input" : `${count} inputs`} it had already read. They were not given again, so how far the work got is unknown; check its results before going on.`,
      data: { errorKind: "execution_uncertain" } } } } as SessionUpdate);
  }

  /** A host-authorized source publishes prepared Markdown into this conversation, atomically with its caller's state. */
  appendConversationEntry(id: string, source: ConversationEntry["source"], markdown: string): void {
    const entry: ConversationEntry = { schemaVersion: 1, sessionId: this.session.id, id, source, markdown };
    this.emit({ sessionUpdate: "session_info_update", _meta: { [ConversationEvent.key]: entry } });
  }

  // ---- the composer controls ----------------------------------------------------

  controls() {
    const { binding, context, background, rec } = this.session;
    const { backend, setup } = binding;
    return { connected: !!backend, configOptions: backend ? setup.configOptions ?? [] : [],
      selected: rec.selectedConfig ?? {}, used: context.used, size: context.size,
      commands: backend && Array.isArray(setup.availableCommands) ? setup.availableCommands.filter(c => c && typeof c.name === "string" && (c.type === "command" || c.type === "skill" && backend.caps.skill)) : [],
      suggestions: this.suggestions,
      background: background.items(!!backend),
      ...(backend?.caps.skill ? { skill: { inline: !!backend.caps.inlineSkill } } : {}) };
  }

  controlsChanged(): void {
    for (const client of this.session.clients) if (client.controls) client.conn.notify(SessionControls.update, { agentId: this.session.agentId, controls: this.controls() });
  }

  /** The user said something, or a turn starts. `always`: the clients are told even if there were none. */
  clearSuggestions(always = false): void {
    if (!always && !this.suggestions.length) return;
    this.suggestions = [];
    this.controlsChanged();
  }

  /** A new backend binding, or none: its suggestions, and how it gives them, are unknown. */
  resetSuggestions(): void {
    this.suggestions = [];
    this.suggestionFormat = undefined;
  }

  suggested(update: SessionUpdate): void {
    this.suggestionFormat = "standard";
    this.suggestions = Array.isArray(update.suggestions) ? update.suggestions.filter((s: any) => Array.isArray(s.prompt) && s.prompt.length && s.prompt.every((b: ContentBlock) => b?.type === "text" || b?.type === "resource_link") && s.prompt.some((b: ContentBlock) => b.type === "resource_link" || b.text?.trim())) : [];
    this.controlsChanged();
  }

  /** Legacy suggestions in session information, unless the backend gives standard ones. Returns the update without them. */
  legacySuggestions(update: SessionUpdate): SessionUpdate {
    const legacy = airSuggestions(update);
    if (!legacy) return update;
    if (this.suggestionFormat !== "standard") { this.suggestionFormat = "air"; this.suggestions = legacy; this.controlsChanged(); }
    // Suggestions are ephemeral; the rest of the metadata and the title stay.
    const { promptSuggestions: _, ...meta } = update._meta!;
    return { ...update, _meta: meta };
  }
}
