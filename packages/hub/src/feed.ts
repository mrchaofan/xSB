/**
 * What a session records in its stream and shows its clients: the backend's updates as the hub attributes them,
 * the boundaries of what the model sees, the user's messages as they fare (docs/TURN-LIFECYCLE.md 5), and the composer
 * controls (`SessionControls.update`, to clients that asked for them): the backend's settings and commands, context
 * use, stoppable background work and prompt suggestions.
 */
import { RpcError, SessionControls, errorMessage, userVisibleUpdate } from "@xsb/protocol";
import type { Boundary, ContentBlock, ConversationEntry, DiscardReason, MessageDelivery, OriginMeta, PromptSuggestion, SessionState, SessionUpdate } from "@xsb/protocol";
import type { Event } from "@xsb/store";
import type { Client } from "./acp-server.ts";
import { airSuggestions } from "./air-compat.ts";
import { historyUpdate, position } from "./history.ts";
import type { Input, LiveSession, TurnEnd } from "./session.ts";
import { updateOf } from "./transcript.ts";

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

  /** Record an event of the conversation and show what it says to every attached client but `except`. */
  record(event: Event, except?: Client): void {
    const { state } = this.session.hub;
    const update = updateOf(event);
    const [mark] = state.commit(this.session.stream, [event]);
    if (!update) return;
    state.afterCommit(() => {
      for (const client of this.session.clients) if (client !== except) {
        const view = client.history ? historyUpdate(update, this.session.id, position(mark.seq, mark.index)) : userVisibleUpdate(update);
        if (view) client.conn.notify("session/update", { sessionId: this.session.id, update: view });
      }
    });
  }

  /** Record, and show, an update of the backend's, as the hub attributes it. */
  emit(update: SessionUpdate): void {
    this.record({ type: "acp.update", data: { update } });
  }

  /** Record, and show, where what the model sees of this session starts anew. */
  boundary(boundary: Boundary, compactionId?: string): void {
    this.record({ type: "xsb.context.boundary", data: { boundary, ...(compactionId && { compactionId }) } });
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
    this.record({ type: "xsb.input.accepted", data: { messageId, origin, content } }, from?.echo ? undefined : from);
  }

  /** How an input on its way stands, shown when that changes. */
  delivery(input: Input, view: MessageDelivery): void {
    const key = JSON.stringify(view);
    if (input.deliveryShown === key) return;
    input.deliveryShown = key;
    this.record({ type: "xsb.input.delivery", data: view });
  }

  /** An input got into the conversation, in the turn `turnId`: recorded as the user's message, a block at a time. */
  inserted({ messageId, origin, content, from, deliveredAs, batch }: Input, turnId?: string): void {
    const data = { messageId, origin: { ...origin, ...(origin.turnId || turnId ? { turnId: origin.turnId ?? turnId } : {}) },
      ...(batch?.backendSessionId && batch.backendMessageId ? { trace: { backendSessionId: batch.backendSessionId, nativeMessageId: batch.backendMessageId } } : {}),
      ...(deliveredAs ? { deliveredAs } : {}) };
    for (const block of content) this.record({ type: "xsb.input.inserted", data: { ...data, content: block } }, from?.echo ? undefined : from);
  }

  /** The model never saw this message (see `Discarded` in @xsb/protocol); a message refused before it was input has no content here. */
  discarded({ messageId, origin, content }: Pick<Input, "messageId" | "origin" | "content">, reason: DiscardReason, detail?: string): void {
    this.record({ type: "xsb.input.discarded", data: { messageId, origin, content, reason, ...(detail ? { detail } : {}) } });
  }

  /** A new backend session holds none of the old one's plans. */
  dropPlans(): void {
    for (const planId of Object.keys(this.session.rec.plans ?? {})) this.record({ type: "xsb.plan.dropped", data: { planId } });
  }

  /** After a restart: the turn that had taken in `count` inputs was cut short. They are not given again (Kernel.restart). */
  interrupted(count: number): void {
    this.record({ type: "xsb.turn.failed", data: {
      message: `xsb stopped while this conversation was working on ${count === 1 ? "an input" : `${count} inputs`} it had already read. They were not given again, so how far the work got is unknown; check its results before going on.`,
      data: { errorKind: "execution_uncertain" } } });
  }

  /** A host-authorized source publishes prepared Markdown into this conversation. */
  appendConversationEntry(id: string, source: ConversationEntry["source"], markdown: string): void {
    const entry: ConversationEntry = { schemaVersion: 1, sessionId: this.session.id, id, source, markdown };
    this.record({ type: "xsb.entry.published", data: { entry } });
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
