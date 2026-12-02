/**
 * A live session: one conversation of one agent, and the engine that runs its turns over ACP v2.
 *
 * Input from the user becomes a *turn*, or goes into the one that runs. A backend execution (run) is bounded by ACP
 * running/idle; it may have no turn owner, or be claimed by a turn when its input is inserted. One prompt batch at a
 * time awaits insertion; later input joins its turn at once but is sent only after that batch's receipt.
 *
 * Every input has a receipt: inserted (the `session/prompt` response, or a correlated backend echo), or never in this
 * turn: refused, or withdrawn by a stop. A user stop discards the unread input (docs/TURN-LIFECYCLE.md 3). The session
 * decides nothing about tasks: it reports inputs and turn ends to the kernel through `SessionLedger`.
 *
 * Its parts: binding (backend process and session), context (budget.ts), runs, background (tool calls, terminals,
 * background list), feed (transcript, clients, composer controls).
 */
import { Question, ConversationEvent, OriginExt, RunExt, TurnExt, InsertionTrace, RpcError, CONNECTION_CLOSED, failure, errorMessage, isStateUpdate, isTerminal } from "@xsb/protocol";
import type { BackendRun, ContentBlock, DeliveredAs, DiscardReason, ElicitationResponse, ExecutionSource, FormElicitationRequest, McpServer, MessageDelivery, OriginMeta, PermissionRequest, PermissionResponse, SessionUpdate, StopReason, ToolContextState, TurnWindow } from "@xsb/protocol";
import type { Client } from "./acp-server.ts";
import type { Backend } from "./backend.ts";
import { BackgroundWork } from "./background.ts";
import { BackendBinding } from "./binding.ts";
import { ContextBudget, type ComposedPrompt } from "./budget.ts";
import { contentTokens, contextOverflow } from "./context.ts";
import { SessionFeed } from "./feed.ts";
import type { Hub } from "./hub.ts";
import { isVeto } from "./hooks.ts";
import type { About, SessionLedger } from "./kernel.ts";
import { conversationTitle, isXsbText } from "./prompts.ts";
import { RunTracker } from "./runs.ts";
import type { InsertionWindow } from "./runs.ts";
import type { MailItem, SessionRec } from "./state.ts";
import { sessionStream } from "./state.ts";
import { TRANSCRIPT, taskRecord } from "./transcript.ts";
import type { Deferred } from "./util.ts";
import { deferred, newId } from "./util.ts";

export type SessionDecide = {
  /** Policy for backend execution with no turn owner, before its start is appended; it never creates a turn or task. */
  "acp.pre_unowned_run": { agentId: string; sessionId: string; run: BackendRun; action: "show" | "stop" };
};

type TurnRequest = {
  origin: OriginMeta;
  prompt: ContentBlock[];
  item?: MailItem;
  /** It is not sent its own message back unless it asked to be (`Client.echo`). */
  from?: Client;
};

/** Inputs given to the backend together as one prompt. */
export type PromptBatch = {
  inputs: Input[];
  /** Standing instructions and handoffs it carried: spent once it is in, owed again if not (`ContextBudget.restore`). */
  prefaces: string[];
  handoffRef?: string;
  backendSessionId: string;
  /** The execution it went into, even if its receipt follows that execution's idle. */
  runId?: string;
  backendMessageId?: string;
};

/** One message of input on its way into the conversation. */
export type Input = Omit<TurnRequest, "prompt"> & {
  messageId: string;
  /** The prompt the kernel made of the message (`message.pre_submit`). */
  content: ContentBlock[];
  /** None while the hub holds it. */
  batch?: PromptBatch;
  /** It is in the bound backend session's conversation; context recovery gives it again to a new one. */
  in?: boolean;
  /** Its receipt, published once; context recovery keeps it. */
  outcome?: "inserted" | "discarded";
  inserted: Deferred<void>;
  deliveredAs?: DeliveredAs;
  withdrawing?: boolean;
  deliveryShown?: string;
};
const inputOf = ({ prompt, ...req }: TurnRequest): Input => {
  const messageId = req.origin.messageId ?? newId("m");
  return { ...req, messageId, origin: { ...req.origin, messageId }, content: prompt, inserted: deferred<void>() };
};
/** Given to the backend, and not answered yet. */
const unanswered = (input: Input): boolean => !!input.batch && !input.in;

export type TurnEnd = { stopReason: StopReason; failure?: unknown };

export type Turn = {
  id: string;
  migration?: { ref: string; batch: PromptBatch; normalEnd?: string };
  first: Input;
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
  /** A native compaction this turn asked for, before giving its input. */
  compacting?: { compacted: boolean; idle: Deferred<boolean> };
  /** A further refusal goes on in a new backend session. */
  compactTried?: boolean;
  /** Refusal text is shown only if recovery cannot continue, instead of flashing a terminal error on success. */
  refusalChunks?: SessionUpdate[];
  /** The user stopped it: the turn takes no input, tools or answers, and waits for the backend's idle. */
  stopped?: boolean;
  done: Deferred<TurnEnd>;
};

/** Whose a backend's request for the user is: the binding's, and of it the turn's, or else work outside turns. */
export type RequestScope = { bridgeToken: string; backendSessionId: string; turnId?: string; toolCallId?: string };

/** Backend updates the hub does not pass on: it reports input and the state of its turns itself. */
const HUB_REPORTED = new Set(["user_message", "user_message_chunk", "state_update"]);

const agentText = (update: SessionUpdate): string | undefined =>
  update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text" ? update.content.text :
  update.sessionUpdate === "agent_message" && Array.isArray(update.content) ? update.content.map((b: ContentBlock) => b.type === "text" ? b.text ?? "" : "").join("") : "";

/** Why an input the model never saw was discarded, from the error that kept it out; `stopped`: its turn was stopped. */
export const discardReason = (why: unknown, stopped = false): DiscardReason => {
  const kind = (why as RpcError | undefined)?.data && typeof (why as RpcError).data === "object" ? ((why as RpcError).data as { errorKind?: string }).errorKind : undefined;
  return stopped || !why || (why instanceof RpcError && why.code === RpcError.CANCELLED) ? "stopped"
    : kind === "execution_uncertain" ? "uncertain" : kind === "input_too_large" ? "too_large" : "failed";
};

export class LiveSession {
  readonly id: string;
  readonly agentId: string;
  /** Its stream: everything that happens in it. */
  readonly stream: string;
  /** What this session's tool bridge presents to the hub. */
  bridgeToken = newId("tok");
  readonly clients = new Set<Client>();
  /** MCP servers the creating client asked for, next to the hub's own. */
  clientMcp: McpServer[] = [];
  current?: Turn;
  readonly hub: Hub;
  readonly feed: SessionFeed;
  readonly binding: BackendBinding;
  readonly context: ContextBudget;
  readonly runs: RunTracker;
  readonly background: BackgroundWork;

  private kernel: SessionLedger;
  /** Input waiting for a turn of its own. */
  private queue: Input[] = [];
  /** The prompt that awaits its receipt: later input waits for it. */
  private offered?: PromptBatch;
  private turnWindows: TurnWindow[] = [];
  private stopTimer?: NodeJS.Timeout;

  constructor(hub: Hub, rec: SessionRec) {
    this.hub = hub;
    this.kernel = hub.kernel;
    this.id = rec.id;
    this.agentId = rec.agentId;
    this.stream = sessionStream(rec.id);
    this.last = rec;
    this.clientMcp = rec.clientMcp ?? [];
    this.feed = new SessionFeed(this);
    this.binding = new BackendBinding(this);
    this.context = new ContextBudget(this);
    this.runs = new RunTracker(this);
    this.background = new BackgroundWork(this);
  }

  /** Its record, as its stream and the project's have it now (inside a transaction, with what that has said). */
  get rec(): SessionRec {
    // A purged session's late callbacks read what it was last.
    return this.last = this.hub.state.session(this.id) ?? this.last;
  }
  private last: SessionRec;
  get busy(): boolean { return !!this.current || this.queue.length > 0; }
  get hasExecution(): boolean { return this.busy || !!this.runs.current || !!this.background.list.length; }

  source(turnId: string | null = this.current?.id ?? null): ExecutionSource {
    return { agentId: this.agentId, sessionId: this.id, turnId,
      backendSessionId: this.rec.backendSessionId, contextEpoch: this.rec.contextEpoch ?? 0 };
  }

  /** Record a fact of this session (docs/STORAGE.md, appendix). */
  note(type: string, data: Record<string, unknown> = {}): void {
    this.hub.state.commit(this.stream, [{ type, data }]);
  }

  /** Tell observers a fact of this process that the stream does not keep (`live.*`, docs/HUB-LIFECYCLE-HOOKS.md). */
  signal(type: string, data: Record<string, unknown> = {}): void {
    this.hub.state.publish(this.stream, { type, data });
  }

  /** Its current turn, or whether that accepts tools, may have changed: what tools are told (`toolContext`). */
  toolsChanged(): void {
    const { turnId, active } = this.toolContext();
    this.signal("live.turn.changed", { turnId, active });
  }

  /** The user sends a new message: suggestions and synchronous questions give way, and the first one titles the conversation. */
  prompted(prompt: ContentBlock[]): void {
    this.feed.clearSuggestions();
    this.hub.requests.cancel(this, "questions");
    const first = !this.rec.title && prompt.find((b) => b.type === "text")?.text?.trim();
    const title = first ? conversationTitle(first) : "";
    if (title) this.note("xsb.title.set", { title });
    this.hub.agentChanged(this.agentId);
  }

  /** Stop one listed background item the backend can cancel; one already over just leaves the client's list. */
  async cancelBackground(type: string, id: string): Promise<void> {
    const backend = this.binding.backend;
    const item = this.background.items(!!backend).find(i => i.type === type && i.id === id);
    if (!item) return this.feed.controlsChanged();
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

  /** A backend session is being bound: nothing of the one before answers, asks or runs on here. */
  leaveBinding(): void {
    this.hub.requests.cancel(this, "binding");
    this.background.close();
    this.feed.resetSuggestions();
    this.forgetRuns();
  }

  /** The user clears the context: the next turn starts a backend session given nothing of the conversation so far. */
  clear(): void {
    if (this.busy) throw failure("session_busy", { agent: this.agentId });
    this.forgetRuns();
    this.binding.release("cleared", undefined, { kind: "cleared", handoff: false });
    this.feed.dropPlans();
  }

  /** The backend process is gone; the next turn binds to a new one. A turn it was running fails. */
  onBackendGone(backend: Backend, reason: string): void {
    if (this.binding.backend !== backend) return;
    this.hub.requests.cancel(this, "binding");
    this.hub.revokePublications(this.id);
    this.feed.resetSuggestions();
    this.binding.detach(reason);
    this.finishRun({ stopReason: "error", failure: new Error(`the agent program ${reason}`) });
    if (this.current?.started) this.end({ stopReason: "error", failure: new Error(`the agent program ${reason}`) });
  }

  /** Past its context limit the conversation is compacted by the backend, or goes on in a new backend session next turn. */
  private renewIfLong(error?: unknown): void {
    const reason = this.context.overLimit(error);
    if (!reason) return;
    if (this.binding.canCompact()) {
      this.hub.log(`${this.agentId}/${this.id}: ${reason}. The backend compacts it before the next input.`);
      return void this.note("xsb.context.compact_due");
    }
    this.hub.log(`${this.agentId}/${this.id}: ${reason}. The next turn starts a new backend session.`);
    this.binding.release("renewed", true);
  }

  toolContext(): ToolContextState {
    return { agentId: this.agentId, sessionId: this.id, turnId: this.current?.id ?? null, active: !!this.current && this.acceptsTools, turns: this.turnWindows.map((t) => ({ ...t })) };
  }

  get acceptsTools(): boolean {
    const ownedExecution = this.runs.current ? this.runs.current.turnId === this.current?.id : !this.current || !this.runs.last;
    return !this.current?.stopped && !this.current?.recovering && ownedExecution;
  }

  /**
   * Whose a backend request for the user is. The running turn's foreground work asks for that turn. A listed
   * background item, or a run no turn owns, asks for the binding: the request outlives turns and stops. A request of
   * stopped or stale foreground work has nobody to ask.
   */
  requestScope(backendSessionId: string, target: string | undefined, toolCallId: unknown, signal?: AbortSignal): RequestScope | undefined {
    if (signal?.aborted || backendSessionId !== this.rec.backendSessionId) return;
    const turn = this.current;
    const id = typeof toolCallId === "string" ? toolCallId : undefined;
    const background = { bridgeToken: this.bridgeToken, backendSessionId, ...(id !== undefined ? { toolCallId: id } : {}) };
    if (id !== undefined && this.background.holds(id)) return background;
    // A tool call announced in a run of another turn is that turn's: once it has ended or been stopped, nobody asks.
    const ranIn = id !== undefined ? this.background.turnOf(id) : undefined;
    if (ranIn && ranIn !== turn?.id || target && target !== turn?.id) return;
    if (!turn || this.runs.current?.turnId !== turn.id) return background;
    if (turn.started && this.acceptsTools) return { bridgeToken: this.bridgeToken, backendSessionId, turnId: turn.id };
  }

  /** Whether an answer may still reach the backend; one that `lingers` (async) also after its turn's normal end. */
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
    this.note("xsb.turn.executed", { messageId: turn.first.messageId });
  }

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
    if (turn && this.withheld(turn, update, earlier)) return;
    this.background.follow(update, this.runs.current);
    switch (update.sessionUpdate) {
      case "user_message":
      case "user_message_chunk": {
        // The echo records the native insertion position; it acknowledges input only with an explicit Hub message id.
        const id = String(update.messageId ?? "");
        const awaiting = turn ? turn.inputs.filter(unanswered) : [];
        const window = this.runs.echo(id, awaiting.length > 0);
        const input = origin?.messageId ? awaiting.find(i => i.messageId === origin.messageId) : undefined;
        if (input) this.batchInserted(input.batch!, window, id);
        break;
      }
      case "state_update":
        if (Array.isArray(update.background)) this.background.snapshot(update.background);
        if (update.state === "running" || update.state === "requires_action") {
          if (!this.runs.current) this.startRun();
          if (turn && this.runs.current?.turnId === turn.id && !turn.stopped && this.feed.state !== update.state) this.feed.showState(update.state);
        } else if (update.state === "idle") {
          const stopReason = update.stopReason ?? "end_turn";
          const run = this.runs.current;
          if (turn?.migration && run && run.turnId === turn.id && run.id === turn.migration.batch.runId && update.stopReason === "end_turn" && !update.error)
            turn.migration.normalEnd = run.id;
          this.finishRun({ stopReason, ...(stopReason === "error" ? { failure: new RpcError(update.error?.code ?? -32603, update.error?.message ?? "the agent failed", update.error?.data) } : {}) }, update._meta?.["_claude/origin"]);
          if (turn) this.completeMigration(turn);
          if (this.current) this.endIfOver(this.current);
        }
        break;
      case "session_info_update": {
        update = this.feed.legacySuggestions(update);
        const title = typeof update.title === "string" ? conversationTitle(update.title) : "";
        if (!this.rec.titleEdited && title && title !== this.rec.title && !isXsbText(title)) {
          this.note("xsb.title.set", { title });
          // Native generators may publish after idle, when no further state change will refresh the client.
          this.hub.agentChanged(this.agentId);
        }
        break;
      }
      case "available_commands_update":
        this.binding.commandsChanged(update.availableCommands ?? []);
        this.feed.controlsChanged();
        break;
      case "prompt_suggestions_update":
        // Ephemeral, and not recorded: history replay must not restore stale drafts.
        return this.feed.suggested(update);
      case "config_option_update":
        if (Array.isArray(update.configOptions)) {
          this.binding.setup.configOptions = update.configOptions;
          this.feed.controlsChanged();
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
        this.feed.controlsChanged();
        break;
    }
    // Attributed to its run by the hub, never trusted from backend metadata.
    const run = this.runs.of(work);
    const attributed = { ...update, _meta: { ...update._meta } };
    delete attributed._meta[InsertionTrace.key];
    if (run) attributed._meta[RunExt.key] = { ...run };
    else delete attributed._meta[RunExt.key];
    if (!HUB_REPORTED.has(update.sessionUpdate)) this.feed.emit(attributed);
  }

  /**
   * Output during compaction or recovery is not the turn's; a context refusal in the model's words is shown only if
   * the turn cannot recover. Output and tools of its own execution mean its input is not given again.
   */
  private withheld(turn: Turn, update: SessionUpdate, earlier: boolean): boolean {
    if (!earlier && turn.compacting) {
      // Of the backend's own `/compact` turn only the compaction and the usage after it count; its idle ends it.
      if (isStateUpdate(update) && update.state === "idle") turn.compacting.idle.resolve(update.stopReason !== "error");
      return update.sessionUpdate !== "compaction_update" && update.sessionUpdate !== "usage_update";
    }
    if (!earlier && turn.recovering) return true;
    const executes = this.runs.current ? this.runs.current.turnId === turn.id : !this.runs.last && turn.started;
    if (!executes || turn.runEnd) return false;
    const said = agentText(update);
    if (said?.trim() && contextOverflow(said) && !turn.executed) {
      (turn.refusalChunks ??= []).push(update);
      return true;
    }
    if (!earlier && (["tool_call", "tool_call_update", "agent_message", "agent_thought_chunk"].includes(update.sessionUpdate) ||
      update.sessionUpdate === "agent_message_chunk" && said?.trim())) this.observeExecution();
    return false;
  }

  /** A new execution is the turn's if its prompt is out or in; else no turn's until an insertion claims it (docs/TURN-LIFECYCLE.md 4). */
  private startRun(): void {
    const turn = this.current;
    // running is execution evidence, not an insertion receipt. A submitted first prompt can precede its receipt.
    const pendingNext = turn?.inputs.find(i => unanswered(i) && !i.batch!.runId);
    const request = turn?.runEnd ? pendingNext : turn && !turn.inserted ? turn.first : undefined;
    // Codex may start a run for an async answer just as another turn offers its first prompt: only a real insertion
    // can give that execution to the new turn.
    const submitted = turn?.inputs.some(i => i.batch);
    const owned = turn?.started && (!turn.runEnd || pendingNext) && (turn.inserted || !this.runs.awaitingReply && submitted);
    const run = this.runs.open(owned ? turn!.id : null, !submitted);
    if (owned) {
      turn!.runEnd = undefined;
      if (turn!.migration) turn!.migration.batch.runId ??= run.id;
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
    this.runs.close(end, origin);
    if (this.current?.id === run.turnId) this.current.runEnd = end;
  }

  private forgetRuns(): void {
    this.finishRun({ stopReason: "cancelled" });
    this.runs.reset();
  }

  /** The insertion of a message this session holds, to wait on. */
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
    return !input.withdrawing && !!item && this.hub.state.mail.has(item.id) && (!task || !isTerminal(task.status));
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

  /** Record that the model never saw this input, and `why`. */
  private discard(input: Input, why?: unknown, reason?: DiscardReason): void {
    if (input.outcome === "inserted") return; // A failed replacement context cannot invalidate the original insertion receipt.
    if (input.outcome === "discarded") return void this.receipt(input, false, why);
    reason ??= discardReason(why, !!this.current?.stopped);
    const detail = why && reason !== "stopped" ? errorMessage(why) : undefined;
    this.hub.state.atomic(() => {
      this.feed.discarded(input, reason, detail);
      this.receipt(input, false, why);
    });
  }

  /** An input is in the conversation, or never will be: the kernel, the transcript and its sender learn which. */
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

  private about(input: Input): About {
    return { agentId: this.agentId, sessionId: this.id, ...(input.origin.taskId ? { taskId: input.origin.taskId } : {}) };
  }

  private removeInput(input: Input): void {
    const turn = this.current;
    if (!turn) return;
    turn.inputs = turn.inputs.filter((i) => i !== input);
    turn.held = turn.held.filter((i) => i !== input);
  }

  /** Queue input as a turn of its own, after what waits. */
  enqueue(req: TurnRequest): Input {
    const input = inputOf(req);
    this.queue.push(input);
    this.publishQueue();
    this.pump();
    return input;
  }

  /** Put input into the running turn (docs/DESIGN.md 3.1); undefined when none runs, or it is stopped. */
  steer(req: TurnRequest): Input | undefined {
    const turn = this.current;
    // Joining the logical turn grants no execution permission to an unowned run; input joins also while the first
    // prompt waits for insertion, or the context recovers.
    if (!turn || turn.stopped) return undefined;
    this.feed.clearSuggestions(true);
    const input = inputOf({ ...req, origin: { ...req.origin, steered: true } });
    turn.inputs.push(input);
    if (turn.started && turn.inserted) this.send([input]);
    else { turn.held.push(input); this.deliveryView(input, "waiting"); }
    return input;
  }

  pump(): void {
    // While the hub stops, nothing starts: the next start settles what waits (Kernel.restart).
    if (this.current || this.hub.stopping || this.queue[0]?.withdrawing) return;
    while (this.queue[0]?.item && this.kernel.settled(this.queue[0].item)) this.discard(this.queue.shift()!);
    if (!this.queue.length) return;
    void this.run(this.queue.shift()!);
  }

  /** `started`: the inputs are the backend's already, or about to be. */
  private begin(inputs: Input[], started: boolean): Turn {
    const first = inputs[0];
    const turn: Turn = { id: newId("turn"), first, inputs, held: [], inserted: false, started, done: deferred(),
      recoveryAttempts: this.rec.contextRecovery?.messageId === first.messageId ? this.rec.contextRecovery.attempts : 0 };
    this.current = turn;
    this.note("xsb.turn.started", { turnId: turn.id, ...(first.origin.taskId && { taskId: first.origin.taskId }) });
    this.turnChanged();
    this.publishQueue();
    this.hub.agentChanged(this.agentId);
    this.feed.showState("running");
    return turn;
  }

  private async run(first: Input): Promise<void> {
    // A new turn must never receive an answer addressed to an earlier turn's question; background questions stay open.
    this.hub.requests.cancel(this, "turn");
    this.feed.clearSuggestions(true);
    const turn = this.begin([first], false);
    if (this.rec.contextExecution?.messageId === first.messageId) {
      if (this.hub.state.ledger.get(first.messageId)?.state === "inserted") first.outcome = "inserted";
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

  /** A synchronous control transaction can revoke an input after a steer: the prompt is sent against the committed state. */
  private send(inputs: Input[]): void {
    const turn = this.current!;
    this.hub.state.afterCommit(() => {
      if (this.current === turn && !turn.stopped) this.submit(turn, inputs);
    });
  }

  /** Input waits while a prompt awaits its receipt; a turn's first prompt waits for a due compaction or renewal. */
  private submit(turn: Turn, inputs: Input[]): void {
    inputs = inputs.filter(i => turn.inputs.includes(i));
    if (!inputs.length) {
      if (!turn.inputs.length && !turn.inserted) this.end({ stopReason: "cancelled" });
      return;
    }
    const commandOnly = this.rec.migrationPending && /^\s*\//.test(turn.first.content.find(block => block.type === "text")?.text ?? "");
    inputs = inputs.filter(input => {
      if (!this.offered && (!commandOnly || input === turn.first)) return true;
      if (!turn.held.includes(input)) turn.held.push(input);
      this.deliveryView(input, "waiting");
      return false;
    });
    if (!inputs.length) return;
    const backend = this.binding.backend;
    if (!backend) return this.end({ stopReason: "error", failure: new Error("the agent program is gone") });
    for (const input of inputs) this.deliveryView(input, "sending");
    const migrationRef = inputs.includes(turn.first) && !turn.migration ? this.rec.migrationPending : undefined;
    let composed: ComposedPrompt;
    try {
      composed = commandOnly ? { content: turn.first.content, tokens: contentTokens(turn.first.content), prefaceCount: 0 } :
        this.context.compose(inputs, !!backend.caps.image, migrationRef);
    }
    catch (failure) { return this.end({ stopReason: "error", failure }); }
    const { tokens } = composed;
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
    this.prompt(turn, inputs, composed, backend);
  }

  private prompt(turn: Turn, inputs: Input[], composed: ComposedPrompt, backend: Backend): void {
    const { content, migrationRef } = composed;
    const sessionId = this.rec.backendSessionId!;
    const batch: PromptBatch = { inputs, prefaces: this.context.take(composed), backendSessionId: sessionId };
    if (migrationRef) turn.migration = { ref: migrationRef, batch };
    batch.handoffRef = this.context.carriedHandoff(batch.prefaces);
    for (const input of inputs) {
      input.batch = batch;
      input.origin = { ...input.origin, turnId: turn.id };
    }
    // The tasks are the executor's before tools or output can arrive.
    this.kernel.given(inputs.map(input => ({ messageId: input.messageId, about: this.about(input) })), sessionId, inputs[0].messageId);
    this.offered = batch;
    this.runs.windows.clear();
    const given = this.current === turn && !turn.stopped && !this.hub.stopping
      ? backend.prompt(sessionId, content, { ...inputs[0].origin, turnId: turn.id },
        migrationRef ? batch.prefaces.length + 1 : 0)
      : Promise.reject(RpcError.cancelled());
    const bound = () => this.binding.backend === backend && this.rec.backendSessionId === sessionId;
    given.then(
      (messageId) => {
        if (bound()) this.batchInserted(batch, this.offered === batch ? this.runs.windows.get(messageId) : undefined, messageId);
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

  /** A prompt got into the conversation, shown in `window`'s run: what the hub held until then goes now, each on its own. */
  private batchInserted(batch: PromptBatch, window?: InsertionWindow, backendMessageId?: string): void {
    const turn = this.current;
    if (!turn || !batch.inputs.every((i) => turn.inputs.includes(i) && unanswered(i))) {
      // In already, or its turn moved on: a late receipt settles only input recorded as of uncertain insertion.
      this.hub.state.atomic(() => {
        for (const input of batch.inputs) if (input.outcome !== "inserted" && batch.backendSessionId === this.rec.backendSessionId &&
          this.hub.state.ledger.get(input.messageId)?.state === "insertion_uncertain") {
          batch.backendMessageId = backendMessageId;
          input.in = true;
          this.receipt(input, true);
        }
      });
      return;
    }
    batch.runId = window ? window.runId : this.runs.current?.id ?? batch.runId;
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
    this.hub.state.atomic(() => {
      if (this.runs.current?.turnId === null && !turn.runEnd && !turn.stopped) this.runs.claim(turn.id);
      if (batch.handoffRef && this.rec.contextHandoffPending === batch.handoffRef) this.note("xsb.context.handoff_given", { ref: batch.handoffRef });
      for (const input of batch.inputs) {
        input.in = true;
        this.receipt(input, true);
      }
      this.completeMigration(turn);
    });
    if (this.current !== turn) return;
    if (this.offered === batch) {
      this.offered = undefined;
      this.runs.windows.clear();
    }
    for (const input of turn.held.splice(0)) this.send([input]);
    this.publishQueue();
    this.endIfOver(turn);
  }

  private completeMigration(turn: Turn): void {
    const attempt = turn.migration;
    if (!attempt?.normalEnd || attempt.batch.runId !== attempt.normalEnd || !attempt.batch.inputs[0].in ||
        this.current !== turn || turn.stopped || turn.recovering || this.hub.stopping ||
        attempt.batch.backendSessionId !== this.rec.backendSessionId || attempt.ref !== this.rec.migrationPending) return;
    this.note("xsb.context.handoff_completed", { ref: attempt.ref, turnId: turn.id, runId: attempt.normalEnd, messageId: attempt.batch.inputs[0].messageId });
  }

  /**
   * Not taken (-32800), the inputs are unsent again: a stop discards them, else the next turn gives them. Refused
   * otherwise, they are discarded with why, and a turn with nothing in the conversation fails.
   */
  private batchRefused(batch: PromptBatch, e: unknown): void {
    const turn = this.current;
    if (!turn || !batch.inputs.every((i) => turn.inputs.includes(i) && unanswered(i))) return;
    if (turn.migration?.batch === batch) turn.migration = undefined;
    if (e instanceof RpcError && e.code === RpcError.CANCELLED) {
      this.hub.state.atomic(() => {
        this.kernel.declined(batch.inputs.map((i) => i.messageId));
        this.context.restore(batch);
        for (const input of batch.inputs) {
          input.batch = undefined;
          if (turn.stopped) { this.removeInput(input); this.discard(input); }
        }
      });
      return this.endIfOver(turn, true);
    }
    if (e instanceof RpcError && e.code === CONNECTION_CLOSED) return this.end({ stopReason: "error", failure: new RpcError(CONNECTION_CLOSED,
      "The connection ended before insertion could be confirmed. The original input was preserved; verify the outcome before continuing.", { errorKind: "execution_uncertain" }) });
    if (contextOverflow(e) && this.canRecover(turn)) return void this.recover(turn, e);
    this.context.restore(batch);
    this.hub.state.atomic(() => {
      for (const input of batch.inputs) {
        this.removeInput(input);
        this.discard(input, e);
      }
    });
    if (!turn.inserted) this.end({ stopReason: "error", failure: e });
  }

  /**
   * A turn is over at the end of its own execution, or once stopped at the backend's idle, and only when every input it
   * gave has its receipt, unless that execution failed. `withdrawn`: with nothing in or on its way, it is over at once.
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
    clearTimeout(this.stopTimer);
    this.stopTimer = undefined;
    this.offered = undefined;
    this.publishQueue();
    this.turnChanged();
    // A stop keeps the backend process: `session/cancel` ends only foreground work. A failure ends without that idle,
    // and the backend may still run input it did not answer, indistinguishable from the next turn's: it is fenced.
    if (end.failure && unsure && this.binding.backend) {
      this.binding.backend.cancel(this.rec.backendSessionId!);
      this.binding.retire("failed", this.rec.backendSessionId);
    }
    this.context.persist();
    this.report(turn, end, inserted, next.length > 0);
    this.feed.showState("idle", end);
    turn.done.resolve(end);
    if (next.length && !this.hub.stopping) {
      // Input the ended work did not take is the next turn: the backend runs what it holds next, the rest is given again.
      this.begin(next, true);
      for (const input of next) if (!input.batch) this.send([input]);
      return;
    }
    this.renewIfLong(end.failure);
    this.pump();
  }

  /**
   * An ending turn's inputs not in the conversation are the next turn's (returned); stopped or failed, none is given
   * again (docs/TURN-LIFECYCLE.md 5). While the hub stops, what never reached the backend stays for the next start.
   */
  private settleInputs(turn: Turn, end: TurnEnd): Input[] {
    const out = turn.inputs.filter((i) => !i.in);
    // A prompt the turn ends without having in the conversation took prefaces along: they are owed still.
    const unsent = out.find((i) => i.batch);
    if (unsent) this.context.restore(unsent.batch!);
    if (!turn.stopped && !end.failure) return out;
    if (turn.started || !this.hub.stopping) this.hub.state.atomic(() => {
      for (const input of out) {
        if (input.batch) this.discard(input, new RpcError(-32603, "Sending was interrupted before confirmation.", { errorKind: "execution_uncertain" }), "uncertain");
        else this.discard(input, end.failure);
      }
    });
    return [];
  }

  /** While the hub stops, nothing is acknowledged: the next start settles the turn's input. */
  private report(turn: Turn, end: TurnEnd, inserted: string[], continues: boolean): void {
    if (this.hub.stopping) return;
    const failure = end.failure ? errorMessage(end.failure) : undefined;
    if (failure) this.hub.log(`${this.agentId}/${this.id}: turn failed: ${failure}`);
    // The task of its latest input that has one.
    const taskId = (turn.inputs.findLast((i) => i.origin.taskId) ?? turn.first).origin.taskId;
    this.hub.state.atomic(() => {
      // The prompt that started it may have been answered long ago: the failure goes where the user sees it.
      if (failure) this.feed.record({ type: "xsb.turn.failed", data: { turnId: turn.id, message: failure, data: (end.failure as RpcError).data } });
      this.note("xsb.turn.ended", { turnId: turn.id, stopReason: end.stopReason, ...(failure && { failure }) });
      this.kernel.turnEnded({ taskId, stopReason: end.stopReason, failure, inserted, continues },
        () => taskRecord(this.hub.state.view(this.stream, TRANSCRIPT).records, taskId!));
      this.hub.state.afterCommit(() => this.hub.agentChanged(this.agentId));
    });
  }

  private turnChanged(): void {
    const time = Date.now();
    const last = this.turnWindows.at(-1);
    if (last && last.endedAt === undefined) last.endedAt = time;
    if (this.current) this.turnWindows.push({ id: this.current.id, startedAt: time });
    if (this.turnWindows.length > 128) this.turnWindows.shift();
    this.toolsChanged();
  }

  /** Only an explicit refusal with no observed output/tools may replay. */
  private canRecover(turn: Turn): boolean {
    return !turn.stopped && !turn.recovering && !turn.executed && !this.hub.stopping &&
      (turn.recoveryAttempts ?? 0) < this.hub.limits(this.agentId).contextRecoveryAttempts;
  }

  /**
   * Give the turn's input again on a context that fits: natively compacted, else in a new backend session with a
   * handoff. `failed`: the backend refused the context; else it is renewed before the turn's first prompt.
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
    // A conservative renewal policy from observed rejection, not a discovered API capacity.
    const renewAt = failed && used && used > 8192 ? Math.floor(used * 0.7) : this.rec.contextRenewAt;
    this.note("xsb.context.recovering", { messageId: turn.first.messageId, attempts: turn.recoveryAttempts ?? 0, ...(renewAt !== undefined && { renewAt }) });
    this.hub.log(`${this.agentId}/${this.id}: recovering context (${turn.recoveryAttempts ?? 0}); ${errorMessage(error)}`);
    const compacted = !turn.compactTried && this.binding.canCompact(true) && await this.binding.compact(turn);
    if (this.current !== turn) return;
    try {
      if (compacted) {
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

  private async renewForRecovery(turn: Turn): Promise<void> {
    this.binding.release("recovering", true);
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
      clearTimeout(timer);
    }
  }

  /** The turn's input, given again after recovery, in order. Existing receipts stay valid. */
  private giveAgain(turn: Turn): void {
    for (const input of [...turn.inputs]) {
      const given = input.item && this.kernel.submission(input.item, true);
      if (isVeto(given)) { this.removeInput(input); this.discard(input, new Error(given.veto), "refused"); continue; }
      if (given) input.content = given;
      input.in = false;
      input.batch = undefined;
    }
    if (!turn.inputs.length) return this.end({ stopReason: "cancelled" });
    turn.inserted = false;
    turn.migration = undefined;
    turn.started = true;
    turn.runEnd = undefined;
    this.runs.last = undefined;
    turn.held = [];
    this.send([...turn.inputs]);
  }

  /** After the stop is committed (Delivery.userStop); the turn ends at the backend's idle, or after 10 seconds. */
  cancelUserWork(): void {
    this.hub.requests.cancel(this, "turn");
    for (const input of this.queue.splice(0)) this.discard(input);
    const turn = this.current;
    if (!turn || turn.stopped) return;
    turn.stopped = true;
    this.toolsChanged();
    for (const input of turn.inputs.filter((i) => !i.in && !i.batch)) {
      this.removeInput(input);
      this.discard(input);
    }
    if (!turn.started) return this.end({ stopReason: "cancelled" });
    this.stopTimer = setTimeout(() => this.stopTimedOut(turn), 10_000);
    this.binding.backend?.cancel(this.rec.backendSessionId!);
    this.endIfOver(turn, true);
  }

  /** The backend did not answer the stop: its process is closed; the next turn continues in a new backend session. */
  private stopTimedOut(turn: Turn): void {
    if (this.current !== turn) return;
    this.hub.log(`${this.agentId}/${this.id}: user stop timed out; closing the old backend`);
    // Close the transport before a new turn can bind: old replies and tools must not reach new work.
    this.binding.backend?.stop();
    this.binding.retire("stop_timed_out");
    this.note("xsb.backend.released", { reason: "stop_timed_out", renew: "stopped" });
    this.end({ stopReason: "cancelled" });
  }
}
