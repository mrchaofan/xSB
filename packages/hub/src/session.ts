import { Lifecycle } from "./lifecycle.ts";
/**
 * A live session: one conversation of one agent, and the engine that runs its turns over ACP v2.
 *
 * A session does one thing at a time. Input from the user becomes a *turn*, or goes into the one that runs. A turn is
 * one piece of authorized work. A backend execution (run) is bounded by ACP running/idle; it may have no turn owner,
 * or be claimed by a turn when its input is inserted.
 *
 * A session has one prompt batch awaiting insertion. Later input joins and protects its logical turn immediately, but
 * is sent only after that batch's real receipt. Binding, recovery and cancellation keep the same serial ownership.
 *
 * Every input has a receipt: it is inserted into the backend's conversation (the response to `session/prompt`, or a
 * correlated backend echo), or it never will be in this turn: refused, or withdrawn by a stop. A user stop discards
 * the unread input; it is not kept for the next turn (docs/TURN-LIFECYCLE.md 3).
 *
 * The session decides nothing about tasks: it tells the kernel what became of its inputs and how its turns ended,
 * through `SessionLedger` (kernel.ts), and nothing else.
 *
 * Here are the queue, the turns, the user's stop and whose the backend's work and requests are. The parts it holds:
 *
 *   binding     the backend process and backend session (binding.ts)
 *   context     what the backend session holds of the model's context, and what goes in front of a prompt (budget.ts)
 *   runs        the backend's executions (runs.ts)
 *   background  its tool calls, terminals and background list (background.ts)
 *   feed        what is recorded in the conversation and shown to clients (feed.ts)
 *   composer    what the clients' input box shows of the session (composer.ts)
 */
import { Question, ConversationEvent, OriginExt, RunExt, TurnExt, TurnFailure, InsertionTrace, RpcError, CONNECTION_CLOSED, failure, errorMessage, isStateUpdate, isTerminal } from "@xsb/protocol";
import type { ContentBlock, DeliveredAs, DiscardReason, ElicitationResponse, ExecutionSource, FormElicitationRequest, McpServer, MessageDelivery, OriginMeta, PermissionRequest, PermissionResponse, SessionUpdate, SessionState, StopReason, ToolContextState, TurnWindow } from "@xsb/protocol";
import type { Op } from "@xsb/store";
import type { Client } from "./acp-server.ts";
import type { Backend } from "./backend.ts";
import { BackgroundWork } from "./background.ts";
import type { Work } from "./background.ts";
import { BackendBinding } from "./binding.ts";
import { Composer } from "./composer.ts";
import { ContextBudget, migrationPreface } from "./budget.ts";
import { contextOverflow } from "./context.ts";
import { SessionFeed } from "./feed.ts";
import type { Hub } from "./hub.ts";
import { conversationTitle, isXsbText } from "./prompts.ts";
import { RunTracker } from "./runs.ts";
import type { InsertionWindow } from "./runs.ts";
import { Transcript, boundaryOf, taskRecord } from "./transcript.ts";
import type { MailItem, SessionRec } from "./state.ts";
import { ops } from "./state.ts";
import type { Deferred } from "./util.ts";
import { deferred, newId, now } from "./util.ts";
import { isVeto } from "./hooks.ts";
import type { About, SessionLedger } from "./kernel.ts";

type TurnRequest = {
  origin: OriginMeta;
  prompt: ContentBlock[];
  /** The mail it delivers, if it came from the inbox. */
  item?: MailItem;
  /** The client that sent it. It is not sent its own message back unless it asked to be (`Client.echo`). */
  from?: Client;
};

/** A prompt given to the backend: inputs given together, and what is known of the prompt rather than of each of them. */
export type PromptBatch = {
  inputs: Input[];
  /** Standing instructions and handoffs it carried: spent once it is in, owed again if it is not (`ContextBudget.restore`). */
  prefaces: string[];
  /** The backend session it was given to. */
  backendSessionId: string;
  /** The execution it went into, even if its insertion receipt follows that execution's idle. */
  runId?: string;
  /** The backend's id of it, from its receipt. */
  backendMessageId?: string;
};

/** One message of input on its way into the conversation. */
export type Input = Omit<TurnRequest, "prompt"> & {
  messageId: string;
  /** What the session gives the backend: the prompt the kernel made of the message (`message.pre_submit`). */
  content: ContentBlock[];
  /** The prompt it was given in to the bound backend session; none while the hub holds it. */
  batch?: PromptBatch;
  /** It is in that backend session's conversation. Context recovery gives it again to a new one. */
  in?: boolean;
  /** Its receipt, published once: it got into the conversation, or it never will. Context recovery keeps it. */
  outcome?: "inserted" | "discarded";
  /** Settles with its receipt. */
  inserted: Deferred<void>;
  /** How the model is given it, where that differs from what it is (`DeliveredAs`). */
  deliveredAs?: DeliveredAs;
  /** The user is withdrawing it from the queue. */
  withdrawing?: boolean;
  /** Its delivery state as last shown (`SessionFeed.delivery`). */
  deliveryShown?: string;
};
const inputOf = ({ prompt, ...req }: TurnRequest): Input => {
  const messageId = req.origin.messageId ?? newId("m");
  return { ...req, messageId, origin: { ...req.origin, messageId }, content: prompt, inserted: deferred<void>() };
};
/** Given to the backend, and not answered yet. */
const unanswered = (input: Input): boolean => !!input.batch && !input.in;

/** How a turn ended. */
export type TurnEnd = { stopReason: StopReason; failure?: unknown };

export type Turn = {
  id: string;
  first: Input;
  /** Every input of the turn, in the order it came: in the conversation, on its way, or held by the hub. */
  inputs: Input[];
  /** Inputs the hub holds: until the backend has the turn's first, and while a prompt awaits its receipt. */
  held: Input[];
  /** Something of the turn is in the conversation: its end is the backend's next idle. */
  inserted: boolean;
  /** The end of this turn's last owned run; unrelated backend runs cannot end it. */
  runEnd?: TurnEnd;
  /** The backend has been prompted. */
  started: boolean;
  /** Once work/output is observed, replaying the prompt could repeat side effects. */
  executed?: boolean;
  recovering?: boolean;
  recoveryAttempts?: number;
  /** A native compaction this turn asked for, before giving its input: what came back of it. */
  compacting?: { compacted: boolean; idle: Deferred<boolean> };
  /** This turn already tried native compaction: a further refusal goes on in a new backend session. */
  compactTried?: boolean;
  /** Refusal text is shown only if recovery cannot continue, instead of flashing a terminal error on success. */
  refusalChunks?: SessionUpdate[];
  /** The user stopped it: the stop is committed, and the backend's idle is awaited (or the stop timeout). */
  stopped?: boolean;
  done: Deferred<TurnEnd>;
};

/** Whose a backend's request for the user is: the backend binding's, and of it the turn's, or else work outside turns. */
export type RequestScope = { bridgeToken: string; backendSessionId: string; turnId?: string; toolCallId?: string };

/** Updates of a backend the hub does not pass on: it reports input and the state of its turns itself. */
const HUB_REPORTED = new Set(["user_message", "user_message_chunk", "state_update"]);

/** What the model said in an update, if it is its message. */
const agentText = (update: SessionUpdate): string | undefined =>
  update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text" ? update.content.text :
  update.sessionUpdate === "agent_message" && Array.isArray(update.content) ? update.content.map((b: ContentBlock) => b.type === "text" ? b.text ?? "" : "").join("") : "";

/** Why an input did not get into the conversation, from the error it ended with (`why`). */
const discardReason = (why: unknown, stopped: boolean): DiscardReason => {
  const kind = (why as RpcError | undefined)?.data && typeof (why as RpcError).data === "object" ? ((why as RpcError).data as { errorKind?: string }).errorKind : undefined;
  return stopped || !why || (why instanceof RpcError && why.code === RpcError.CANCELLED) ? "stopped"
    : kind === "execution_uncertain" ? "uncertain" : kind === "input_too_large" ? "too_large" : /Target turn has ended or changed/.test(errorMessage(why)) ? "expired" : "failed";
};

export class LiveSession {
  rec: SessionRec;
  /** What this session's tool bridge presents to the hub. Valid as long as the hub runs. */
  bridgeToken = newId("tok");
  readonly clients = new Set<Client>();
  /** MCP servers the creating client asked for, passed on next to the hub's own. */
  clientMcp: McpServer[] = [];
  current?: Turn;
  readonly hub: Hub;
  readonly lifecycle: Lifecycle;
  readonly transcript: Transcript;
  readonly feed: SessionFeed;
  readonly composer: Composer;
  readonly binding: BackendBinding;
  readonly context: ContextBudget;
  readonly runs: RunTracker;
  readonly background: BackgroundWork;

  /** What this session tells the kernel of its inputs and turns: no more. */
  private kernel: SessionLedger;
  /** Input that waits for a turn of its own. */
  private queue: Input[] = [];
  /** The prompt given to the backend that awaits its receipt: the session's later input waits for it. */
  private offered?: PromptBatch;
  private turnWindows: TurnWindow[] = [];
  /** A user stop waits this long for the backend's idle before closing it. */
  private stopTimer?: NodeJS.Timeout;

  constructor(hub: Hub, rec: SessionRec) {
    this.hub = hub;
    this.kernel = hub.kernel;
    this.lifecycle = hub.lifecycle ?? new Lifecycle(hub.hooks);
    this.rec = rec;
    this.clientMcp = rec.clientMcp ?? [];
    this.transcript = new Transcript(hub.state.store, rec.agentId, rec.id);
    this.feed = new SessionFeed(this);
    this.composer = new Composer(this);
    this.binding = new BackendBinding(this);
    this.context = new ContextBudget(this);
    this.runs = new RunTracker(this);
    this.background = new BackgroundWork(this);
  }

  get id(): string {
    return this.rec.id;
  }

  get agentId(): string {
    return this.rec.agentId;
  }

  get foregroundState(): SessionState {
    return this.feed.state;
  }

  get hasExecution(): boolean { return this.busy || !!this.runs.current || !!this.background.list.length; }

  get busy(): boolean {
    return !!this.current || this.queue.length > 0;
  }

  /** The running turn was stopped by the user: it takes no input, tools or answers, and the next turn waits. */
  get stopped(): boolean {
    return !!this.current?.stopped;
  }

  source(turnId: string | null = this.current?.id ?? null): ExecutionSource {
    return { agentId: this.agentId, sessionId: this.id, turnId,
      backendSessionId: this.rec.backendSessionId, contextEpoch: this.rec.contextEpoch ?? 0 };
  }

  /** Older releases retained the source across clear and failed resume. Check only when using it. */
  migrationSource(): SessionRec["migratedFrom"] {
    const moved = this.rec.migratedFrom;
    if (!moved || moved.pending === false) return moved;
    for (const { record: { update } } of this.transcript.backward()) {
      const kind = boundaryOf(update)?.kind;
      if (kind === "migrated") break;
      if (kind === "cleared" || kind === "not_restored") {
        this.save({ migratedFrom: undefined });
        return undefined;
      }
    }
    return moved;
  }

  save(patch: Partial<SessionRec>, record?: Op): void {
    // A surrounding transaction can already have changed this session. this.rec follows after commit.
    const current = this.hub.state.sessions.get(this.id) ?? this.rec;
    const next = { ...current, updatedAt: now(), ...patch };
    const put = ops.putSession(next);
    this.hub.state.commit(record ? [put, record] : [put]);
    this.hub.state.afterCommit(() => { this.rec = next; });
  }

  /** The user sends a new message: suggestions and synchronous questions give way to it, and the first one titles the conversation. */
  prompted(prompt: ContentBlock[]): void {
    this.composer.clear();
    this.hub.requests.cancel(this, "questions");
    const first = !this.rec.title && prompt.find((b) => b.type === "text")?.text?.trim();
    const title = first ? conversationTitle(first) : "";
    this.save({ promptedAt: now(), ...(title && { title }) });
    this.hub.agentChanged(this.agentId);
  }

  // ---- background work -------------------------------------------------------

  /**
   * The user stops one listed item of background work. Only an item still listed, whose backend advertises a cancel,
   * is passed on. Work that has ended already is stopped: the client's list catches up, also when the backend never
   * said it ended.
   */
  async cancelBackground(type: string, id: string): Promise<void> {
    const backend = this.binding.backend;
    const item = this.background.items(!!backend).find(i => i.type === type && i.id === id);
    if (!item) return this.composer.notify();
    if (!item.cancellable || !backend) throw RpcError.invalidParams("The agent program cannot stop this background work alone");
    const backendSessionId = this.rec.backendSessionId!;
    try {
      await backend.cancelBackground(backendSessionId, type, id);
    } catch (error) {
      // ACP agents answer -32602 for an item that is no longer running in the background.
      if (!(error instanceof RpcError && error.code === -32602) || this.rec.backendSessionId !== backendSessionId) throw error;
      this.background.unlist(type, id);
    }
  }

  // ---- the backend session ----------------------------------------------------

  /** A backend session is being bound (BackendBinding): nothing of the one before answers, asks or runs on here. */
  leaveBinding(): void {
    this.hub.requests.cancel(this, "binding");
    this.background.close("rebound");
    this.composer.reset();
    this.forgetRuns();
  }

  /**
   * The user clears the context: the next turn starts a backend session that is given nothing of the conversation
   * so far. The transcript keeps it all, behind a boundary that says the model does not see it.
   */
  clear(): void {
    if (this.busy) throw failure("session_busy", { agent: this.agentId });
    this.forgetRuns();
    this.binding.release("cleared", { renew: undefined, completedCompactions: undefined, contextRecovery: undefined, contextExecution: undefined,
      contextCheckpoint: undefined, contextHandoffPending: undefined, migratedFrom: undefined }, { kind: "cleared", handoff: false });
    this.feed.dropPlans();
  }

  /** The backend process is gone; the next turn binds to a new one. A turn it was running fails. */
  onBackendGone(backend: Backend, reason: string): void {
    if (this.binding.backend !== backend) return;
    this.hub.requests.cancel(this, "binding");
    this.hub.revokePublications(this.id);
    this.composer.reset();
    this.binding.detach(reason, "disconnected");
    this.finishRun({ stopReason: "error", failure: new Error(`the agent program ${reason}`) });
    if (this.current?.started) this.end({ stopReason: "error", failure: new Error(`the agent program ${reason}`) });
  }

  /**
   * Past its backend's `sessionTokens` limit of context the conversation goes on in a new backend session, from its next turn:
   * that one is handed what came before (`renewed`). The session, and with it what the user and peers see of the
   * agent, stays the one it was. A backend that compacts its own session does that instead, before the next input.
   */
  private renewIfLong(error?: unknown): void {
    const reason = this.context.overLimit(error);
    if (!reason) return;
    if (this.binding.canCompact()) {
      this.hub.log(`${this.agentId}/${this.id}: ${reason}. The backend compacts it before the next input.`);
      return void this.save({ compact: true });
    }
    this.hub.log(`${this.agentId}/${this.id}: ${reason}. The next turn starts a new backend session.`);
    this.binding.release("renewed", { renew: true });
  }

  // ---- whose the backend's work is ----------------------------------------------

  toolContext(): ToolContextState {
    return { agentId: this.agentId, sessionId: this.id, turnId: this.current?.id ?? null, active: !!this.current && this.acceptsTools, turns: this.turnWindows.map((t) => ({ ...t })) };
  }

  get acceptsTools(): boolean {
    const ownedExecution = this.runs.current ? this.runs.current.turnId === this.current?.id : !this.current || !this.runs.last;
    return !this.stopped && !this.current?.recovering && ownedExecution;
  }

  /** The backend's present work is this turn's: its run under way, or, between runs, the turn's prompt. */
  private executes(turn: Turn): boolean {
    return this.runs.current ? this.runs.current.turnId === turn.id : !this.runs.last && turn.started;
  }

  /**
   * Whose a backend request for the user is. The running turn's foreground work asks for that turn. A listed
   * background item, or a run no turn owns, asks for the backend binding instead: the request outlives turns and
   * stops (backend-native background work is no Hub task or job) and ends with the binding or the backend's
   * withdrawal. A request of stopped or stale foreground work has nobody to ask.
   */
  requestScope(backendSessionId: string, target: string | undefined, toolCallId: unknown, signal?: AbortSignal): RequestScope | undefined {
    if (signal?.aborted || backendSessionId !== this.rec.backendSessionId) return;
    const turn = this.current;
    const binding = { bridgeToken: this.bridgeToken, backendSessionId };
    const listed = typeof toolCallId === "string" && this.background.holds(toolCallId);
    // A tool call announced in a run of another turn is that turn's: once it has ended or been stopped, nobody asks.
    const ranIn = typeof toolCallId === "string" ? this.background.turnOf(toolCallId) : undefined;
    if (!listed && ranIn && ranIn !== turn?.id) return;
    if (!listed && turn?.started && this.acceptsTools && this.runs.current?.turnId === turn.id && (!target || target === turn.id)) return { ...binding, turnId: turn.id };
    const background = { ...binding, ...(typeof toolCallId === "string" ? { toolCallId } : {}) };
    if (listed) return background;
    if (target && target !== turn?.id) return;
    if (!turn || !this.runs.current || this.runs.current.turnId !== turn.id) return background;
  }

  /**
   * Whether an answer to a request of `scope` (`requestScope`) may still reach the backend: the binding that asked is
   * the session's, and a turn's request still has its turn. One that `lingers` (an async question) may also be
   * answered after its turn's normal end, until the next turn.
   */
  answerable(scope: RequestScope, lingers = false): boolean {
    if (this.hub.stopping || this.bridgeToken !== scope.bridgeToken || this.rec.backendSessionId !== scope.backendSessionId) return false;
    if (!scope.turnId) return true;
    const turn = this.current;
    if (turn && (turn.id !== scope.turnId || !turn.started)) return false;
    if (turn && this.acceptsTools) return true;
    if (!lingers || !this.binding.backend || turn?.stopped || turn?.recovering) return false;
    // An idle main conversation may still be waiting for an insertion receipt before the logical turn closes.
    return !turn || !this.runs.current && turn.runEnd?.stopReason === "end_turn" && !turn.runEnd.failure &&
      turn.inputs.some(unanswered);
  }

  onBackendPermission(request: PermissionRequest, signal?: AbortSignal): Promise<PermissionResponse> {
    const target = (request._meta?.[TurnExt.key] as { id?: string } | undefined)?.id;
    const scope = this.requestScope(request.sessionId, target, request.subject?.toolCall?.toolCallId, signal);
    if (!scope) return Promise.resolve({ outcome: { outcome: "cancelled" } });
    if (scope.turnId) this.observeExecution();
    return this.hub.requests.permission(this, request, signal, scope);
  }

  onBackendElicitation(request: FormElicitationRequest, signal: AbortSignal): Promise<ElicitationResponse> {
    const target = (request._meta?.[TurnExt.key] as { id?: string } | undefined)?.id ??
      (request._meta?.[OriginExt.key] as OriginMeta | undefined)?.turnId;
    const scope = this.requestScope(request.sessionId, target, request.toolCallId, signal);
    if (!scope) return Promise.resolve({ action: "cancel" });
    if (scope.turnId) this.observeExecution();
    return this.hub.requests.form(this, request, signal, scope);
  }

  /** The turn's input was acted on: it is not given again, even if its context is refused afterwards. */
  private observeExecution(): void {
    const turn = this.current;
    if (!turn || turn.executed) return;
    turn.executed = true;
    this.save({ contextExecution: { messageId: turn.first.messageId } });
  }

  // ---- updates ------------------------------------------------------------

  /** An update from the backend. */
  onBackendUpdate(update: SessionUpdate, backendSessionId?: string): void {
    if (backendSessionId && backendSessionId !== this.rec.backendSessionId) return;
    this.background.describe(update);
    // Conversation events and question cards are authored by the Hub, including during replay.
    if (update._meta && (Object.hasOwn(update._meta, ConversationEvent.key) || Object.hasOwn(update._meta, Question.key))) {
      update = { ...update, _meta: { ...update._meta } };
      delete update._meta![ConversationEvent.key];
      delete update._meta![Question.key];
    }
    const origin = update._meta?.[OriginExt.key] as OriginMeta | undefined;
    const turnId = (update._meta?.[TurnExt.key] as { id?: string } | undefined)?.id ?? origin?.turnId;
    const turn = this.current;
    if ((!turnId || turnId === turn?.id) && !turn?.recovering) this.background.terminalSeen(update, this.runs.current);
    // The tool call or terminal it reports on, if followed: one of an earlier turn's goes on as that turn's.
    const work = this.background.workOf(update);
    const earlier = !!work && work.source.turnId !== turn?.id;
    if (turnId && turnId !== turn?.id && work?.source.turnId !== turnId) return;
    if (turn && !earlier && this.withheld(turn, update)) return;
    if (turn && this.weighExecution(turn, update, earlier)) return;
    this.background.follow(update, this.runs.current);
    const passed = this.apply(update, turn, origin);
    if (passed) this.forward(passed, work);
  }

  /** While the turn compacts or recovers its context, the backend's output is not the turn's. */
  private withheld(turn: Turn, update: SessionUpdate): boolean {
    if (turn.compacting) {
      // Of the backend's own `/compact` turn only the compaction and the usage after it count; its idle ends it.
      if (update.sessionUpdate === "state_update" && isStateUpdate(update) && update.state === "idle") turn.compacting.idle.resolve(update.stopReason !== "error");
      return update.sessionUpdate !== "compaction_update" && update.sessionUpdate !== "usage_update";
    }
    return !!turn.recovering;
  }

  /**
   * What an update of the turn's own execution says of it. A context refusal in the model's words is held back (true),
   * shown only if the turn cannot recover; output and tools are execution, after which its input is not given again.
   */
  private weighExecution(turn: Turn, update: SessionUpdate, earlier: boolean): boolean {
    if (!this.executes(turn) || turn.runEnd) return false;
    const said = agentText(update);
    if (said?.trim() && contextOverflow(said) && !turn.executed) {
      (turn.refusalChunks ??= []).push(update);
      return true;
    }
    if (!earlier && (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update" || update.sessionUpdate === "agent_message" || update.sessionUpdate === "agent_thought_chunk" ||
      (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text" && update.content.text?.trim() && !contextOverflow(update.content.text)))) this.observeExecution();
    return false;
  }

  /** What an update changes of the session. Returns the update to pass on, if it is passed on. */
  private apply(update: SessionUpdate, turn: Turn | undefined, origin: OriginMeta | undefined): SessionUpdate | undefined {
    switch (update.sessionUpdate) {
      case "user_message":
      case "user_message_chunk":
        this.echoed(update, turn, origin);
        break;
      case "state_update":
        if (isStateUpdate(update)) this.stateUpdated(update, turn);
        break;
      case "session_info_update":
        return this.infoUpdated(update);
      case "plan_update":
      case "plan_removed":
        this.feed.planChanged(update);
        break;
      case "available_commands_update":
        this.binding.commandsChanged(update.availableCommands ?? []);
        this.composer.notify();
        break;
      case "prompt_suggestions_update":
        this.composer.suggested(update);
        return undefined; // Ephemeral UI state; history replay must not restore stale drafts.
      case "config_option_update":
        if (Array.isArray(update.configOptions)) {
          this.binding.setup.configOptions = update.configOptions;
          this.composer.notify();
        }
        break;
      case "compaction_update":
        if (update.status === "completed") {
          if (turn?.compacting) turn.compacting.compacted = true;
          this.context.compacted(update);
        }
        break;
      case "usage_update":
        this.context.usage(update);
        this.composer.notify();
        break;
    }
    return update;
  }

  /**
   * The backend showed an input of its conversation. Its native insertion position is recorded; the original
   * response links its message ID to the exact batch. Responses may follow idle, and a priority prompt can overtake a
   * deferred command. An echo alone acknowledges input only with an explicit Hub message identity.
   */
  private echoed(update: SessionUpdate, turn: Turn | undefined, origin: OriginMeta | undefined): void {
    const id = String(update.messageId ?? "");
    const awaiting = turn ? turn.inputs.filter(unanswered) : [];
    const window = this.runs.echo(id, awaiting.length > 0);
    const input = origin?.messageId ? awaiting.find(i => i.messageId === origin.messageId) : undefined;
    if (input) this.batchInserted(input.batch!, window, id);
  }

  private stateUpdated(update: SessionUpdate, turn: Turn | undefined): void {
    if (Array.isArray(update.background)) this.background.snapshot(update.background);
    if (update.state === "running" || update.state === "requires_action") {
      if (!this.runs.current) this.startRun();
      if (turn && this.runs.current?.turnId === turn.id && !turn.stopped && this.feed.state !== update.state) this.feed.showState(update.state);
    } else if (update.state === "idle") {
      const stopReason = update.stopReason ?? "end_turn";
      this.finishRun({ stopReason, ...(stopReason === "error" ? { failure: new RpcError(update.error?.code ?? -32603, update.error?.message ?? "the agent failed", update.error?.data) } : {}) }, update._meta?.["_claude/origin"]);
      if (this.current) this.endIfOver(this.current);
    }
  }

  /** Session information: legacy prompt suggestions, and the title the backend gave the conversation. */
  private infoUpdated(update: SessionUpdate): SessionUpdate {
    update = this.composer.legacy(update);
    const title = typeof update.title === "string" ? conversationTitle(update.title) : "";
    if (!this.rec.titleEdited && title && title !== this.rec.title && !isXsbText(title)) {
      this.save({ title });
      // Native generators may publish after idle, when no further state change will refresh the client.
      this.hub.agentChanged(this.agentId);
    }
    return update;
  }

  /** Pass an update on to the observers and the transcript, attributed to its run: by the hub, never trusted from backend metadata. */
  private forward(update: SessionUpdate, work: Work | undefined): void {
    const run = this.runs.of(work);
    const attributed = { ...update, _meta: { ...update._meta } };
    delete attributed._meta[InsertionTrace.key];
    if (run) attributed._meta[RunExt.key] = { ...run };
    else delete attributed._meta[RunExt.key];
    this.hub.hooks.emit("acp.session_update", { agentId: this.agentId, sessionId: this.id, source: structuredClone(work?.source ?? this.source(run?.turnId ?? null)), update: attributed });
    if (!HUB_REPORTED.has(update.sessionUpdate)) this.feed.emit(attributed);
  }

  // ---- runs ---------------------------------------------------------------

  /**
   * The backend began an execution. It is the turn's if the turn's prompt is out or in; else it is no turn's, and
   * input inserted later can claim it from its receipt on (docs/TURN-LIFECYCLE.md 4).
   */
  private startRun(): void {
    const turn = this.current;
    // running is execution evidence, not an insertion receipt. A submitted first prompt can precede its receipt.
    const pendingNext = turn?.inputs.find(i => unanswered(i) && !i.batch!.runId);
    const request = turn?.runEnd ? pendingNext : turn && !turn.inserted ? turn.first : undefined;
    // Codex may start a run for an async answer just as another turn offers its first prompt.
    // Only a real insertion can give that execution to the new turn.
    const submitted = turn?.inputs.some(i => i.batch);
    const owned = turn?.started && (!turn.runEnd || pendingNext) && (turn.inserted || !this.runs.awaitingReply && submitted);
    const run = this.runs.open(owned ? turn!.id : null, !submitted);
    if (owned) {
      turn!.runEnd = undefined;
      // Other submitted prompts may still be held for later executions; running does not acknowledge them.
      if (request && unanswered(request)) request.batch!.runId = run.id;
    }
    const policy = run.turnId === null ? this.hub.hooks.decide("acp.pre_unowned_run", { agentId: this.agentId, sessionId: this.id, run: { ...run }, action: "show" }) : undefined;
    if (this.runs.current !== run) return;
    this.runs.announce();
    // A synchronous hook can change the owner or replace the binding: cancel only this still-unowned execution.
    if (policy && this.runs.current === run && run.turnId === null && (isVeto(policy) || policy.action !== "show")) this.binding.backend?.cancel(this.rec.backendSessionId!);
  }

  private finishRun(end: TurnEnd, origin?: unknown): void {
    const run = this.runs.current;
    if (!run) return;
    // A decision hook can synchronously close an execution before its start was announced.
    this.runs.announce();
    this.background.endForeground(end.stopReason);
    this.runs.close(end, origin);
    if (this.current?.id === run.turnId) this.current.runEnd = end;
  }

  /** Nothing of the runs so far is followed any more: the one under way is cancelled. */
  private forgetRuns(): void {
    this.finishRun({ stopReason: "cancelled" });
    this.runs.reset();
  }

  // ---- inputs -------------------------------------------------------------

  /** The insertion of a message this session holds (queued or in the running turn), to wait on. */
  insertionOf(messageId: string): Promise<void> | undefined {
    return [...this.queue, ...(this.current?.inputs ?? [])].find((i) => i.messageId === messageId)?.inserted.promise;
  }

  /** A queue cancellation cannot withdraw input already owned by the backend. */
  cancelQueued(messageId: string): void {
    const input = this.queue.find(i => i.messageId === messageId) ?? this.current?.held.find(i => i.messageId === messageId && !i.batch);
    if (!input || !this.queueEligible(input)) throw RpcError.invalidParams("This message is no longer queued.");
    input.withdrawing = true;
    try {
      this.hub.state.atomic(() => {
        const result = this.kernel.withdraw(input.item!);
        if (isVeto(result)) throw RpcError.invalidParams(result.veto);
        this.queue = this.queue.filter(i => i !== input);
        this.removeInput(input);
        this.discard(input, RpcError.cancelled(), "stopped");
      });
    } finally { input.withdrawing = false; }
    this.publishQueue();
    this.pump();
  }

  private queueEligible(input: Input): boolean {
    const item = input.item;
    const task = item?.taskId ? this.hub.state.tasks.get(item.taskId) : undefined;
    return !input.withdrawing && !!item && this.hub.state.mail.has(item.id) &&
      (!task || !isTerminal(task.status));
  }

  private deliveryView(input: Input, state: MessageDelivery["state"]): void {
    this.feed.delivery(input, { messageId: input.messageId, state,
      canCancel: state === "waiting" && (this.queue.includes(input) || !!this.current?.held.includes(input)) && this.queueEligible(input) });
  }

  private publishQueue(): void {
    this.hub.state.atomic(() => {
      for (const input of this.queue) this.deliveryView(input, "waiting");
    });
  }

  /** Record, and show, that the model never saw this input (see `Discarded` in @xsb/protocol); `why` it did not. */
  private discard(input: Input, why?: unknown, reason?: DiscardReason): void {
    if (input.outcome === "inserted") return; // A failed replacement context cannot invalidate the original insertion receipt.
    if (input.outcome === "discarded") return void this.receipt(input, false, why);
    reason ??= discardReason(why, this.stopped);
    const detail = why && reason !== "stopped" ? errorMessage(why) : undefined;
    this.hub.state.atomic(() => {
      this.feed.discarded(input, reason, detail);
      this.receipt(input, false, why);
    });
  }

  /** The receipt of an input: it is in the conversation, or it never will be. The kernel, the transcript and its sender learn which. */
  private receipt(input: Input, inserted: boolean, why: unknown = RpcError.cancelled()): void {
    if (inserted && input.outcome === "inserted") return;
    const unknown = !inserted && (why as RpcError)?.data && ((why as RpcError).data as any).errorKind === "execution_uncertain";
    this.hub.state.atomic(() => {
      this.kernel.receipt(input.messageId, this.about(input), inserted ? "inserted" : unknown ? "unknown" : "not_inserted");
      if (inserted) this.feed.inserted(input, this.current?.id);
      input.outcome = inserted ? "inserted" : "discarded";
      this.hub.state.afterCommit(() => {
        if (inserted) input.inserted.resolve();
        else input.inserted.reject(why);
      });
    });
  }

  /** What the ledger says an input of this session is about. */
  private about(input: Input): About {
    return { agentId: this.agentId, sessionId: this.id, from: { kind: "user" }, ...(input.origin.taskId ? { taskId: input.origin.taskId } : {}) };
  }

  /** Take input out of the running turn. */
  private removeInput(input: Input): void {
    const turn = this.current;
    if (!turn) return;
    turn.inputs = turn.inputs.filter((i) => i !== input);
    turn.held = turn.held.filter((i) => i !== input);
  }

  // ---- turns --------------------------------------------------------------

  /** Queue input as a turn of its own, after what waits. Resolves once it is inserted. */
  enqueue(req: TurnRequest): Input {
    const input = inputOf(req);
    this.queue.push(input);
    this.publishQueue();
    this.pump();
    return input;
  }

  /**
   * Put input into the running turn: once the backend has the turn's first input, it goes to the backend at once, on
   * its own (docs/DESIGN.md 3.1, 2-3). Returns undefined when no turn runs, or the running one is being stopped.
   */
  steer(req: TurnRequest): Input | undefined {
    const turn = this.current;
    // Accepting input does not grant execution permissions to an unowned run. Users still join the logical turn while
    // its first prompt waits for insertion, as they do during context recovery.
    if (!turn || turn.stopped) return undefined;
    this.composer.clear(true);
    const input = inputOf({ ...req, origin: { ...req.origin, steered: true } });
    turn.inputs.push(input);
    if (turn.started && turn.inserted) this.send([input]);
    else { turn.held.push(input); this.deliveryView(input, "waiting"); }
    return input;
  }

  /** Start the next turn, when there is input for one and none runs. */
  pump(): void {
    // While the hub stops, nothing starts: the next start settles what waits, without giving it (Kernel.restart).
    if (this.current || this.hub.stopping || this.queue[0]?.withdrawing) return;
    while (this.queue[0]?.item && this.kernel.settled(this.queue[0].item)) this.discard(this.queue.shift()!);
    if (!this.queue.length) return;
    void this.run(this.queue.shift()!);
  }

  /** A turn begins with `inputs`; `started`: they are the backend's already, or about to be. */
  private begin(inputs: Input[], started: boolean): Turn {
    const first = inputs[0];
    const turn: Turn = { id: newId("turn"), first, inputs, held: [], inserted: false, started, done: deferred(),
      recoveryAttempts: this.rec.contextRecovery?.messageId === first.messageId ? this.rec.contextRecovery.attempts : 0 };
    this.current = turn;
    this.lifecycle.emit("turn.started", this.source(), { taskId: first.origin.taskId });
    this.turnChanged();
    this.publishQueue();
    this.hub.agentChanged(this.agentId);
    this.feed.showState("running");
    return turn;
  }

  private async run(first: Input): Promise<void> {
    // A new Hub assignment must never receive an answer addressed to an earlier turn's question. Background work's
    // questions are addressed to no turn and stay open.
    this.hub.requests.cancel(this, "turn");
    this.composer.clear(true);
    const turn = this.begin([first], false);
    if (this.rec.contextExecution?.messageId === first.messageId) {
      if (["inserted", "seen"].includes(this.hub.state.ledger.get(first.messageId)?.state ?? "")) first.outcome = "inserted";
      return this.end({ stopReason: "error", failure: new RpcError(-32603,
        "This interrupted input had already produced output or invoked tools. Verify its results before continuing; xSB did not replay it.", { errorKind: "execution_uncertain" }) });
    }
    try {
      await this.binding.ensure();
    } catch (e) {
      if (this.current === turn) this.end({ stopReason: "error", failure: e });
      return;
    }
    // Stopped meanwhile: it ended already, or ends now.
    if (this.current !== turn) return;
    if (turn.stopped || !turn.inputs.length) return this.end({ stopReason: "cancelled" });
    turn.started = true;
    this.send([first, ...turn.held.splice(0)]);
  }

  /**
   * Input given into work that ended without taking it is the next turn: the backend runs it next (a prompt waits
   * in the backend for later work), or was cancelled before insertion, and it is given again, as a prompt.
   */
  private resume(inputs: Input[]): void {
    this.begin(inputs, true);
    for (const input of inputs) {
      if (!input.batch) this.send([input]);
    }
  }

  /**
   * Give input through standard ACP session/prompt, including input offered to active work. A synchronous control
   * transaction can revoke an input after preparing a steer: render, record the offer, and call ACP against the
   * committed state.
   */
  private send(inputs: Input[]): void {
    const turn = this.current!;
    this.hub.state.afterCommit(() => {
      if (this.current === turn && !turn.stopped) this.submit(turn, inputs);
    });
  }

  /**
   * Only the turn's first prompt carries more than one input: its inbox comes with it. While a prompt awaits its
   * receipt, input waits for it. A prompt must fit the budget, and a turn's first waits for the context to be
   * compacted or renewed where that is due.
   */
  private submit(turn: Turn, inputs: Input[]): void {
    inputs = inputs.filter(i => turn.inputs.includes(i));
    if (!inputs.length) {
      if (!turn.inputs.length && !turn.inserted) this.end({ stopReason: "cancelled" });
      return;
    }
    if (this.offered) {
      for (const input of inputs) {
        if (!turn.held.includes(input)) turn.held.push(input);
        this.deliveryView(input, "waiting");
      }
      return;
    }
    const backend = this.binding.backend;
    if (!backend) return this.end({ stopReason: "error", failure: new Error("the agent program is gone") });
    for (const input of inputs) this.deliveryView(input, "sending");
    const { content, tokens } = this.context.compose(inputs, !!backend.caps.image);
    if (!this.context.fits(tokens)) {
      const error = new RpcError(-32602, "This input exceeds the agent's prompt budget. The original is preserved in the conversation; split the input or reference a file.", { errorKind: "input_too_large" });
      if (turn.inserted) {
        for (const input of inputs) { this.removeInput(input); this.discard(input, error); }
        return;
      }
      turn.started = false;
      return this.end({ stopReason: "error", failure: error });
    }
    const due = !turn.inserted && !turn.recovering ? this.context.dueBeforePrompt(tokens) : undefined;
    if (due) return void this.recover(turn, due, false);
    this.prompt(turn, inputs, content, tokens, backend);
  }

  /** The prompt goes to the backend; its receipt, or its refusal, settles its inputs. */
  private prompt(turn: Turn, inputs: Input[], content: ContentBlock[], tokens: number, backend: Backend): void {
    const sessionId = this.rec.backendSessionId!;
    const batch: PromptBatch = { inputs, prefaces: this.context.take(tokens), backendSessionId: sessionId };
    if (this.rec.backendFresh || !this.rec.conversed) this.save({ backendFresh: undefined, conversed: true });
    for (const input of inputs) {
      input.batch = batch;
      input.origin = { ...input.origin, turnId: turn.id };
    }
    // The tasks are the executor's before tools or output can arrive.
    this.kernel.given(inputs.map(input => ({ messageId: input.messageId, about: this.about(input) })), sessionId, inputs[0].messageId);
    this.offered = batch;
    this.runs.forgetWindows();
    const given = this.current === turn && !turn.stopped && !this.hub.stopping
      ? backend.prompt(sessionId, content, { ...inputs[0].origin, turnId: turn.id })
      : Promise.reject(RpcError.cancelled());
    const bound = () => this.binding.backend === backend && this.rec.backendSessionId === sessionId;
    given.then(
      (messageId) => {
        if (bound()) this.batchInserted(batch, this.offered === batch ? this.runs.windowOf(messageId) : undefined, messageId);
      },
      (e) => {
        if (!bound()) return;
        if (this.offered === batch) this.offered = undefined;
        this.batchRefused(batch, e);
        if (this.current === turn && !turn.stopped && !turn.recovering) {
          for (const input of turn.held.splice(0)) this.send([input]);
          this.publishQueue();
        }
      },
    );
    this.publishQueue();
  }

  /**
   * A prompt got into the conversation: the backend showed it, or answered it. What the hub held until then goes now,
   * each on its own. `window`: the run it was shown in.
   */
  private batchInserted(batch: PromptBatch, window?: InsertionWindow, backendMessageId?: string): void {
    const turn = this.current;
    // In already, or its turn is over: what became of it was settled then.
    if (!turn || !batch.inputs.every((i) => turn.inputs.includes(i) && unanswered(i))) return this.lateInsertion(batch, backendMessageId);
    if (window?.runId) batch.runId = window.runId;
    if (backendMessageId) batch.backendMessageId = backendMessageId;
    // A later prompt held by the backend belongs to the next execution of this same logical turn. The first
    // prompt's receipt may simply follow the idle of its own execution, in which case its end must be retained.
    if (turn.runEnd && !turn.stopped && batch.runId !== this.runs.last?.id) turn.runEnd = undefined;
    // A native echo can precede its response and the whole execution can finish in between.
    // Correlation settles that completed execution without inventing a new run or retagging old output.
    if (!turn.runEnd && window?.end && this.runs.current?.turnId !== turn.id) turn.runEnd = window.end;
    turn.inserted = true;
    this.runs.inserted(turn.id);
    // Input inserted into an autonomous execution claims it from this point; earlier output keeps its null owner.
    if (this.runs.current?.turnId === null && !turn.runEnd && !turn.stopped) this.runs.claim(turn.id);
    if (this.runs.current?.turnId === turn.id) batch.runId = this.runs.current.id;
    if (this.rec.contextHandoffPending) this.save({ contextHandoffPending: undefined });
    const moved = this.rec.migratedFrom;
    if (moved && moved.pending !== false && batch.prefaces.includes(migrationPreface(this.agentId, moved))) {
      this.save({ migratedFrom: { ...moved, pending: false } });
    }
    for (const input of batch.inputs) {
      input.in = true;
      this.receipt(input, true);
    }
    if (this.offered === batch) {
      this.offered = undefined;
      this.runs.forgetWindows();
    }
    for (const input of turn.held.splice(0)) this.send([input]);
    this.publishQueue();
    this.endIfOver(turn);
  }

  /** A receipt that comes after its turn moved on settles only input recorded as of uncertain insertion. */
  private lateInsertion(batch: PromptBatch, backendMessageId?: string): void {
    for (const input of batch.inputs) if (input.outcome !== "inserted" && batch.backendSessionId === this.rec.backendSessionId &&
      this.hub.state.ledger.get(input.messageId)?.state === "insertion_uncertain") {
      batch.backendMessageId = backendMessageId;
      input.in = true;
      this.receipt(input, true);
    }
  }

  /**
   * The backend did not take a prompt. Not taken (-32800), its inputs are unsent again: a user stop discards them, else
   * they wait in the turn and are given in the next one (`end`). Refused for another reason, their sender is told why,
   * and a turn that has nothing in the conversation yet fails with it.
   */
  private batchRefused(batch: PromptBatch, e: unknown): void {
    const turn = this.current;
    if (!turn || !batch.inputs.every((i) => turn.inputs.includes(i) && unanswered(i))) return;
    if (e instanceof RpcError && e.code === RpcError.CANCELLED) {
      this.kernel.declined(batch.inputs.map((i) => i.messageId));
      this.context.restore(batch);
      for (const input of batch.inputs) {
        input.batch = undefined;
        if (turn.stopped) { this.removeInput(input); this.discard(input); }
      }
      return this.endIfOver(turn, true);
    }
    if (e instanceof RpcError && e.code === CONNECTION_CLOSED) return this.end({ stopReason: "error", failure: new RpcError(CONNECTION_CLOSED,
      "The connection ended before insertion could be confirmed. The original input was preserved; verify the outcome before continuing.", { errorKind: "execution_uncertain" }) });
    if (contextOverflow(e) && this.canRecover(turn)) return void this.recover(turn, e);
    // What came in front of it (instructions, a handoff) was not given: it goes in front of the next prompt.
    this.context.restore(batch);
    for (const input of batch.inputs) {
      this.removeInput(input);
      this.discard(input, e);
    }
    // The turn could not begin: what it was to begin with fails with it, its task too (`turnEnded`).
    if (!turn.inserted) this.end({ stopReason: "error", failure: e });
  }

  /**
   * End the turn if it is over. Only the end of its own execution ends it, or, once stopped, the backend's idle; and
   * then only once every input it gave has its receipt, unless that execution failed. After a refusal or a stop
   * (`withdrawn`), a turn that has nothing in the conversation or on its way is over at once.
   */
  private endIfOver(turn: Turn, withdrawn = false): void {
    if (withdrawn && !turn.inserted && !turn.inputs.some((i) => i.batch)) return this.end({ stopReason: "cancelled" });
    const ran = !!turn.runEnd || !this.runs.current && !!turn.stopped;
    // The work that ended was not this turn's: the backend has not taken its first input yet.
    if (!ran || !turn.inserted && !turn.stopped) return;
    // A prompt receipt can follow idle. Wait for it on normal completion and stop; a failed execution instead
    // cancels and fences the unanswered requests in end(), so a broken backend cannot hold the turn forever.
    if (!turn.runEnd?.failure && turn.inputs.some(unanswered)) return;
    this.end(turn.runEnd ?? { stopReason: "cancelled" });
  }

  private end(end: TurnEnd): void {
    const turn = this.current;
    if (!turn) return;
    const source = this.source(turn.id);
    if (end.failure && contextOverflow(end.failure) && this.canRecover(turn)) return void this.recover(turn, end.failure);
    if (this.runs.current?.turnId === turn.id) this.finishRun(end);
    if (!turn.stopped) for (const update of turn.refusalChunks ?? []) this.feed.emit(update);
    turn.refusalChunks = [];
    // An async question can still be answered in an idle main conversation after a normal end; a stop or a failure
    // retires every request of the turn.
    this.hub.requests.cancel(this, !turn.stopped && !end.failure && end.stopReason === "end_turn" ? "held" : "turn");
    const inserted = turn.inputs.filter((i) => i.in || i.outcome === "inserted").map((i) => i.messageId);
    // Input the backend was given and did not answer: it may still have it, and run it later.
    const unsure = turn.inputs.some(unanswered);
    const next = this.settleInputs(turn, end);
    this.current = undefined;
    if (this.stopTimer) clearTimeout(this.stopTimer);
    this.stopTimer = undefined;
    this.offered = undefined;
    this.publishQueue();
    this.turnChanged();
    // A stop keeps the backend process: ACP v2 `session/cancel` ends only foreground work, so the backend's background
    // work goes on, and the idle it answered with means the stopped foreground is over. A late request of that turn
    // is told apart by its tool call's run (requestScope), not by replacing the process.
    // A failure is different: it ends without that idle, and the backend may still run the input it did not answer,
    // which the next turn could not tell from its own. So the old process is fenced; the next turn resumes the backend
    // session in a new one.
    if (end.failure && unsure && this.binding.backend) {
      this.binding.backend.cancel(this.rec.backendSessionId!);
      this.binding.retire("failed", this.rec.backendSessionId);
    }
    this.context.persist();
    this.report(turn, end, source, inserted, next.length > 0);
    this.feed.showState("idle", end);
    turn.done.resolve(end);
    if (!end.failure) this.save({ contextRecovery: undefined });
    if (next.length && !this.hub.stopping) return this.resume(next);
    this.renewIfLong(end.failure);
    this.pump();
  }

  /**
   * What becomes of the inputs of an ending turn that are not in the conversation. Ended, what the backend did not take
   * is the next turn's: returned (3.1, 5). Stopped or failed, nothing of it is given again (docs/TURN-LIFECYCLE.md 5):
   * what the backend was given and did not answer is in doubt; what it was not given is discarded. While the hub stops,
   * what never reached the backend stays in the inbox instead: the next start settles it.
   */
  private settleInputs(turn: Turn, end: TurnEnd): Input[] {
    const out = turn.inputs.filter((i) => !i.in);
    // A prompt the turn ends without having in the conversation took prefaces along: they are owed still.
    const unsent = out.find((i) => i.batch);
    if (unsent) this.context.restore(unsent.batch!);
    if (!turn.stopped && !end.failure) return out;
    if (turn.started || !this.hub.stopping) for (const input of out) {
      if (input.batch) this.discard(input, new RpcError(-32603, "Sending was interrupted before confirmation.", { errorKind: "execution_uncertain" }), "uncertain");
      else this.discard(input, end.failure);
    }
    return [];
  }

  /**
   * Tell how the turn ended: the kernel (`turnEnded`, for the task the turn ran for), the observers (`turn.ended`),
   * and the user, where it failed. While the hub stops, nothing is acknowledged: the next start settles the turn's
   * input, without giving it again.
   */
  private report(turn: Turn, end: TurnEnd, source: ExecutionSource, inserted: string[], continues: boolean): void {
    const ended = () => this.lifecycle.emit("turn.ended", source, { stopReason: end.stopReason, failed: !!end.failure, ...(this.hub.stopping ? { shutdown: true } : {}) });
    if (this.hub.stopping) return ended();
    if (end.failure) this.hub.log(`${this.agentId}/${this.id}: turn failed: ${errorMessage(end.failure)}`);
    // Its failure goes into the transcript, where the user sees it: the prompt that started it may have been answered long ago.
    if (end.failure) this.feed.emit({ sessionUpdate: "session_info_update", _meta: { [TurnFailure.key]: { turnId: turn.id, message: errorMessage(end.failure), data: (end.failure as RpcError).data } } } as SessionUpdate);
    // The user's task the turn ran for: that of its latest input that has one.
    const taskId = (turn.inputs.findLast((i) => i.origin.taskId) ?? turn.first).origin.taskId;
    this.hub.state.atomic(() => {
      this.kernel.turnEnded({ taskId, stopReason: end.stopReason, failure: end.failure ? errorMessage(end.failure) : undefined, inserted, continues },
        () => taskRecord(this.transcript, taskId!));
      this.hub.state.afterCommit(ended);
      this.hub.state.afterCommit(() => this.hub.agentChanged(this.agentId));
    });
  }

  private turnChanged(): void {
    const time = Date.now();
    const last = this.turnWindows.at(-1);
    if (last && last.endedAt === undefined) last.endedAt = time;
    if (this.current) this.turnWindows.push({ id: this.current.id, startedAt: time });
    if (this.turnWindows.length > 128) this.turnWindows.shift();
    this.hub.hooks.emit("acp.turn_changed", { agentId: this.agentId, sessionId: this.id });
  }

  // ---- context recovery ---------------------------------------------------

  /** Only an explicit refusal with no observed output/tools may replay. No task failure/notification is published yet. */
  private canRecover(turn: Turn): boolean {
    return !turn.stopped && !turn.recovering && !turn.executed && !this.hub.stopping &&
      (turn.recoveryAttempts ?? 0) < this.hub.limits(this.agentId).contextRecoveryAttempts;
  }

  /**
   * Give the turn's input again on a context that fits: first the backend compacts the conversation in its own session
   * (`BackendBinding.compact`); only if it cannot does the conversation go on in a new backend session with a handoff.
   * `failed`: the backend refused the context; else it is renewed before the turn's first prompt.
   */
  private async recover(turn: Turn, error: unknown, failed = true): Promise<void> {
    if (this.current !== turn || turn.recovering) return;
    turn.recovering = true;
    this.offered = undefined;
    this.finishRun({ stopReason: "error", failure: error });
    turn.refusalChunks = [];
    turn.started = false;
    if (failed) turn.recoveryAttempts = (turn.recoveryAttempts ?? 0) + 1;
    const used = this.context.used;
    // This is a conservative renewal policy from observed rejection, not a discovered API capacity.
    const renewAt = failed && used && used > 8192 ? Math.floor(used * 0.7) : this.rec.contextRenewAt;
    this.save({ contextRenewAt: renewAt, contextRecovery: { messageId: turn.first.messageId, attempts: turn.recoveryAttempts ?? 0 } });
    this.hub.log(`${this.agentId}/${this.id}: recovering context (${turn.recoveryAttempts ?? 0}); ${errorMessage(error)}`);
    const compacted = !turn.compactTried && this.binding.mayCompact() && await this.binding.compact(turn);
    if (this.current !== turn) return;
    try {
      if (compacted) {
        this.save({ compact: undefined });
        this.turnChanged();
      } else await this.renewForRecovery(turn);
      if (this.current !== turn) return;
      turn.recovering = false;
      if (turn.stopped) return this.end({ stopReason: "cancelled" });
      this.giveAgain(turn);
    } catch (failure) {
      if (this.current !== turn) return;
      turn.recovering = false;
      this.end({ stopReason: "error", failure });
    }
  }

  /** The conversation goes on in a new backend session, bound within 30 seconds. */
  private async renewForRecovery(turn: Turn): Promise<void> {
    this.binding.release("recovering", { renew: true, compact: undefined });
    this.turnChanged();
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.binding.ensure(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            if (this.current === turn) this.hub.backends.stop(this.agentId);
            reject(new Error("Context recovery timed out while opening the backend."));
          }, 30_000);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * The turn's input, given again after recovery. Existing receipts stay valid; only the new backend's insertion is
   * reset. Keep original order and tasks.
   */
  private giveAgain(turn: Turn): void {
    for (const input of [...turn.inputs]) {
      const given = input.item && this.kernel.submission(input.item);
      if (isVeto(given)) { this.removeInput(input); this.discard(input, new Error(given.veto), "refused"); continue; }
      if (given) input.content = given;
      input.in = false;
      input.batch = undefined;
    }
    if (!turn.inputs.length) return this.end({ stopReason: "cancelled" });
    turn.inserted = false;
    turn.started = true;
    turn.runEnd = undefined;
    this.runs.forgetLast();
    turn.held = [];
    this.send([...turn.inputs]);
  }

  // ---- the user's stop ----------------------------------------------------

  /**
   * The user's stop is committed (Delivery.userStop): what the session holds of the stopped work goes, and the backend
   * is cancelled last. The turn ends at the backend's idle, or after 10 seconds without one.
   */
  cancelUserWork(): void {
    this.hub.requests.cancel(this, "turn");
    for (const input of this.queue.splice(0)) this.discard(input);
    const turn = this.current;
    if (!turn || turn.stopped) return;
    turn.stopped = true;
    this.hub.hooks.emit("acp.turn_changed", { agentId: this.agentId, sessionId: this.id });
    for (const input of turn.inputs.filter((i) => !i.in && !i.batch)) {
      this.removeInput(input);
      this.discard(input);
    }
    if (!turn.started) return this.end({ stopReason: "cancelled" });
    this.stopTimer = setTimeout(() => this.stopTimedOut(turn), 10_000);
    this.binding.backend?.cancel(this.rec.backendSessionId!);
    this.endIfOver(turn, true);
  }

  /** The backend did not answer the stop: its process is closed, and the next turn continues in a new backend session. */
  private stopTimedOut(turn: Turn): void {
    if (this.current !== turn) return;
    this.hub.log(`${this.agentId}/${this.id}: user stop timed out; closing the old backend`);
    // Close the transport before a new turn can bind: old replies and tools must not reach new work.
    this.binding.backend?.stop();
    this.binding.retire("stop_timed_out");
    this.save({ backendSessionId: undefined, renew: "stopped" });
    this.end({ stopReason: "cancelled" });
  }
}
