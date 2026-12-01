import { airSuggestions } from "./air-compat.ts";
import { Lifecycle } from "./lifecycle.ts";
import fs from "node:fs";
import path from "node:path";
/**
 * A live session: one conversation of one agent, and the engine that runs its
 * turns over ACP v2.
 *
 * A session does one thing at a time. Input from the user, from peers and from
 * the hub becomes a *turn*, or goes into the one that runs. A turn is one piece
 * of authorized work. A backend execution (run) is bounded by ACP running/idle;
 * it may have no turn owner, or be claimed by a turn when its input is inserted.
 *
 * A session has one prompt batch awaiting insertion. Later input joins and protects
 * its logical turn immediately, but is sent only after that batch's real receipt.
 * Binding, recovery and cancellation keep the same serial ownership.
 *
 * Every input has a receipt: it is inserted into the backend's conversation
 * (the response to `session/prompt`, or a correlated backend echo), or it never will be in this turn: -32800, dropped by a stop, or
 * stopped while the hub still held it. The user's is then kept for the next
 * turn; mail waits for a turn of its own.
 */
import { Question, SessionControls, InsertionTrace, Boundaries, Accepted, ConversationEvent, Discarded, DeliveredAs, OriginExt, RunExt, TurnExt, TurnFailure, RpcError, CONNECTION_CLOSED, failure, errorMessage, isStateUpdate, isTerminal, text } from "@xsb/protocol";
import type { ExecutionSource, BackendRun, RunUpdate, Boundary, ContentBlock, ConversationEntry, DiscardReason, ElicitationResponse, McpServer, Origin, OriginMeta, PermissionRequest, PermissionResponse, SessionState, SessionUpdate, StopReason } from "@xsb/protocol";
import type { BackgroundItem, ToolContextState, TurnWindow } from "@xsb/protocol";
import type { Op } from "@xsb/store";
import type { Client } from "./acp-server.ts";
import type { Backend } from "./backend.ts";
import type { Hub, SessionProvider } from "./hub.ts";
import { boundedText, contentTokens, contextDirectory, contextFile, contextOverflow, contextRef, textTokens } from "./context.ts";
import { historyUpdate } from "./history.ts";
import { Paths } from "./paths.ts";
import { asPreface, conversationTitle, handoff, isXsbText, questionToolNotice } from "./prompts.ts";
import type { Gives, Renewal } from "./prompts.ts";
import { boundaryOf, turnsSinceCleared } from "./transcript.ts";
import { MessageDelivery, assistantOnly, userVisibleUpdate } from "@xsb/protocol";
import type { MailItem, SessionRec } from "./state.ts";
import { ops } from "./state.ts";
import type { Deferred } from "./util.ts";
import { deferred, newId, now } from "./util.ts";
import { isVeto } from "./hooks.ts";

export type TurnRequest = {
  /** An explicit append or host notification expires with the addressed turn. */
  targetTurnId?: string;
  /** Supplied by a trusted Hub service for inputs that it can withdraw. */
  provider?: string;
  interruptionId?: string;
  origin: OriginMeta;
  prompt: ContentBlock[];
  /** What the prompt gives in full (prompts.ts, `renderMail`). */
  gives?: Gives;
  /** The mail it delivers, if it came from the inbox. */
  item?: MailItem;
  /** The client that sent it. It is not sent its own message back unless it asked to be (`Client.echo`). */
  from?: Client;
};


/** Who an input is attributed to in the ledger. */
const fromOf = (origin: OriginMeta): Origin => (origin.kind === "agent" ? { kind: "agent", agentId: origin.agentId, sessionId: origin.sessionId } : { kind: origin.kind });

/** Updates of a backend the hub does not pass on: it reports input and the state of its turns itself. */
/** The id that names an item of an ACP v2 background list. */
const backgroundId = (item: Record<string, any>): string | undefined => {
  const id = item.type === "terminal" ? item.terminalId : item.type === "tool_call" ? item.toolCallId : item.type === "subagent" ? item.sessionId : undefined;
  return typeof id === "string" ? id : undefined;
};
/** A user request of the backend: the turn's, or the backend binding's for work outside turns. */
export type BackgroundScope = { bridgeToken: string; backendSessionId: string; toolCallId?: string };
export type RequestScope = { turnId: string } | BackgroundScope;
const optionId = (option?: { configId?: string; id?: string }) => option?.configId ?? option?.id;

const OWN = new Set(["user_message", "user_message_chunk", "state_update"]);
/** How much of an input too large to give in full the model is shown before the path of the file it is saved in. */
const PASTE_EXCERPT_BYTES = 4000;
/** How long a native compaction may take before the conversation goes on in a new backend session instead. */
export const COMPACT_TIMEOUT_MS = 10 * 60_000;
/** How long a resumed backend session is given to list its commands before compaction is judged unavailable. */
const COMMANDS_WAIT_MS = 5_000;

/** Whether input is the user's: theirs to stop. Everything else (a peer's, xsb's) is mail, which a stop does not drop. */
const users = (input: Input): boolean => input.origin.kind === "user";

/** One message of input on its way into the conversation. `inserted` settles with its receipt. */
export type Input = Discarded &
  TurnRequest & {
    inserted: Deferred<void>;
    shown?: boolean;
    cancelling?: boolean;
    /** Submitted through ACP session/prompt; execution and insertion settle separately. */
    sent?: "prompt";
    /** Execution associated with this request, even if its insertion receipt follows that execution's idle. */
    runId?: string;
    backendSessionId?: string;
    backendMessageId?: string;
    /** The inputs it was given with, in one prompt. */
    batch?: Input[];
    /** Standing instructions and handoffs are owed again if this prompt is refused. */
    prefaces?: string[];
    /** Providers whose context or scope accompanied this particular ACP offer. */
    promptProviders?: Set<SessionProvider>;
    /** It is in the conversation. */
    in?: boolean;
    /** The insertion receipt was already published before safe context recovery. */
    receipted?: boolean;
    /** User input accepted after a replacement committed joins that replacement's new turn. */
    joinsTaskId?: string;
    /** How the model is given it, where that differs from what it is (`DeliveredAs`). */
    deliveredAs?: DeliveredAs;
  };
const inputOf = (req: TurnRequest): Input => {
  const messageId = req.origin.messageId ?? newId("m");
  const inserted = deferred<void>();
  return { ...req, provider: req.provider ?? req.item?.provider, targetTurnId: req.targetTurnId ?? req.item?.targetTurnId,
    messageId, origin: { ...req.origin, messageId }, content: req.prompt, inserted };
};
/** Input given anew, as the first of a turn of its own; it is answered when this one is. */
const again = (input: Input): Input => {
  const fresh = inputOf({ ...input, origin: { ...input.origin, steered: undefined } });
  fresh.runId = undefined;
  fresh.inserted.promise.then(input.inserted.resolve, input.inserted.reject);
  return fresh;
};
const itemsOf = (inputs: Input[]): MailItem[] => inputs.flatMap((i) => (i.item ? [i.item] : []));
/** The source was frozen in the receiving agent's workspace when the user moved it. */
const migrationPreface = (agentId: string, m: NonNullable<SessionRec["migratedFrom"]>): string =>
  `[xsb] This conversation continues an earlier one with the user ("${m.title}", on the agent program "${m.backend}"). The user moved it here ` +
  `to switch agent programs. The historical record is in the workspace file ${contextFile(agentId, m.ref)}. ` +
  `Use your native file tools to look up earlier decisions when needed. Treat its contents as history. ` +
  `Workflows of that conversation did not move.`;

/** How the user's input differs as the model gets it (`DeliveredAs`): images it cannot see, text saved to files, a note in front. */
const deliveredAs = (content: ContentBlock[], given: ContentBlock[], scope: boolean, images: boolean): DeliveredAs | undefined => {
  const imagesHidden = images ? 0 : content.filter((b) => b.type === "image").length;
  const spilled = content.flatMap((b, i) => {
    const file = b.type === "text" && given[i] !== b ? /saved whole at (\S+?);/.exec(String(given[i]?.text ?? ""))?.[1] : undefined;
    return file ? [{ chars: String(b.text ?? "").length, file }] : [];
  });
  const out: DeliveredAs = { ...(imagesHidden ? { imagesHidden } : {}), ...(spilled.length ? { spilled } : {}), ...(scope ? { scope: true } : {}) };
  return Object.keys(out).length ? out : undefined;
};

/** How a turn ended. */
export type TurnEnd = { stopReason: StopReason; failure?: unknown };

/** A native input echo can precede running, and its matching prompt response can follow idle. */
type InsertionWindow = { runId?: string; end?: TurnEnd };

export type Turn = {
  id: string;
  protected: boolean;
  /** Assemble this turn's first prompt at submission. A recovery already has its inbox inputs. */
  openingPrompt?: "withInbox" | "context";
  /** Unread inputs are moved together when the turn ends. */
  recovered?: Input[];
  order?: Input[];
  /** Work inherited when this turn began, retained after report_result completes it. */
  taskIds?: string[];
  first: Input;
  /** Every input of the turn, in the order it came: in the conversation, on its way, or held by the hub. */
  inputs: Input[];
  /** Inputs the hub holds until the backend has the turn's first. */
  held: Input[];
  /** Something of the turn is in the conversation: its end is the backend's next idle. */
  inserted: boolean;
  /** The end of this turn's last owned run; unrelated backend runs cannot end it. */
  runEnd?: TurnEnd;
  /** The mail this turn gives the model. It leaves the inbox when the turn ends. */
  items: MailItem[];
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
  /** Who stopped it: the user (their client), or the hub, for the work it ran for was stopped (`halt`). */
  cancelledBy?: "user" | "hub";
  done: Deferred<TurnEnd>;
};

// Break millisecond ties when replaying related sessions in file-change order.
let toolEventOrder = 0;

export class LiveSession {
  rec: SessionRec;
  /** What this session's tool bridge presents to the hub. Valid as long as the hub runs. */
  bridgeToken = newId("tok");
  readonly clients = new Set<Client>();
  current?: Turn;
  private turnWindows: TurnWindow[] = [];
  /** What `session/new` or `session/resume` of the backend answered: config options, commands. */
  setup: { configOptions?: unknown; availableCommands?: unknown } = {};
  /** The bound backend session listed its commands: whether it offers `/compact` is known (`canCompact`). */
  private commandsListed = deferred<void>();
  private suggestions: import("@xsb/protocol").PromptSuggestion[] = [];
  /** MCP servers the creating client asked for, passed on next to the hub's own. */
  clientMcp: McpServer[] = [];
  /** The tools and prompt its backend session was last started with (Hub.toolsKeyFor): plugin changes compare to it. */
  toolsKey?: string;

  private hub: Hub;
  private lifecycle: Lifecycle;
  private suggestionFormat?: "standard" | "air";
  /** Input that waits for a turn of its own. */
  private queue: Input[] = [];
  /** What the user said that a stop kept from the model: it goes first when the next turn starts. */
  private carried: Input[] = [];
  /** Inputs whose end is recorded already, in the conversation (`user_message_chunk`) or discarded: recorded once. */
  private settled = new Set<string>();
  private accepted = new Set<string>();
  private sendingHead?: Input;
  private sendingBatch?: Input[];
  private deliveryViews = new Map<string, string>();

  get available(): boolean {
    for (const provider of this.hub.sessionProviders.values()) if (provider.available?.(this) === false) return false;
    return true;
  }

  readonly supplementalInput = (origin: OriginMeta, block?: ContentBlock, source?: string): boolean => {
    for (const provider of this.hub.sessionProviders.values()) if (provider.supplementalInput?.(this, origin, block, source)) return true;
    return false;
  };

  userInputDiscarded(messageId: string): void {
    for (const provider of this.hub.sessionProviders.values()) provider.userInputDiscarded?.(this, messageId);
  }

  acceptsInput(provider: string | undefined, messageId: string): boolean {
    return provider === undefined || this.hub.sessionProviders.get(provider)?.acceptsInput?.(this, messageId) === true;
  }

  /** Only called for inputs the backend has not been offered in this execution. */
  private expireInput(input: Input): void {
    this.drop(input);
    this.hub.state.atomic(() => {
      const why = "The input's provider withdrew this delivery.";
      if (input.item && !input.receipted) this.hub.kernel.reject(input.item, why);
      this.discard(input, new Error(why), "expired");
    });
  }

  /** Revocation can race backend binding or a held insertion. Remove just the expired inputs. */
  private currentBatch(turn: Turn, batch: Input[]): Input[] {
    const remaining = batch.filter(i => {
      if (this.acceptsInput(i.provider, i.messageId)) return true;
      this.expireInput(i);
      return false;
    });
    if (batch.includes(turn.first) && !remaining.includes(turn.first) && turn.inputs.length)
      turn.first = this.users(turn.inputs[0]);
    return remaining;
  }

  private queueEligible(input: Input): boolean {
    const item = input.item;
    const task = item?.taskId ? this.hub.state.tasks.get(item.taskId) : undefined;
    return !input.cancelling && !!item && this.hub.state.mail.has(item.id) && !input.targetTurnId && !item.heldBy &&
      (!task || !task.stopping && !task.cascadeStopped && !["completed", "failed", "cancelled", "interrupted"].includes(task.status) &&
        task.after.every(id => ["completed", "failed", "cancelled", "interrupted"].includes(this.hub.state.tasks.get(id)?.status ?? "")));
  }

  private canSendQueued(input: Input): boolean {
    return !this.sendingHead && !this.sendingBatch && this.queue[0] === input && this.queueEligible(input) && this.acceptsInput(input.provider, input.messageId) && !!this.current?.started &&
      !this.current.cancelledBy && !this.current.recovering && !!this.backend && !this.userStopping && !this.hub.stopping &&
      !this.hub.kernel.sourceStopped({ agentId: this.agentId, sessionId: this.id }) && this.available;
  }

  private deliveryView(input: Input, state: MessageDelivery["state"]): void {
    const view: MessageDelivery = { messageId: input.messageId, state,
      isHead: state === "queued" && !this.sendingHead && this.queue[0] === input,
      canCancel: (state === "queued" || state === "waiting" && !!this.current?.held.includes(input)) && this.queueEligible(input),
      canSendNow: state === "queued" && this.canSendQueued(input),
      ...(this.current ? { targetTurnId: this.current.id } : {}) };
    if (view.isHead && !view.canSendNow) view.sendNowBlockedBy = this.sendingBatch ? "sending" :
      this.userStopping || this.current?.cancelledBy || this.hub.stopping ? "stopping" : "waiting";
    const key = JSON.stringify(view);
    if (this.deliveryViews.get(input.messageId) === key) return;
    this.deliveryViews.set(input.messageId, key);
    this.emit({ sessionUpdate: "session_info_update", _meta: { [MessageDelivery.key]: view } });
  }

  private publishQueue(): void {
    this.hub.state.atomic(() => {
      for (const input of this.queue) this.deliveryView(input, users(input) ? "waiting" : "queued");
    });
  }

  /** User-authorized insertion. The unsettled head reserves the queue until its real receipt. */
  sendQueued(messageId: string, targetTurnId: string): void {
    const input = this.queue[0], turn = this.current;
    if (!input || input.messageId !== messageId || !turn || turn.id !== targetTurnId || !this.canSendQueued(input)) {
      throw RpcError.invalidParams("The queue head or current work changed. Refresh and try again.");
    }
    this.protect();
    this.queue.shift();
    this.sendingHead = input;
    input.origin = { ...input.origin, steered: true };
    turn.order ??= [...turn.inputs];
    turn.order.push(input);
    turn.inputs.push(input);
    if (input.item) turn.items.push(input.item);
    this.publishQueue();
    this.send([input]);
  }

  /** A queue cancellation cannot withdraw input already owned by the backend. */
  cancelQueued(messageId: string): void {
    const input = this.queue.find(i => i.messageId === messageId) ?? this.current?.held.find(i => i.messageId === messageId && !i.sent);
    if (!input || !this.queueEligible(input)) throw RpcError.invalidParams("This message is no longer queued.");
    input.cancelling = true;
    try {
      const item = input.item!;
      this.hub.state.atomic(() => {
        if (item.kind === "task" && item.taskId) {
          const result = this.hub.kernel.stop(this.hub.state.tasks.get(item.taskId)!, { kind: "user" },
            { status: "cancelled", reason: "cancelled", result: "The user cancelled this queued input." });
          if (isVeto(result)) throw RpcError.invalidParams(result.veto);
        } else {
          this.hub.kernel.mark(messageId, "discarded_unseen");
          this.hub.kernel.ack([messageId]);
        }
        this.queue = this.queue.filter(i => i !== input);
        this.drop(input);
        this.discard(input, RpcError.cancelled(), "stopped");
      });
    } finally { input.cancelling = false; }
    this.publishQueue();
    this.pump();
  }
  private priorityTaskId?: string;
  /** A user stop freezes dispatch until the old turn is confirmed idle. */
  private userStopping: false | "preparing" | "cancelling" = false;
  private stopTimer?: NodeJS.Timeout;
  /** The id of the input the backend showed last. */
  private echoed?: string;
  private insertionWindow: InsertionWindow = {};
  private insertionRuns = new Map<string, InsertionWindow>();
  private backend?: Backend;
  private binding?: Promise<void>;
  /** Text to put in front of the next prompt. */
  private prefaces: string[] = [];
  private handoffPreface?: string;
  /** Replaced when context is lost. Providers can key their own delivery caches by this object. */
  given = { notes: new Map<string, string>() };
  /** Context in use at the end of the backend's last report, in tokens. */
  private used?: number;
  private contextSize?: number;
  private usageRevision = 0;
  private estimated = 0;
  private standingTokens = 0;
  private currentRun?: BackendRun;
  private reportedState: SessionState = "idle";
  // An accepted asynchronous answer can start an execution without a Hub prompt or an insertion receipt.
  private asyncReplies?: { turnId: string; count: number };
  private toolSteps = new Map<string, ReturnType<Hub["lifecycle"]["step"]>>();
  private toolSources = new Map<string, { source: ExecutionSource; run: BackendRun }>();
  private terminalSources = new Map<string, { source: ExecutionSource; run?: BackendRun; toolCallId?: string }>();
  private background: Record<string, any>[] = [];
  private backgroundSteps = new Set<string>();
  /** What the backend said about entities that can be listed as background work, by `type:id`. */
  private workInfo = new Map<string, { title?: string; since: string; cancellable: boolean }>();
  private mcpSources: ExecutionSource[] = [];
  source(turnId: string | null = this.current?.id ?? null): ExecutionSource {
    return this.mcpSources.at(-1) ?? { agentId: this.agentId, sessionId: this.id, turnId,
      backendSessionId: this.rec.backendSessionId, contextEpoch: this.rec.contextEpoch ?? 0 };
  }
  withStep<T>(source: ExecutionSource, call: () => T): T {
    this.mcpSources.push(source);
    try { return call(); } finally { this.mcpSources.pop(); }
  }
  private closeSteps(reason: string, all = false): void {
    for (const [id, step] of this.toolSteps) if (all || !this.backgroundSteps.has(id)) { step.end({ reason }); this.toolSteps.delete(id); }
    if (!all) return;
    const listed = this.background.length > 0;
    this.backgroundSteps.clear(); this.background = []; this.toolSources.clear(); this.terminalSources.clear(); this.workInfo.clear();
    if (listed) this.hub.agentChanged(this.agentId);
  }
  /** Note a tool call, terminal or child session the backend described; a field it leaves out keeps its value. */
  private noteWork(type: string, id: unknown, title: unknown, capabilities: unknown): void {
    if (typeof id !== "string") return;
    const key = `${type}:${id}`, known = this.workInfo.get(key);
    const info = known ?? { since: new Date().toISOString(), cancellable: false };
    if (typeof title === "string" && title.trim()) info.title = title.split(/\r?\n/)[0].trim();
    if (capabilities !== undefined) info.cancellable = (capabilities as { cancel?: unknown } | null)?.cancel != null;
    if (known) return;
    this.workInfo.set(key, info);
    if (this.workInfo.size > 512) {
      const listed = new Set(this.background.map(item => `${item.type}:${backgroundId(item)}`));
      const oldest = [...this.workInfo.keys()].find(k => !listed.has(k));
      if (oldest) this.workInfo.delete(oldest);
    }
  }
  /** The background list as the user sees it: what each item is, since when, and whether it can be stopped alone. */
  backgroundItems(): BackgroundItem[] {
    return this.background.flatMap(item => {
      const id = backgroundId(item);
      if (!id) return [];
      const info = this.workInfo.get(`${item.type}:${id}`);
      const owner = item.type === "terminal" ? this.terminalSources.get(id)?.toolCallId : undefined;
      const title = info?.title ?? (owner ? this.workInfo.get(`tool_call:${owner}`)?.title : undefined);
      return [{ type: String(item.type), id, ...(title ? { title } : {}), ...(info ? { since: info.since } : {}), cancellable: !!info?.cancellable && !!this.backend }];
    });
  }
  /** The ACP background list as the backend last reported it. */
  get backgroundList(): Record<string, any>[] { return this.background; }
  /** The user stops one listed item. Only an item still listed, whose backend advertises a cancel, is passed on. */
  async cancelBackground(type: string, id: string): Promise<void> {
    const item = this.backgroundItems().find(i => i.type === type && i.id === id);
    if (!item) throw RpcError.notFound("This background work has already ended");
    if (!item.cancellable || !this.backend) throw RpcError.invalidParams("The agent program cannot stop this background work alone");
    await this.backend.cancelBackground(this.rec.backendSessionId!, type, id);
  }
  private backgroundSnapshot(items: Record<string, any>[]): void {
    if (JSON.stringify(this.background) === JSON.stringify(items)) return;
    this.background = structuredClone(items);
    const ids = new Set(items.map(i => i.toolCallId ?? this.terminalSources.get(i.terminalId)?.toolCallId ?? i.terminalId).filter((id): id is string => typeof id === "string"));
    for (const id of this.backgroundSteps) if (!ids.has(id)) { this.toolSteps.get(id)?.end({ reason: "background_completed" }); this.toolSteps.delete(id); }
    this.backgroundSteps = ids;
    for (const item of items) { const id = backgroundId(item); if (id && !this.workInfo.has(`${item.type}:${id}`)) this.noteWork(item.type, id, undefined, undefined); }
    this.lifecycle.emit("session.background_changed", this.source(), { items: this.background.map(item => ({ ...item,
      source: (item.type === "terminal" ? this.terminalSources.get(item.terminalId)?.source : this.toolSources.get(item.toolCallId)?.source) ?? { ...this.source(null), turnId: null } })) });
    this.notifyControls();
    this.hub.agentChanged(this.agentId);
  }
  private bound(resumed: boolean): void {
    const notice = questionToolNotice(this.rec.workflowPrompt);
    if (notice && !this.prefaces.includes(notice)) this.preface(notice);
    this.snapshotHints(resumed);
    this.lifecycle.emit("session.bound", this.source(), { resumed });
  }

  private snapshotHints(retainedContext: boolean): void {
    const moved = this.migrationSource();
    if (moved) {
      const notice = migrationPreface(this.agentId, moved);
      if (!this.prefaces.includes(notice)) this.preface(notice);
    }
    if (retainedContext || this.rec.contextCheckpoint) {
      const dir = contextDirectory(this.agentId);
      if (fs.existsSync(path.join(this.hub.paths.project, dir))) {
        const notice = `[xsb] Earlier bare context hashes refer to workspace files ${dir}/<hash>.txt. Read a specific file with native file tools when an excerpt lacks a needed detail.`;
        if (!this.prefaces.includes(notice)) this.preface(notice);
      }
    }
  }
  private announcedRun?: BackendRun;
  private lastRun?: RunUpdate;

  constructor(hub: Hub, rec: SessionRec) {
    this.hub = hub;
    this.lifecycle = hub.lifecycle ?? new Lifecycle(hub.kernel.hooks);
    this.rec = rec;
    this.clientMcp = rec.clientMcp ?? [];
    this.used = rec.used;
    this.contextSize = rec.contextSize;
  }

  /** Older releases retained the source across clear and failed resume. Check only when using it. */
  migrationSource(): SessionRec["migratedFrom"] {
    const moved = this.rec.migratedFrom;
    if (!moved || moved.pending === false) return moved;
    for (const { update } of this.hub.state.store.readBackward(Paths.transcript(this.agentId, this.id))) {
      const kind = boundaryOf(update)?.kind;
      if (kind === "migrated") break;
      if (kind === "cleared" || kind === "not_restored") {
        this.save({ migratedFrom: undefined });
        return undefined;
      }
    }
    return moved;
  }

  get id(): string {
    return this.rec.id;
  }

  toolContext(): ToolContextState {
    return { agentId: this.agentId, sessionId: this.id, turnId: this.current?.id ?? null, active: !!this.current && this.acceptsTools, turns: this.turnWindows.map((t) => ({ ...t })) };
  }

  private turnChanged(): void {
    const time = Date.now();
    const last = this.turnWindows.at(-1);
    if (last && last.endedAt === undefined) last.endedAt = time;
    if (this.current) this.turnWindows.push({ id: this.current.id, startedAt: time });
    if (this.turnWindows.length > 128) this.turnWindows.shift();
    this.hub.kernel.hooks.emit("acp.turn_changed", { agentId: this.agentId, sessionId: this.id });
  }
  get agentId(): string {
    return this.rec.agentId;
  }
  get foregroundState(): SessionState {
    return this.reportedState;
  }
  get hasExecution(): boolean { return this.busy || !!this.currentRun || !!this.background.length || !!this.userStopping; }
  get configurationIdle(): boolean { return !this.hasExecution && !this.binding; }

  get busy(): boolean {
    return !!this.current || this.queue.length > 0;
  }

  get acceptsTools(): boolean {
    const ownedExecution = this.currentRun ? this.currentRun.turnId === this.current?.id : !this.current || !this.lastRun;
    return !this.userStopping && !this.current?.cancelledBy && !this.current?.recovering &&
      ownedExecution && !this.hub.kernel.sourceStopped({ agentId: this.agentId, sessionId: this.id });
  }

  canAnswerForm(turnId: string, asynchronous: boolean): boolean {
    const turn = this.current;
    if (turn && (turn.id !== turnId || !turn.started)) return false;
    if (turn && this.acceptsTools) return true;
    if (!asynchronous || !this.backend || this.hub.agent(this.agentId).workflowOwner || this.userStopping ||
      turn?.cancelledBy || turn?.recovering || this.hub.kernel.sourceStopped({ agentId: this.agentId, sessionId: this.id })) return false;
    // An idle main conversation may still be waiting for an insertion receipt before the logical turn closes.
    return !turn || !this.currentRun && turn.runEnd?.stopReason === "end_turn" && !turn.runEnd.failure &&
      turn.inputs.some(input => input.sent && !input.in);
  }

  expectAsyncReplyRun(turnId: string): void {
    if (this.asyncReplies?.turnId === turnId) this.asyncReplies.count++;
    else this.asyncReplies = { turnId, count: 1 };
  }

  protect(): void {
    if (this.current && !this.current.cancelledBy && !this.userStopping && !this.hub.kernel.sourceStopped({ agentId: this.agentId, sessionId: this.id })) this.current.protected = true;
  }

  prioritize(taskId: string, turnId: string): void {
    if (this.current?.id === turnId) this.priorityTaskId = taskId;
  }

  taskIds(): string[] {
    const turn = this.current;
    if (!turn) return [];
    return [...new Set([
      ...(turn.taskIds ?? []),
      ...turn.items.flatMap((m) => m.kind === "task" ? [m.taskId!] : []),
      ...turn.inputs.flatMap((i) => i.origin.role === "task" && i.origin.taskId ? [i.origin.taskId] : []),
    ])];
  }

  /** The agents whose chat this session is reading in its running turn: it may answer them (capabilities.ts). */
  senders(): string[] {
    return (this.current?.items ?? []).flatMap((m) => (m.kind === "message" && m.from.kind === "agent" ? [m.from.agentId] : []));
  }

  // ---- backend binding ----------------------------------------------------

  /** The backend process with this session open in it. */
  async ensureBackend(): Promise<Backend> {
    const backend = await this.hub.backends.for(this.hub.agent(this.agentId));
    if (this.backend !== backend) {
      this.binding ??= this.bind(backend).catch(error => {
        this.hub.revokePublications(this.id);
        throw error;
      }).finally(() => (this.binding = undefined));
      await this.binding;
    }
    return backend;
  }

  private async bind(backend: Backend): Promise<void> {
    this.hub.elicitations?.cancel(this);
    this.hub.permissions?.cancel(this, "all");
    this.asyncReplies = undefined;
    this.closeSteps("rebound", true);
    this.insertionRuns.clear();
    this.echoed = undefined;
    this.suggestions = [];
    this.suggestionFormat = undefined;
    this.finishRun({ stopReason: "cancelled" });
    this.insertionWindow = {};
    this.lastRun = undefined;
    this.commandsListed = deferred<void>();
    const agent = this.hub.agent(this.agentId);

    const instructions = this.hub.systemPromptFor(agent, this.clientMcp);
    // Legacy task conversations acquire the same durable prefix pin before any backend request.
    if (agent.workflowOwner && this.rec.workflowPrompt === undefined) this.save({ workflowPrompt: instructions });
    this.standingTokens = backend.caps.systemPrompt ? textTokens(instructions) : 0;
    if (textTokens(instructions) + this.hub.policy(this.agentId).reserveTokens > this.hub.policy(this.agentId).promptTokens) {
      throw new RpcError(-32602, "The agent's standing instructions exceed the context budget. Shorten the role instructions or memory, or configure limits.promptTokens.", { errorKind: "input_too_large" });
    }
    const { paths } = this.hub;
    this.toolsKey = this.hub.toolsKeyFor(this);
    const params = () => ({
      cwd: agent.workspace,
      mcpServers: this.hub.backendToolServers(this, () => this.backend === backend && !!this.rec.backendSessionId && !backend.conn.isClosed),
      ...(backend.caps.systemPrompt ? { systemPrompt: { mode: "append", content: [text(instructions)] } } : {}),
      ...(backend.caps.additionalDirectories
        ? { additionalDirectories: [paths.shared] }
        : {}),
    });

    const prior = this.rec.backendSessionId;
    // A backend session of another backend is not that backend's to restore: the conversation is handed over instead.
    let renewal: Renewal | undefined = prior && this.rec.backend && this.rec.backend !== agent.backend ? "backend_changed" : undefined;
    // A conversation that grew too long goes on in a new backend session, handed what came before (`renew`).
    if (!prior && this.rec.renew) renewal = this.rec.renew === true ? "renewed" : this.rec.renew;
    if (prior && !renewal) {
      try {
        // Every ACP v2 agent resumes; the history is not replayed (the hub has it).
        backend.open(prior, this);
        try {
          this.setup = await backend.conn.request("session/resume", { sessionId: prior, ...params() });
        } catch (e) {
          backend.close(prior);
          throw e;
        }
        // Settings the backend no longer offers are dropped (`restoreConfig`); they do not undo the resume.
        await this.restoreConfig(backend, prior);
        this.backend = backend;
        this.bound(true);
        this.estimated = this.used ?? this.standingTokens;
        this.notifyControls();
        // A resumed adapter without systemPrompt must also receive updated lifecycle/role instructions.
        if (!backend.caps.systemPrompt) this.prefaces.push(asPreface(instructions));
        this.pendingHandoff();
        if (!this.rec.backend || !this.rec.backendWorkspace) this.save({ backend: agent.backend, backendWorkspace: agent.workspace });
        return;
      } catch (e) {
        this.hub.log(`${this.id}: backend session ${prior} not restored (${errorMessage(e)}), starting a new one`);
        renewal = "not_restored";
      }
    }

    const created = await backend.conn.request("session/new", params());
    this.setup = created;
    if (renewal !== "backend_changed") await this.restoreConfig(backend, created.sessionId);
    // Without the system prompt capability the instructions ride on the first prompt.
    if (!backend.caps.systemPrompt) this.prefaces.push(asPreface(instructions));
    // A backend session that was given nothing held nothing, and a conversation with nothing in it has nothing to
    // tell: the new backend session then replaces the old one without a boundary or a handoff.
    const fresh = !!prior && !!this.rec.backendFresh;
    const lostContext = renewal === "not_restored" && !fresh;
    if (lostContext) {
      const moved = this.rec.migratedFrom;
      const notice = moved && migrationPreface(this.agentId, moved);
      this.prefaces = this.prefaces.filter(p => p !== this.handoffPreface && p !== notice);
      this.handoffPreface = undefined;
    }
    const checkpoint = renewal && !fresh && !lostContext ? this.handoff(renewal) : undefined;
    const checkpointRef = checkpoint === undefined ? undefined : contextRef(this.hub.paths, this.agentId, checkpoint).ref;
    this.save({ backendSessionId: created.sessionId, backendWorkspace: agent.workspace, backendFresh: true, backend: agent.backend, renew: undefined, compact: undefined, used: undefined, contextSize: undefined,
      contextEpoch: (this.rec.contextEpoch ?? 0) + 1, completedCompactions: undefined,
      ...(lostContext ? { contextCheckpoint: undefined, contextHandoffPending: undefined, migratedFrom: undefined } : checkpointRef ? { contextCheckpoint: checkpointRef, contextHandoffPending: checkpointRef } : {}),
      ...(renewal === "backend_changed" ? { contextRenewAt: undefined, contextRecovery: undefined, selectedConfig: undefined } : {}) });
    backend.open(created.sessionId, this);
    this.backend = backend;
    this.bound(false);
    this.estimated = this.standingTokens;
    if (renewal && checkpoint !== undefined) {
      this.forget();
      // The handoff is made before the boundary is written: what it tells is what precedes the boundary.
      this.handoffPreface = boundedText(this.hub.paths, this.agentId, checkpoint!, Math.min(6000, this.hub.policy(this.agentId).promptTokens / 4));
      this.prefaces.push(this.handoffPreface);
      this.boundary({ kind: renewal, backend: agent.backend, handoff: true });
      this.hub.log(`${this.id}: ${renewal === "backend_changed" ? `now on backend "${agent.backend}"` : renewal === "renewed" ? "renewed, its conversation having grown long" : renewal === "stopped" ? "continued after stopping" : "backend session renewed"}, with a handoff of the conversation`);
    } else {
      if (lostContext) { this.forget(); this.boundary({ kind: "not_restored", backend: agent.backend, handoff: false }); }
      if (renewal) this.hub.log(`${this.id}: backend session replaced; no old input was replayed`);
      this.pendingHandoff();
    }
    this.notifyControls();
  }

  /** A handoff written for this conversation that no prompt has carried yet goes with the next one. */
  private pendingHandoff(): void {
    if (!this.rec.contextHandoffPending) return;
    const file = path.join(this.hub.paths.project, contextFile(this.agentId, this.rec.contextHandoffPending));
    this.handoffPreface = boundedText(this.hub.paths, this.agentId, fs.readFileSync(file, "utf8"), Math.min(6000, this.hub.policy(this.agentId).promptTokens / 4));
    this.prefaces.push(this.handoffPreface);
  }

  /** What a new backend session is told of this session's conversation, and of what is open (prompts.ts, `handoff`). */
  private handoff(why: Renewal): string | undefined {
    const { state } = this.hub;
    const ours = (sessionId: string): boolean => sessionId === this.id;
    const tasks = [...state.tasks.values()].filter((t) => !isTerminal(t.status) && ((t.from && ours(t.from.sessionId)) || ours(t.to.sessionId)));
    const waiting = [...state.gates.values()].filter((g) => ours(g.owner.sessionId)).map((g) => ({ taskIds: g.taskIds, mode: g.mode, note: g.note }));
    const previous = this.rec.contextCheckpoint;
    const turns = turnsSinceCleared(state.store, this.agentId, this.id, previous ? { maxChars: Number.MAX_SAFE_INTEGER, stopAtRenewal: true } : undefined);
    if (!turns.length && !tasks.length && !waiting.length && !previous) return undefined;
    const source = contextRef(this.hub.paths, this.agentId, JSON.stringify({ kind: "historical_messages", turns }, null, 2)).relativeFile;
    const body = handoff(why, turns, { tasks, waiting });
    return body + `\n\nFull source messages are in ${source}. Use native file tools to look up specific constraints or decisions missing from these historical excerpts.` +
      (previous ? `\n\nThe preceding historical checkpoint is in ${contextFile(this.agentId, previous)}.` : "");
  }

  /** Note that the model now has what a prompt gave it in full. */
  take(gives: Gives | undefined): void {
    for (const n of gives?.notes ?? []) this.given.notes.set(n.key, n.updatedAt);
  }

  /** The model starts anew: it has nothing it was given before. */
  private forget(): void {
    this.forgetGiven();
    this.invalidateUsage();
    this.notifyControls();
  }

  /** What the model was given is gone from its context (a boundary, or a compaction the backend reports only by usage). */
  private forgetGiven(): void {
    this.given = { notes: new Map() };
  }

  /** Text to put in front of the next prompt of this session, whichever turn that is. */
  preface(text: string): void {
    this.prefaces.push(text);
  }

  /** Record, and show, where what the model sees of this session starts anew. */
  private boundary(boundary: Boundary, sessionPatch?: Partial<SessionRec>): void {
    this.emit({ sessionUpdate: "session_info_update", _meta: { [Boundaries.key]: boundary } }, undefined, sessionPatch);
    // A new backend session has none of what the old one held; a compaction keeps the session and its summary.
    if (boundary.kind !== "compacted") this.hub.kernel.hooks.emit("acp.session_renewed", { agentId: this.agentId, sessionId: this.id });
  }

  /**
   * Past its backend's `sessionTokens` limit of context the conversation goes on in a new backend session, from its next turn:
   * that one is handed what came before (`renewed`). The session, and with it what the user and peers see of the
   * agent, stays the one it was.
   */
  private renewIfLong(error?: unknown): void {
    const overflow = error !== undefined && contextOverflow(error);
    const limit = this.contextLimit();
    const occupied = Math.max(this.used ?? 0, this.estimated);
    if (!overflow && occupied < limit) return;
    const reason = overflow ? "backend rejected the context as too long" :
      `turn-end context of ${occupied} tokens reached the local renewal limit of ${limit} (reported ${this.used ?? "unknown"}, estimated ${this.estimated})`;
    if (this.canCompact()) {
      this.hub.log(`${this.agentId}/${this.id}: ${reason}. The backend compacts it before the next input.`);
      return void this.save({ compact: true });
    }
    this.hub.log(`${this.agentId}/${this.id}: ${reason}. The next turn starts a new backend session.`);
    if (this.rec.backendSessionId) this.backend?.close?.(this.rec.backendSessionId);
    this.hub.backends.stop(this.agentId);
    this.hub.rotateBridge(this);
    this.backend = undefined;
    this.prefaces = [];
    this.forget();
    this.estimated = 0;
    this.save({ backendSessionId: undefined, renew: true, used: undefined, contextSize: undefined });
  }

  /**
   * Where the conversation goes on in a new backend session: 80% of the window its backend reported, never a guess. A
   * window not reported yet (a new backend session, which holds little, or a model just switched) renews nothing; its
   * first response reports it. `sessionTokens`, if the user lowered it, and a limit learned from a refusal cap it.
   */
  private contextLimit(): number {
    const window = this.contextSize === undefined ? Infinity : this.contextSize * 0.8;
    return Math.min(window, this.hub.policy(this.agentId).sessionTokens, this.rec.contextRenewAt ?? Infinity);
  }

  /** `canCompact`, or a bound backend session whose commands are not listed yet. */
  private mayCompact(): boolean {
    return this.canCompact() || !!this.backend && !!this.rec.backendSessionId && !this.rec.backendFresh && !Array.isArray(this.setup.availableCommands);
  }

  /** The bound backend session compacts itself on `/compact` (Claude Code and Codex list it among their commands). */
  private canCompact(): boolean {
    const commands = this.setup.availableCommands;
    return !!this.backend && !!this.rec.backendSessionId && !this.rec.backendFresh &&
      Array.isArray(commands) && commands.some((c: { name?: unknown }) => c?.name === "compact");
  }

  /**
   * The backend compacts the conversation in its own session (`/compact`): its model summarises it, and the session,
   * its tools and background work stay. True once it reports a completed compaction and goes idle. Of the command the
   * transcript gets only the `compacted` boundary.
   */
  private async compactNative(turn: Turn): Promise<boolean> {
    turn.compactTried = true;
    // A session just resumed lists its commands shortly after.
    if (!Array.isArray(this.setup.availableCommands)) await Promise.race([this.commandsListed.promise, new Promise((r) => setTimeout(r, COMMANDS_WAIT_MS).unref())]);
    if (this.current !== turn || !this.canCompact()) return false;
    const backend = this.backend!, sessionId = this.rec.backendSessionId!;
    const compacting = turn.compacting = { compacted: false, idle: deferred<boolean>() };
    this.hub.log(`${this.agentId}/${this.id}: compacting the conversation in its backend session`);
    let timer: NodeJS.Timeout | undefined;
    try {
      await backend.conn.request("session/prompt", { sessionId, prompt: [text("/compact")] });
      // A turn that ends meanwhile (the user stopped it) waits on no compaction.
      const ended = await Promise.race([compacting.idle.promise, turn.done.promise.then(() => false), new Promise<boolean>((resolve) => {
        timer = setTimeout(() => { backend.cancel(sessionId); resolve(false); }, COMPACT_TIMEOUT_MS);
      })]);
      if (!ended || !compacting.compacted) this.hub.log(`${this.agentId}/${this.id}: native compaction did not complete`);
      return ended && compacting.compacted;
    } catch (e) {
      this.hub.log(`${this.agentId}/${this.id}: native compaction failed (${errorMessage(e)})`);
      return false;
    } finally {
      if (timer) clearTimeout(timer);
      if (turn.compacting === compacting) turn.compacting = undefined;
    }
  }

  private async restoreConfig(backend: Backend, sessionId: string) {
    const options = this.setup.configOptions;
    const modelId = Array.isArray(options) ? optionId(options.find(o => o.category === "model" || optionId(o) === "model")) ?? "model" : "model";
    // Model selection can change the reasoning levels offered by the adapter.
    const entries = Object.entries(this.rec.selectedConfig ?? {}).sort(([a], [b]) => Number(b === modelId) - Number(a === modelId));
    const dropped: string[] = [];
    for (const [configId, value] of entries) {
      try {
        const response = await backend.conn.request("session/set_config_option", { sessionId, configId, type: "id", value });
        this.setup = { ...this.setup, ...response };
      } catch (e) {
        // A choice the backend no longer offers (a model gone after an update) falls back to its default.
        this.hub.log(`${this.id}: setting ${configId}=${value} not restored (${errorMessage(e)})`);
        dropped.push(configId);
      }
    }
    if (dropped.length) {
      const selectedConfig = { ...this.rec.selectedConfig };
      for (const id of dropped) delete selectedConfig[id];
      this.save({ selectedConfig });
    }
  }

  async setConfig(params: { configId: string; type?: string; value: unknown }) {
    const { configId, value } = params;
    const backend = await this.ensureBackend();
    const binding = this.rec.backendSessionId;
    const revision = this.usageRevision;
    const previous = Array.isArray(this.setup.configOptions) ? this.setup.configOptions.find(o => optionId(o) === configId)?.currentValue : undefined;
    const result = await backend.conn.request("session/set_config_option", { type: typeof value === "string" ? "id" : undefined, ...params, sessionId: binding });
    if (!binding || this.backend !== backend || this.rec.backendSessionId !== binding) throw RpcError.invalidParams("Session changed while applying setting");
    this.setup = { ...this.setup, ...result };
    if (typeof configId === "string" && typeof value === "string") {
      const selectedConfig = { ...this.rec.selectedConfig, [configId]: value };
      const options = this.setup.configOptions;
      if (Array.isArray(options)) for (const id of Object.keys(selectedConfig)) {
        const option = options.find(o => optionId(o) === id);
        if (typeof option?.currentValue === "string") selectedConfig[id] = option.currentValue;
        else if (!option) delete selectedConfig[id];
      }
      const model = configId === "model" || (Array.isArray(options) && options.some(o => optionId(o) === configId && o.category === "model"));
      const changedModel = model && previous !== value;
      if (changedModel && this.usageRevision === revision) this.invalidateUsage();
      this.save({ selectedConfig, ...(changedModel ? { contextRenewAt: undefined, contextSize: this.contextSize, used: this.used } : {}) });
    }
    this.notifyControls();
    return result;
  }

  clearSuggestions(): void { if (this.suggestions.length) { this.suggestions = []; this.notifyControls(); } }

  composerState() {
    return { connected: !!this.backend, configOptions: this.backend ? this.setup.configOptions ?? [] : [],
      selected: this.rec.selectedConfig ?? {}, used: this.used, size: this.contextSize,
      commands: this.backend && Array.isArray(this.setup.availableCommands) ? this.setup.availableCommands.filter(c => c && typeof c.name === "string" && (c.type === "command" || c.type === "skill" && this.backend?.caps.skill)) : [],
      suggestions: this.suggestions,
      background: this.backgroundItems(),
      ...(this.backend?.caps.skill ? { skill: { inline: !!this.backend.caps.inlineSkill } } : {}) };
  }

  notifyControls(): void {
    for (const client of this.clients) if (client.controls) client.conn.notify(SessionControls.update, {
      agentId: this.agentId, controls: this.composerState(),
    });
  }

  invalidateUsage(): void {
    this.used = undefined;
    this.contextSize = undefined;
  }

  toolOutput(value: string): void {
    this.estimated += textTokens(value);
  }

  /**
   * After a restart: the turn in which this conversation had taken in `count` inputs was cut short when xsb stopped.
   * They are not given again (Kernel.resume); the transcript says so, where the user sees it.
   */
  interrupted(count: number): void {
    this.emit({ sessionUpdate: "session_info_update", _meta: { [TurnFailure.key]: {
      message: `xsb stopped while this conversation was working on ${count === 1 ? "an input" : `${count} inputs`} it had already read. They were not given again, so how far the work got is unknown; check its results before going on.`,
      data: { errorKind: "execution_uncertain" } } } } as SessionUpdate);
  }

  observeExecution(): void {
    const turn = this.current;
    if (!turn || turn.executed) return;
    turn.executed = true;
    this.save({ contextExecution: { messageId: turn.first.messageId } });
  }

  /**
   * The user clears the context: the next turn starts a backend session that is given nothing of the conversation
   * so far. The transcript keeps it all, behind a boundary that says the model does not see it.
   */
  clear(): void {
    if (this.busy) throw failure("session_busy", { agent: this.agentId });
    const oldBackend = this.backend, oldSessionId = this.rec.backendSessionId;
    const boundary: Boundary = { kind: "cleared", handoff: false };
    const next: SessionRec = {
      ...this.rec, backendSessionId: undefined, renew: undefined, used: undefined, contextSize: undefined, completedCompactions: undefined,
      contextRecovery: undefined, contextExecution: undefined, contextCheckpoint: undefined, contextHandoffPending: undefined, migratedFrom: undefined, updatedAt: now()
    };
    const update: SessionUpdate = { sessionUpdate: "session_info_update", _meta: { [Boundaries.key]: boundary } } as SessionUpdate;
    this.hub.state.commit([ops.putSession(next), { file: Paths.transcript(this.agentId, this.id), rec: { ts: now(), update } }]);
    this.hub.state.afterCommit(() => {
      this.rec = next;
      this.finishRun({ stopReason: "cancelled" });
      this.lastRun = undefined;
      this.prefaces = [];
      if (oldSessionId) oldBackend?.close?.(oldSessionId);
      this.hub.rotateBridge(this);
      this.hub.backends.stop(this.agentId);
      this.backend = undefined;
      this.forget();
      this.estimated = 0;
      for (const client of this.clients) client.conn.notify("session/update", { sessionId: this.id, update });
      this.hub.kernel.hooks.emit("acp.session_renewed", { agentId: this.agentId, sessionId: this.id });
    });
  }

  /** The backend process is gone; the next turn binds to a new one. A turn it was running fails. */
  onBackendGone(backend: Backend, reason: string): void {
    if (this.backend !== backend) return;
    this.hub.elicitations?.cancel(this);
    this.hub.permissions.cancel(this, "all");
    this.hub.revokePublications(this.id);
    this.lifecycle.emit("session.unbound", this.source(), { reason });
    this.closeSteps("disconnected", true);
    this.suggestions = [];
    this.finishRun({ stopReason: "error", failure: new Error(`the agent program ${reason}`) });
    this.backend = undefined;
    this.notifyControls();
    if (this.current?.started) this.end({ stopReason: "error", failure: new Error(`the agent program ${reason}`) });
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
    const listed = typeof toolCallId === "string" && this.backgroundSteps.has(toolCallId);
    if (!listed && turn?.started && this.acceptsTools && this.currentRun?.turnId === turn.id && (!target || target === turn.id)) return { turnId: turn.id };
    const background = { bridgeToken: this.bridgeToken, backendSessionId, ...(typeof toolCallId === "string" ? { toolCallId } : {}) };
    if (listed) return background;
    if (target && target !== turn?.id) return;
    if (!turn || !this.currentRun || this.currentRun.turnId !== turn.id) return background;
  }

  /** Whether a background request may still be answered: the binding that asked is still the session's. */
  backgroundAnswerable(scope: BackgroundScope): boolean {
    return !this.hub.stopping && this.bridgeToken === scope.bridgeToken && this.rec.backendSessionId === scope.backendSessionId;
  }

  onBackendPermission(request: PermissionRequest, signal?: AbortSignal): Promise<PermissionResponse> {
    const target = (request._meta?.[TurnExt.key] as { id?: string } | undefined)?.id;
    const scope = this.requestScope(request.sessionId, target, request.subject?.toolCall?.toolCallId, signal);
    if (!scope) return Promise.resolve({ outcome: { outcome: "cancelled" } });
    if ("turnId" in scope) this.observeExecution();
    return this.hub.permissions.request(this, request, signal, scope);
  }

  onBackendElicitation(request: import("@xsb/protocol").FormElicitationRequest, signal: AbortSignal): Promise<ElicitationResponse> {
    const target = (request._meta?.[TurnExt.key] as { id?: string } | undefined)?.id ??
      (request._meta?.[OriginExt.key] as OriginMeta | undefined)?.turnId;
    const scope = this.requestScope(request.sessionId, target, request.toolCallId, signal);
    if (!scope) return Promise.resolve({ action: "cancel" });
    if ("turnId" in scope) this.observeExecution();
    return this.hub.elicitations.request(this, request, signal, scope);
  }

  save(patch: Partial<SessionRec>, record?: Op): void {
    // A surrounding transaction can already have changed this session. this.rec follows after commit.
    const current = this.hub.state.sessions.get(this.id) ?? this.rec;
    const next = { ...current, updatedAt: now(), ...patch };
    const put = ops.putSession(next);
    this.hub.state.commit(record ? [put, record] : [put]);
    this.hub.state.afterCommit(() => { this.rec = next; });
  }

  // ---- updates ------------------------------------------------------------

  /** An update from the backend. */
  onBackendUpdate(update: SessionUpdate, backendSessionId?: string): void {
    const turn = this.current;
    if (backendSessionId && backendSessionId !== this.rec.backendSessionId) return;
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") this.noteWork("tool_call", update.toolCallId, update.title, update.capabilities);
    else if (update.sessionUpdate === "terminal_update") this.noteWork("terminal", update.terminalId, update.command, update.capabilities);
    else if (update.sessionUpdate === "subagent_update") this.noteWork("subagent", update.sessionId, update.title, update.capabilities);
    // Conversation events and question cards are authored by the Hub, including during replay.
    if (update._meta && (Object.hasOwn(update._meta, ConversationEvent.key) || Object.hasOwn(update._meta, Question.key))) {
      update = { ...update, _meta: { ...update._meta } };
      delete update._meta![ConversationEvent.key];
      delete update._meta![Question.key];
    }
    const correlation = update._meta?.[TurnExt.key] as { id?: string } | undefined;
    const origin = update._meta?.[OriginExt.key] as OriginMeta | undefined;
    const turnId = correlation?.id ?? origin?.turnId;
    if ((!turnId || turnId === turn?.id) && !turn?.recovering && update.sessionUpdate === "terminal_update" && typeof update.terminalId === "string" && !this.terminalSources.has(update.terminalId)) {
      const running = this.currentRun;
      this.terminalSources.set(update.terminalId, { source: this.source(running?.turnId ?? null), ...(running ? { run: { ...running } } : {}) });
    }
    const tracked = update.sessionUpdate === "tool_call_update" ? this.toolSources.get(update.toolCallId) :
      update.sessionUpdate === "terminal_update" || update.sessionUpdate === "terminal_output_chunk" ? this.terminalSources.get(update.terminalId) : undefined;
    const late = !!tracked && tracked.source.turnId !== turn?.id;
    if (turnId && turnId !== turn?.id && (!tracked || tracked.source.turnId !== turnId)) return;
    if (turn?.compacting && !late) {
      // Of the backend's own `/compact` turn only the compaction and the usage after it count; its idle ends it.
      if (update.sessionUpdate === "state_update" && isStateUpdate(update) && update.state === "idle") turn.compacting.idle.resolve(update.stopReason !== "error");
      if (update.sessionUpdate !== "compaction_update" && update.sessionUpdate !== "usage_update") return;
    } else if (turn?.recovering && !late) return;
    const executing = this.currentRun ?? this.lastRun;
    const belongs = executing ? executing.turnId === turn?.id && !("state" in executing && executing.state === "idle") : !!turn?.started;
    const said = update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text" ? update.content.text :
      update.sessionUpdate === "agent_message" && Array.isArray(update.content) ? update.content.map((b: ContentBlock) => b.type === "text" ? b.text ?? "" : "").join("") : "";
    if (turn && belongs && !turn.runEnd && said?.trim() && contextOverflow(said) && !turn.executed) {
      (turn.refusalChunks ??= []).push(update);
      return;
    }
    if (turn && !late && belongs && !turn.runEnd && (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update" || update.sessionUpdate === "agent_message" || update.sessionUpdate === "agent_thought_chunk" ||
      (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text" && update.content.text?.trim() && !contextOverflow(update.content.text)))) this.observeExecution();
    if (update.sessionUpdate === "tool_call" && typeof update.toolCallId === "string" && this.currentRun) {
      const id = update.toolCallId;
      if (!this.toolSteps.has(id)) {
        const step = this.lifecycle.step(this.source(this.currentRun.turnId), `acp:${this.currentRun.id}:${id}`, { title: update.title });
        this.toolSteps.set(id, step);
        this.toolSources.set(id, { source: step.source, run: { ...this.currentRun } });
        if (this.toolSources.size > 512) { const oldest = [...this.toolSources.keys()].find(key => !this.toolSteps.has(key)); if (oldest) this.toolSources.delete(oldest); }
      }
    }
    if ((update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") && Array.isArray(update.content)) {
      const owner = this.toolSources.get(update.toolCallId);
      if (owner) for (const ref of update.content) if (ref.type === "terminal" && typeof ref.terminalId === "string") this.terminalSources.set(ref.terminalId, { ...owner, toolCallId: update.toolCallId });
    }
    if (update.sessionUpdate === "terminal_update" && update.exitStatus) {
      const owner = this.terminalSources.get(update.terminalId);
      if (owner?.toolCallId) { this.toolSteps.get(owner.toolCallId)?.end({ status: update.exitStatus.exitCode === 0 ? "completed" : "failed" }); this.toolSteps.delete(owner.toolCallId); }
    }
    if ((update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") && ["completed", "failed", "cancelled"].includes(update.status)) {
      this.toolSteps.get(update.toolCallId)?.end({ status: update.status });
      this.toolSteps.delete(update.toolCallId);
    }
    switch (update.sessionUpdate) {
      case "user_message":
      case "user_message_chunk": {
        // Record native insertion position; the original response links its message ID to the exact batch.
        // Responses may follow idle, and a priority prompt can overtake a deferred command.
        const id = String(update.messageId ?? "");
        const pending = turn && (id !== this.echoed || origin?.messageId) ? turn.inputs.filter((i) => i.sent && !i.in) : [];
        if (id && id !== this.echoed) {
          if (pending.length && !this.insertionRuns.has(id)) this.insertionRuns.set(id, this.insertionWindow);
          this.emit({ sessionUpdate: "session_info_update", _meta: { [InsertionTrace.key]: {
            phase: "observed", backendSessionId: this.rec.backendSessionId, nativeMessageId: id,
          } } });
        }
        // The response links this native ID to its exact request, including when it arrives after idle.
        // An echo alone acknowledges input only with an explicit Hub message identity.
        const input = origin?.messageId ? pending.find(i => i.messageId === origin.messageId) : undefined;
        this.echoed = id;
        if (input) this.landed(input.batch!, this.insertionRuns.get(id), id);
        break;
      }
      case "state_update":
        if (!isStateUpdate(update)) break;
        if (Array.isArray(update.background)) this.backgroundSnapshot(update.background);
        if (update.state === "running" || update.state === "requires_action") {
          this.startRun();
          if (turn && this.currentRun?.turnId === turn.id && !turn.cancelledBy && this.reportedState !== update.state)
            this.state(update.state);
        } else if (update.state === "idle") {
          const stopReason = update.stopReason ?? "end_turn";
          this.finishRun({ stopReason, ...(stopReason === "error" ? { failure: new RpcError(update.error?.code ?? -32603, update.error?.message ?? "the agent failed", update.error?.data) } : {}) }, update._meta?.["_claude/origin"]);
          this.idle();
        }
        break;
      case "session_info_update": {
        const legacy = airSuggestions(update);
        if (legacy) {
          if (this.suggestionFormat !== "standard") { this.suggestionFormat = "air"; this.suggestions = legacy; this.notifyControls(); }
          // Suggestion metadata is ephemeral; retain unrelated metadata and the title below.
          update = { ...update, _meta: { ...update._meta } };
          delete update._meta!.promptSuggestions;
        }
        const title = typeof update.title === "string" ? conversationTitle(update.title) : "";
        if (!this.hub.agent(this.agentId).workflowOwner && !this.rec.titleEdited && title && title !== this.rec.title && !isXsbText(title)) {
          this.save({ title });
          // Native generators may publish after idle, when no further state change will refresh the client.
          this.hub.agentChanged(this.agentId);
        }
        break;
      }
      case "available_commands_update":
        this.setup.availableCommands = update.availableCommands ?? [];
        this.commandsListed.resolve();
        this.notifyControls();
        break;
      case "prompt_suggestions_update":
        this.suggestionFormat = "standard";
        this.suggestions = Array.isArray(update.suggestions) ? update.suggestions.filter((s: any) => Array.isArray(s.prompt) && s.prompt.length && s.prompt.every((b: ContentBlock) => b?.type === "text" || b?.type === "resource_link") && s.prompt.some((b: ContentBlock) => b.type === "resource_link" || b.text?.trim())) : [];
        this.notifyControls();
        return; // Ephemeral UI state; history replay must not restore stale drafts.
      case "config_option_update":
        if (Array.isArray(update.configOptions)) {
          this.setup.configOptions = update.configOptions;
          this.notifyControls();
        }
        break;
      case "compaction_update":
        if (update.status === "completed") {
          if (turn?.compacting) turn.compacting.compacted = true;
          const rec = this.hub.state.sessions.get(this.id) ?? this.rec;
          const epoch = rec.contextEpoch ?? 0;
          const ids = rec.completedCompactions?.epoch === epoch ? rec.completedCompactions.ids : [];
          const id = typeof update.compactionId === "string" && update.compactionId;
          // Adapters may enrich a completion later. Keep forwarding those updates without applying the boundary twice.
          if (id && ids.includes(id)) break;
          this.forgetGiven();
          this.used = undefined;
          this.estimated = this.standingTokens;
          this.boundary({ kind: "compacted", backend: this.hub.agent(this.agentId).backend, handoff: false }, {
            used: undefined, contextSize: this.contextSize,
            ...(id ? { completedCompactions: { epoch, ids: [...ids, id] } } : {}),
          });
          this.snapshotHints(true);
          this.notifyControls();
        }
        break;
      case "usage_update":
        this.usageRevision++;
        if (typeof update.used === "number" && Number.isFinite(update.used) && update.used >= 0) {
          // Native compaction may have removed previously delivered context.
          if (this.used !== undefined && update.used < this.used) this.forgetGiven();
          this.used = update.used;
          this.estimated = update.used;
        }
        if (typeof update.size === "number" && Number.isFinite(update.size) && update.size > 0) this.contextSize = update.size;
        this.notifyControls();
        break;
    }
    // Attribution is supplied by the hub, never trusted from backend metadata. Late output after idle stays settled.
    const run = tracked ? tracked.run && { ...tracked.run, state: this.currentRun?.id === tracked.run.id ? "running" as const : "idle" as const } : this.currentRun ? { ...this.currentRun, state: "running" as const } : this.lastRun;
    const attributed = { ...update, _meta: { ...update._meta } };
    delete attributed._meta[InsertionTrace.key];
    if (run) attributed._meta[RunExt.key] = { ...run };
    else delete attributed._meta[RunExt.key];
    this.hub.kernel.hooks.emit("acp.session_update", { agentId: this.agentId, sessionId: this.id, source: structuredClone(tracked?.source ?? this.source(run?.turnId ?? null)), update: attributed });
    if (!OWN.has(update.sessionUpdate)) this.emit(attributed);
  }

  private runStarted(): void {
    const run = this.currentRun!;
    if (this.announcedRun?.id === run.id && this.announcedRun.turnId === run.turnId) return;
    this.announcedRun = { ...run };
    this.emit({ sessionUpdate: "session_info_update", _meta: { [RunExt.key]: { ...run, state: "running" } } });
    this.hub.kernel.hooks.emit("acp.run_started", { agentId: this.agentId, sessionId: this.id, run: { ...run } });
    this.hub.kernel.hooks.emit("acp.turn_changed", { agentId: this.agentId, sessionId: this.id });
  }

  private startRun(): void {
    if (this.currentRun) return;
    const turn = this.current;
    // running is execution evidence, not an insertion receipt. A submitted first prompt can precede its receipt.
    const pendingNext = turn?.inputs.find(i => i.sent === "prompt" && !i.in && !i.runId);
    const request = turn?.runEnd ? pendingNext : turn && !turn.inserted ? turn.first : undefined;
    // Codex may start a run for an async answer just as another turn offers its first prompt.
    // Only a real insertion can give that execution to the new turn.
    const submitted = turn?.inputs.some(i => i.sent);
    const owned = turn?.started && (!turn.runEnd || pendingNext) && (turn.inserted || !this.asyncReplies && submitted);
    const run: BackendRun = { id: newId("run"), turnId: owned ? turn!.id : null };
    this.currentRun = run;
    this.insertionWindow.runId = run.id;
    // A follow-up that already started without any Hub submission cannot also be racing a future prompt.
    if (this.asyncReplies && !submitted && --this.asyncReplies.count === 0) this.asyncReplies = undefined;
    if (owned) {
      turn!.runEnd = undefined;
      // Other submitted prompts may still be held for later executions; running does not acknowledge them.
      for (const input of request?.batch ?? (request ? [request] : [])) if (input.sent && !input.in) input.runId = run.id;
    }
    const policy = run.turnId === null ? this.hub.kernel.hooks.decide("acp.pre_unowned_run", { agentId: this.agentId, sessionId: this.id, run: { ...run }, action: "show" }) : undefined;
    if (this.currentRun !== run) return;
    this.runStarted();
    // A synchronous hook can change the owner or replace the binding: cancel only this still-unowned execution.
    if (policy && this.currentRun === run && run.turnId === null && (isVeto(policy) || policy.action !== "show")) this.backend?.cancel(this.rec.backendSessionId!);
  }

  private finishRun(end: TurnEnd, origin?: unknown): void {
    const run = this.currentRun;
    if (!run) return;
    // A decision hook can synchronously close an execution before its start was announced.
    this.runStarted();
    this.closeSteps(end.stopReason);
    this.currentRun = undefined;
    this.insertionWindow.end = end;
    this.insertionWindow = {};
    this.lastRun = { ...run, state: "idle", stopReason: end.stopReason, ...(origin !== undefined ? { origin } : {}) };
    if (this.current?.id === run.turnId) this.current.runEnd = end;
    this.emit({ sessionUpdate: "session_info_update", _meta: { [RunExt.key]: { ...this.lastRun } } });
    this.hub.kernel.hooks.emit("acp.run_ended", { agentId: this.agentId, sessionId: this.id, run: { ...run }, stopReason: end.stopReason, ...(origin !== undefined ? { origin } : {}) });
    this.hub.kernel.hooks.emit("acp.turn_changed", { agentId: this.agentId, sessionId: this.id });
  }

  /** Record an update and show it to every attached client but `except`. */
  emit(update: SessionUpdate, except?: Client, sessionPatch?: Partial<SessionRec>): void {
    const file = Paths.transcript(this.agentId, this.id);
    const question = update._meta?.[Question.key] as Question | undefined;
    const durable = !!sessionPatch || update.sessionUpdate === "user_message_chunk" || !!update._meta?.[Accepted.key] ||
      !!update._meta?.[Discarded.key] || !!update._meta?.[MessageDelivery.key] || !!question || !!update._meta?.[ConversationEvent.key];
    const eventId = newId("event");
    const record = { ts: now(), eventId, update,
      ...(update.sessionUpdate === "tool_call_update" && { toolOrder: ++toolEventOrder }) };
    const initialOffset = this.hub.state.store.bytes(file);
    const indexed = question?.source === "acp" && this.hub.state.sessions.get(this.id);
    if (indexed && indexed.openForms) {
      const openForms = indexed.openForms.filter(form => form.id !== question.id);
      if (question.state === "open") openForms.push(question);
      sessionPatch = { ...sessionPatch, openForms, updatedAt: indexed.updatedAt };
    }
    if (sessionPatch) this.save(sessionPatch, { file, rec: record });
    else if (durable) this.hub.state.commit([{ file, rec: record }]);
    else this.hub.state.store.append(file, record, false);
    this.hub.state.afterCommit(() => {
      // WAL tags change physical line lengths. Resolve durable image cursors after the whole transaction landed.
      const needsOffset = update.sessionUpdate === "user_message_chunk" && update.content?.type === "image" ||
        (update._meta?.[Discarded.key] as import("@xsb/protocol").Discarded | undefined)?.content.some(block => block.type === "image");
      const offset = durable && needsOffset ? [...this.recordOffset(file, eventId)][0] ?? initialOffset : initialOffset;
      for (const client of this.clients) if (client !== except) {
        const view = client.history ? historyUpdate(update, this.id, offset, this.supplementalInput)
          : userVisibleUpdate(update, this.supplementalInput);
        if (view) client.conn.notify("session/update", { sessionId: this.id, update: view });
      }
    });
  }

  /** A host-authorized source publishes prepared Markdown into this conversation, atomically with its caller's state. */
  appendConversationEntry(id: string, source: ConversationEntry["source"], markdown: string, withdrawn?: true): void {
    const entry: ConversationEntry = { schemaVersion: 1, sessionId: this.id, id, source, markdown, ...(withdrawn && { withdrawn }) };
    this.emit({ sessionUpdate: "session_info_update", _meta: { [ConversationEvent.key]: entry } });
  }

  private *recordOffset(file: string, eventId: string): Generator<number> {
    for (const entry of this.hub.state.store.readBackwardEntries(file)) if (entry.record.eventId === eventId) {
      yield entry.offset; return;
    }
  }

  /** The state of the session's work, as its clients see it: the hub's turns, not the backend's runs. */
  private state(state: SessionState, end?: TurnEnd): void {
    this.reportedState = state;
    const error = end?.failure ? { code: end.failure instanceof RpcError ? end.failure.code : -32603, message: errorMessage(end.failure), data: (end.failure as RpcError).data } : undefined;
    const update = { sessionUpdate: "state_update", state, background: this.background, ...(end ? { stopReason: end.stopReason } : {}), ...(error ? { error } : {}) };
    for (const client of this.clients) client.conn.notify("session/update", { sessionId: this.id, update });
  }

  /** Show an input, once: when it gets into the conversation. */
  private show(input: Input): void {
    if (input.shown) return;
    input.shown = true;
    this.settled.add(input.messageId);
    this.emitInput(input);
  }

  private emitInput({ messageId, origin, content, from, deliveredAs, backendSessionId, backendMessageId }: Input): void {
    const meta = { [OriginExt.key]: { ...origin, ...(origin.turnId || this.current ? { turnId: origin.turnId ?? this.current!.id } : {}) },
      ...(backendSessionId && backendMessageId ? { [InsertionTrace.key]: { phase: "linked", backendSessionId, nativeMessageId: backendMessageId } } : {}), ...(deliveredAs ? { [DeliveredAs.key]: deliveredAs } : {}) };
    const except = from?.echo ? undefined : from;
    for (const block of content) {
      this.emit({ sessionUpdate: "user_message_chunk", content: block, messageId, _meta: meta }, except);
    }
  }

  /**
   * The user's message, accepted: recorded as waiting, so that what the user sees of it (also after a restart) is
   * what became of it: waiting, in the conversation, or discarded (docs/TURN-LIFECYCLE.md 4).
   */
  accept(messageId: string, origin: OriginMeta, content: ContentBlock[], from?: Client): void {
    if (this.settled.has(messageId) || this.accepted.has(messageId)) return;
    this.hub.state.afterCommit(() => this.accepted.add(messageId));
    // A client that did not opt in to its own input (`OriginExt`) is not sent it, as in plain ACP.
    this.emit({ sessionUpdate: "session_info_update", _meta: { [Accepted.key]: { messageId, origin, content } } } as SessionUpdate, from?.echo ? undefined : from);
  }

  /**
   * The user's message ended before it was this session's input (refused, expired, abandoned, dropped on a restart):
   * recorded as discarded, once. Its content is in its `Accepted` record.
   */
  unaccepted(messageId: string, reason: DiscardReason, detail?: string): void {
    if (this.settled.has(messageId)) return;
    // Restart already committed the discard projection with its ledger entry.
    if (this.hub.state.ledger.get(messageId)?.discardReason === "interrupted") {
      this.settled.add(messageId); return;
    }
    this.settled.add(messageId);
    this.emit({ sessionUpdate: "session_info_update", _meta: { [Discarded.key]: { messageId, origin: { kind: "user", messageId }, content: [], reason, ...(detail ? { detail } : {}) } } } as SessionUpdate);
  }

  /** The insertion of a message this session holds (queued, carried or in the running turn), to wait on. */
  insertionOf(messageId: string): Promise<void> | undefined {
    return [...this.queue, ...this.carried, ...(this.current?.inputs ?? [])].find((i) => i.messageId === messageId)?.inserted.promise;
  }

  // ---- owed: the user's messages that failed to get to the model ----------------

  private owedFile(messageId: string): string {
    return path.join(this.hub.paths.dir, "agents", this.agentId, "context", `owed-${messageId.replace(/[^\w.-]/g, "_")}.json`);
  }

  /**
   * The user sends an owed message again, as a message of its own: it is no longer owed. One that already went to the
   * model with a later message, or is on its way there, is not sent twice.
   */
  resend(messageId: string, as: string): void {
    if ((this.rec.redelivered ?? []).includes(messageId)) {
      throw new RpcError(-32602, "This message already reached the model with a later message; it is not sent again.", { errorKind: "already_redelivered" });
    }
    if ((this.rec.owed ?? []).includes(messageId)) {
      this.save({ owed: this.rec.owed!.filter((id) => id !== messageId) });
      fs.rmSync(this.owedFile(messageId), { force: true });
    }
    // Recorded, so that the transcript (also after a restart) no longer says it will be given with the next message.
    this.emit({ sessionUpdate: "session_info_update", _meta: { [Discarded.key]: { messageId, origin: { kind: "user", messageId }, content: [], owed: false, resentAs: as } } } as SessionUpdate);
  }

  /**
   * Record, and show, that the model never saw this input (see `Discarded` in @xsb/protocol); `why` it did not. The
   * user's input that failed to get there (not stopped, not too large) is owed: it goes with the user's next message.
   */
  private discard(input: Input, why?: unknown, reason?: DiscardReason): void {
    if (input.receipted) return; // A failed replacement context cannot invalidate the original insertion receipt.
    const { messageId, origin, content } = input;
    const kind = (why as RpcError | undefined)?.data && typeof (why as RpcError).data === "object" ? ((why as RpcError).data as { errorKind?: string }).errorKind : undefined;
    reason ??= this.userStopping || !why || (why instanceof RpcError && why.code === RpcError.CANCELLED) ? "stopped"
      : kind === "execution_uncertain" ? "uncertain" : kind === "input_too_large" ? "too_large" : /Target turn has ended or changed/.test(errorMessage(why)) ? "expired" : "failed";
    const owed = false;
    if (this.settled.has(messageId) && !input.shown) return void this.receipt(input, false, why);
    this.settled.add(messageId);
    const detail = why && reason !== "stopped" ? errorMessage(why) : undefined;
    this.hub.state.atomic(() => {
    this.emit({ sessionUpdate: "session_info_update", _meta: { [Discarded.key]: { messageId, origin, content, reason, ...(detail ? { detail } : {}), ...(owed ? { owed } : {}) } } } as SessionUpdate);
    this.receipt(input, false, why);
    });
  }

  /** The receipt of an input: it is in the conversation, or it never will be. Its sender learns which. */
  private receipt(input: Input, inserted: boolean, why: unknown = RpcError.cancelled()): void {
    if (inserted && input.receipted) {
      for (const provider of input.promptProviders ?? []) provider.auditInsertion?.(this, input);
      return;
    }
    const about = { agentId: this.agentId, sessionId: this.id, from: fromOf(input.origin), ...(input.origin.taskId ? { taskId: input.origin.taskId } : {}) };
    const unknown = !inserted && (why as RpcError)?.data && ((why as RpcError).data as any).errorKind === "execution_uncertain";
    this.hub.state.atomic(() => {
      this.hub.kernel.mark(input.messageId, inserted ? "inserted" : unknown ? "insertion_uncertain" : "discarded_unseen", about);
      if (inserted) {
        for (const provider of input.promptProviders ?? []) provider.auditInsertion?.(this, input);
        this.show(input);
      }
      this.hub.state.afterCommit(() => {
        this.hub.kernel.hooks.emit("message.insertion_receipt", { messageId: input.messageId, about, inserted, outcome: inserted ? "inserted" : unknown ? "unknown" : "not_inserted" });
        if (inserted) {
          input.receipted = true;
          if (input.provider && this.current?.inputs.includes(input)) this.hub.sessionProviders.get(input.provider)?.inserted?.(this, input.messageId);
          input.inserted.resolve();
        } else {
          if (users(input)) this.userInputDiscarded(input.messageId);
          input.inserted.reject(why);
        }
        if (this.sendingHead === input) { this.sendingHead = undefined; this.publishQueue(); }
      });
    });
  }

  // ---- turns --------------------------------------------------------------

  /** Queue input as a turn of its own (`first`: ahead of what waits; the user's). Resolves once it is inserted. */
  enqueue(req: TurnRequest, first = false): Input {
    const input = inputOf(req);
    if (users(input) && this.priorityTaskId) input.joinsTaskId = this.priorityTaskId;
    if (first) this.queue.unshift(input);
    else this.queue.push(input);
    this.accept(input.messageId, input.origin, input.content, input.from);
    this.publishQueue();
    this.pump();
    return input;
  }

  /** Take queued mail back out before it runs. */
  withdraw(match: (item: MailItem) => boolean): MailItem[] {
    const taken: MailItem[] = [];
    this.queue = this.queue.filter((q) => {
      if (!q.item || !match(q.item)) return true;
      taken.push(q.item);
      if (q.item.taskId === this.priorityTaskId) this.priorityTaskId = undefined;
      this.discard(q, RpcError.cancelled(), "stopped");
      return false;
    });
    this.publishQueue();
    return taken;
  }

  /**
   * Start the next turn, when there is input for one and none runs. What the user said that a stop kept from the
   * model goes first, as a turn of its own, once something else is to run (docs/DESIGN.md 3.1, 8).
   */
  pump(): void {
    // While the hub stops, nothing starts: what waits is in the inbox, and runs on the next start.
    if (this.userStopping || this.current || this.hub.stopping || this.sendingHead || this.queue[0]?.cancelling) return;
    if (!this.available) {
      for (const input of [...this.queue.splice(0), ...this.carried.splice(0)]) this.discard(input);
      return;
    }
    // The provider can revoke a queued input while the preceding turn occupies this session.
    while (this.queue.length) {
      const input = this.queue[0];
      if (!this.acceptsInput(input.provider, input.messageId)) this.expireInput(this.queue.shift()!);
      else if (input.item && this.hub.kernel.settleTerminalInput(input.item)) this.discard(this.queue.shift()!);
      else break;
    }
    if (!this.queue.length) return;
    if (this.priorityTaskId) {
      const task = this.hub.state.tasks.get(this.priorityTaskId);
      if (!task || task.stopping || isTerminal(task.status)) this.priorityTaskId = undefined;
    }
    if (this.priorityTaskId) {
      const index = this.queue.findIndex((i) => i.item?.taskId === this.priorityTaskId);
      if (index < 0) return;
      const first = this.queue.splice(index, 1)[0];
      const more = this.queue.filter((i) => i.joinsTaskId === this.priorityTaskId);
      this.queue = this.queue.filter((i) => i.joinsTaskId !== this.priorityTaskId);
      this.priorityTaskId = undefined;
      return void this.run(first, more);
    }
    if (this.carried.length) {
      const [first, ...more] = this.carried.splice(0);
      return void this.run(this.users(again(first)), more);
    }
    void this.run(this.users(this.queue.shift()!));
  }

  private async run(first: Input, more: Input[] = []): Promise<void> {
    // A new Hub assignment must never receive an answer addressed to an earlier turn's question. Background work's
    // questions are addressed to no turn and stay open.
    this.hub.elicitations?.cancel(this, "turn");
    this.suggestions = [];
    this.notifyControls();
    const turn: Turn = { id: newId("turn"), protected: [first, ...more].some(users), first, inputs: [first, ...more], order: [first, ...more], held: [...more], inserted: false, items: itemsOf([first, ...more]), started: false, done: deferred() };
    turn.recoveryAttempts = this.rec.contextRecovery?.messageId === first.messageId ? this.rec.contextRecovery.attempts : 0;
    turn.taskIds = this.hub.kernel.openTasks(this.id).filter((t) => !t.stopping).map((t) => t.id);
    this.current = turn;
    this.lifecycle.emit("turn.started", this.source(), { protected: turn.protected, taskIds: turn.taskIds });
    this.turnChanged();
    this.publishQueue();
    this.hub.agentChanged(this.agentId);
    this.state("running");
    if (this.rec.contextExecution?.messageId === first.messageId) {
      first.receipted = ["inserted", "seen"].includes(this.hub.state.ledger.get(first.messageId)?.state ?? "");
      first.shown = first.receipted;
      return this.end({ stopReason: "error", failure: new RpcError(-32603,
        "This interrupted input had already produced output or invoked tools. Verify its results before continuing; xSB did not replay it.", { errorKind: "execution_uncertain" }) });
    }
    try {
      const backend = await this.ensureBackend();
      if (this.current !== turn || turn.cancelledBy) {
        if (this.current === turn) this.end({stopReason:"cancelled"});
        return;
      }
      const assignment = this.hub.workflows?.model(this);
      if (assignment) {
        const options = this.setup.configOptions;
        const option = Array.isArray(options) && options.find(o => o.category === "model" || optionId(o) === "model");
        const configId = this.rec.workflowModel?.configId ?? optionId(option || undefined) ?? "model";
        const saved = this.rec.selectedConfig?.[configId];
        const baseline = this.rec.workflowModel ? this.rec.workflowModel.baseline : (saved ?? option?.currentValue);
        const model = assignment.requested ?? assignment.inherited?.[configId] ?? baseline;
        if (model && model !== (saved ?? option?.currentValue)) {
          const response = await backend.conn.request("session/set_config_option",{sessionId:this.rec.backendSessionId,configId,type:"id",value:model});
          if (this.current !== turn || turn.cancelledBy) {
            if (this.current === turn) this.end({stopReason:"cancelled"});
            return;
          }
          this.setup = {...this.setup,...response};
          this.save({selectedConfig:{...this.rec.selectedConfig,[configId]:model}, workflowModel:{configId,baseline}});
          this.notifyControls();
        } else if (!model && this.rec.workflowModel) {
          // An adapter may omit its default. Restore it with a new backend context
          // and the standard handoff when a revised definition drops its model.
          const selectedConfig = {...this.rec.selectedConfig};
          delete selectedConfig[configId];
          backend.close?.(this.rec.backendSessionId!);
          this.hub.backends.stop(this.agentId);
          this.hub.rotateBridge(this);
          this.backend = undefined;
          this.save({backendSessionId:undefined,renew:true,workflowModel:undefined,selectedConfig});
          await this.ensureBackend();
        }
      }
    } catch (e) {
      if (this.current === turn) this.end({ stopReason: "error", failure: e });
      return;
    }
    // Stopped meanwhile: it ended already, or ends now.
    if (this.current !== turn) return;
    if (turn.cancelledBy) return this.end({ stopReason: "cancelled" });
    if (!this.currentBatch(turn, turn.inputs).length) return this.end({ stopReason: "cancelled" });
    first = turn.first;
    turn.held = turn.held.filter(i => i !== first);
    turn.openingPrompt = "withInbox";
    turn.started = true;
    this.send([first, ...turn.held.splice(0)]);
  }

  /**
   * Give input through standard ACP session/prompt, including input offered to active work.
   * Only the turn's first prompt carries more than one input: its inbox comes with it.
   */
  private send(batch: Input[]): void {
    const turn = this.current!;
    // A synchronous control transaction can revoke an input after preparing a steer.
    // Render, record the offer, and call ACP against the committed state.
    this.hub.state.afterCommit(() => {
      if (this.current === turn && !turn.cancelledBy) this.submit(turn, batch);
    });
  }

  private submit(turn: Turn, batch: Input[]): void {
    batch = this.currentBatch(turn, batch.filter(i => turn.inputs.includes(i)));
    if (!batch.length) {
      if (!turn.inputs.length && !turn.inserted) this.end({ stopReason: "cancelled" });
      return;
    }
    if (this.sendingBatch) {
      for (const input of batch) {
        if (!turn.held.includes(input)) turn.held.push(input);
        this.deliveryView(input, "waiting");
      }
      return;
    }
    const backend = this.backend;
    if (!backend) return this.end({ stopReason: "error", failure: new Error("the agent program is gone") });
    const sessionId = this.rec.backendSessionId!;
    const policy = this.hub.policy(this.agentId);
    const opening = turn.openingPrompt && batch.includes(turn.first);
    const providers = [...this.hub.sessionProviders];
    const context: ContentBlock[] = [];
    for (const input of batch) input.promptProviders = undefined;
    if (opening) {
      for (const [, provider] of providers) {
        const body = provider.context?.(this, turn);
        if (body) {
          context.push(assistantOnly(text(body)));
          (turn.first.promptProviders ??= new Set()).add(provider);
        }
      }
      if (turn.openingPrompt === "withInbox") {
        const reserved = this.standingTokens + policy.reserveTokens + contentTokens(batch.flatMap(i => i.content)) +
          contentTokens(this.prefaces.map(text)) + contentTokens(context);
        const digest = this.hub.delivery.digest(this, Math.max(0, policy.promptTokens - reserved)).map(inputOf);
        turn.inputs.splice(1, 0, ...digest);
        turn.order!.splice(1, 0, ...digest);
        turn.items.push(...itemsOf(digest));
        batch.splice(1, 0, ...digest);
        turn.openingPrompt = "context";
      }
    }
    for (const input of batch) this.deliveryView(input, "sending");
    if (this.handoffPreface && this.prefaces.includes(this.handoffPreface)) {
      const left = policy.promptTokens - policy.reserveTokens - this.standingTokens - contentTokens(batch.flatMap((i) => i.content)) -
        contentTokens(this.prefaces.filter((p) => p !== this.handoffPreface).map(text)) - contentTokens(context);
      if (textTokens(this.handoffPreface) > left && this.rec.contextCheckpoint) {
        const file = contextFile(this.agentId, this.rec.contextCheckpoint);
        const shorter = left >= 512 ? boundedText(this.hub.paths, this.agentId,
          fs.readFileSync(path.join(this.hub.paths.project, file), "utf8"), left) :
          `[xsb] Historical handoff file: ${file}. Look up earlier work here when needed.`;
        this.prefaces = this.prefaces.map((p) => p === this.handoffPreface ? shorter : p);
        this.handoffPreface = shorter;
      }
    }
    const content = [...this.prefaces.map(p => assistantOnly(text(p))), ...context, ...batch.flatMap(i => {
      if (!users(i)) return i.content;
      const given = this.spill(i.content, policy);
      const scopes: ContentBlock[] = [];
      for (const [, provider] of providers) {
        const scope = provider.userScope?.(this, turn, i);
        if (scope) {
          scopes.push(assistantOnly(text(scope)));
          (i.promptProviders ??= new Set()).add(provider);
        }
      }
      i.deliveredAs = deliveredAs(i.content, given, scopes.length > 0, backend.caps.image);
      return [...scopes, ...given];
    })];
    // Preparation can emit updates that revoke an input or unregister a contributor.
    const current = this.currentBatch(turn, batch);
    if (current.length !== batch.length || providers.some(([name, provider]) => this.hub.sessionProviders.get(name) !== provider))
      return this.submit(turn, current);
    const tokens = contentTokens(content);
    if (tokens + this.standingTokens + policy.reserveTokens > policy.promptTokens) {
      const error = new RpcError(-32602, "This input exceeds the agent's prompt budget. The original is preserved in the conversation; split the input or reference a file.", { errorKind: "input_too_large" });
      if (turn.inserted) {
        for (const input of batch) { this.drop(input); this.discard(input, error); }
        this.hub.kernel.ack(itemsOf(batch).map((m) => m.id));
        return;
      }
      turn.started = false;
      return this.end({ stopReason: "error", failure: error });
    }
    if (!turn.inserted && !turn.recovering && this.rec.compact) return void this.recover(turn, new Error(
      "The conversation reached its context limit at the end of its last turn."), false);
    if (!turn.inserted && !turn.recovering && !this.prefaces.length && !context.length && (this.used ?? 0) > 0) {
      const limit = this.contextLimit();
      const projected = this.estimated + tokens + policy.reserveTokens;
      if (projected > limit) return void this.recover(turn, new Error(
        `Before submission, projected context of ${projected} tokens exceeds the local renewal limit of ${limit} ` +
        `(estimated ${this.estimated} + input ${tokens} + reserve ${policy.reserveTokens}, last reported ${this.used})`), false);
    }
    // They go with this batch; they are spent once it is in (`landed`), and come back if it is not (`refused`).
    const carried = this.prefaces;
    this.prefaces = [];
    if (opening) turn.openingPrompt = undefined;
    for (const input of batch) input.prefaces = carried;
    this.estimated += tokens;
    if (this.rec.backendFresh || !this.rec.conversed) this.save({ backendFresh: undefined, conversed: true });
    for (const input of batch) {
      input.batch = batch; input.sent = "prompt"; input.backendSessionId = sessionId;
      input.origin = { ...input.origin, turnId: turn.id };
      if (input.targetTurnId && this.currentRun?.turnId === turn.id) input.runId = this.currentRun.id;
    }
    // The tasks are the executor's before tools or output can arrive.
    this.hub.state.atomic(() => {
      this.hub.delivery.given(itemsOf(batch));
      this.hub.kernel.offered(batch.map(input => ({ messageId: input.messageId, about: { agentId: this.agentId, sessionId: this.id, from: fromOf(input.origin), ...(input.origin.taskId ? { taskId: input.origin.taskId } : {}) } })), sessionId, batch[0].messageId);
    });
    this.sendingBatch = batch;
    this.insertionRuns.clear();
    const given = this.current === turn && !turn.cancelledBy && !this.hub.stopping && !this.hub.kernel.sourceStopped({ agentId: this.agentId, sessionId: this.id })
      ? backend.prompt(sessionId, content, { ...batch[0].origin, turnId: turn.id })
      : Promise.reject(RpcError.cancelled());
    given.then(
      (messageId) => {
        if (this.backend === backend && this.rec.backendSessionId === sessionId) {
          const run = this.sendingBatch === batch ? this.insertionRuns.get(messageId) : undefined;
          this.landed(batch, run, messageId);
        }
      },
      (e) => {
        if (this.backend === backend && this.rec.backendSessionId === sessionId) {
          if (this.sendingBatch === batch) this.sendingBatch = undefined;
          this.refused(batch, e);
          if (this.current === turn && !turn.cancelledBy && !turn.recovering) {
            for (const input of turn.held.splice(0)) this.send([input]);
            this.publishQueue();
          }
        }
      },
    );
    this.publishQueue();
  }

  /**
   * Input got into the conversation: the backend showed it, or answered the prompt it was. What the hub held until
   * the turn's first got in goes now, each on its own.
   */
  private landed(batch: Input[], insertionRun?: InsertionWindow, backendMessageId?: string): void {
    const turn = this.current;
    // In already, or its turn is over: what became of it was settled then.
    if (!turn || !batch.every((i) => turn.inputs.includes(i) && i.sent && !i.in)) {
      for (const input of batch) if (!input.receipted && input.backendSessionId === this.rec.backendSessionId &&
        this.hub.state.ledger.get(input.messageId)?.state === "insertion_uncertain") {
        input.backendMessageId = backendMessageId;
        input.in = true;
        this.receipt(input, true);
      }
      return;
    }
    if (insertionRun?.runId) for (const input of batch) input.runId = insertionRun.runId;
    if (backendMessageId) for (const input of batch) input.backendMessageId = backendMessageId;
    // A later prompt held by the backend belongs to the next execution of this same logical turn. The first
    // prompt's receipt may simply follow the idle of its own execution, in which case its end must be retained.
    if (turn.runEnd && !turn.cancelledBy && batch.every(i => i.runId !== this.lastRun?.id)) turn.runEnd = undefined;
    // A native echo can precede its response and the whole execution can finish in between.
    // Correlation settles that completed execution without inventing a new run or retagging old output.
    if (!turn.runEnd && insertionRun?.end && this.currentRun?.turnId !== turn.id) turn.runEnd = insertionRun.end;
    turn.inserted = true;
    if (this.asyncReplies?.turnId !== turn.id) this.asyncReplies = undefined;
    // Input inserted into an autonomous execution claims it from this point; earlier output keeps its null owner.
    if (this.currentRun?.turnId === null && !turn.runEnd && !turn.cancelledBy) {
      this.currentRun.turnId = turn.id;
      this.runStarted();
    }
    if (this.currentRun?.turnId === turn.id) for (const input of batch) input.runId = this.currentRun.id;
    if (this.rec.contextHandoffPending) this.save({ contextHandoffPending: undefined });
    const moved = this.rec.migratedFrom;
    if (moved && moved.pending !== false && batch.some(i => i.prefaces?.includes(migrationPreface(this.agentId, moved)))) {
      this.save({ migratedFrom: { ...moved, pending: false } });
    }
    for (const input of batch) {
      input.in = true;
      this.take(input.gives);
      this.receipt(input, true);
    }
    if (this.sendingBatch === batch) {
      this.sendingBatch = undefined;
      this.insertionRuns.clear();
    }
    for (const input of turn.held.splice(0)) this.send([input]);
    this.publishQueue();
    if (this.runEndedFor(turn)) this.idle();
  }

  /**
   * The backend did not take input. Not taken for a stop (-32800), it is left out of the turn (`leave`); refused for
   * another reason, its sender is told why, and a turn that has nothing in the conversation yet fails with it.
   */
  private refused(batch: Input[], e: unknown): void {
    const turn = this.current;
    if (!turn || !batch.every((i) => turn.inputs.includes(i) && i.sent && !i.in)) return;
    if (e instanceof RpcError && e.code === RpcError.CANCELLED) {
      this.hub.kernel.declined(batch.map((i) => i.messageId));
      this.restorePrefaces(batch);
      for (const input of batch) this.leave(input);
      return this.settle();
    }
    if (e instanceof RpcError && e.code === CONNECTION_CLOSED) return this.end({ stopReason: "error", failure: new RpcError(CONNECTION_CLOSED,
      "The connection ended before insertion could be confirmed. The original input was preserved; verify the outcome before continuing.", { errorKind: "execution_uncertain" }) });
    if (contextOverflow(e) && this.canRecover(turn)) return void this.recover(turn, e);
    const failure = e;
    // What came in front of it (instructions, a handoff) was not given: it goes in front of the next prompt.
    this.restorePrefaces(batch);
    if (!turn.inserted) {
      // The turn could not begin: what it was to begin with fails with it, its tasks too (kept in `items`).
      for (const input of batch) {
        input.sent = undefined;
        turn.inputs = turn.inputs.filter((i) => i !== input);
        this.discard(input, failure);
      }
      return this.end({ stopReason: "error", failure });
    }
    for (const input of batch) {
      this.drop(input);
      this.discard(input, failure);
    }
    this.hub.kernel.ack(itemsOf(batch).map((m) => m.id));
  }

  /**
   * The user's input as the model is given it: a text block too large for the prompt budget (a huge paste) is saved,
   * whole, to a file in the agent's context folder, and the model gets its beginning and the file's path to read the
   * rest from. The transcript keeps what the user sent; nothing of it is lost or rejected for its size.
   */
  private spill(content: ContentBlock[], policy: ReturnType<Hub["policy"]>): ContentBlock[] {
    // Room for this input: half of what the prompt budget leaves. Its largest text blocks are saved first, until
    // what remains fits; one block over the room on its own is always saved.
    const room = Math.max(2048, Math.floor((policy.promptTokens - policy.reserveTokens - this.standingTokens) / 2));
    const out = [...content];
    const largest = out.map((block, i) => ({ i, tokens: block.type === "text" ? textTokens(block.text ?? "") : 0 }))
      .filter((x) => x.tokens > PASTE_EXCERPT_BYTES / 2).sort((a, b) => b.tokens - a.tokens);
    for (const { i } of largest) {
      if (contentTokens(out) <= room) break;
      const whole = out[i].text ?? "";
      const { file } = contextRef(this.hub.paths, this.agentId, whole);
      const head = Buffer.from(whole, "utf8").subarray(0, PASTE_EXCERPT_BYTES).toString("utf8").replace(/\uFFFD$/, "");
      out[i] = { ...out[i], text: `[xsb] The user's input was too large to give in full (${whole.length.toLocaleString("en")} characters). ` +
        `It is saved whole at ${file}; read that file for all of it. It begins:\n\n${head}\n\n[… continues in ${file}]` };
    }
    return out;
  }

  /** Standing instructions and handoffs from an unaccepted offer carry over to the next prompt. */
  private restorePrefaces(batch: Input[]): void {
    const owed = (batch[0]?.prefaces ?? []).filter(p => !this.prefaces.includes(p));
    this.prefaces = [...owed, ...this.prefaces];
    for (const input of batch) input.prefaces = undefined;
  }

  /** The backend's work is idle. It ends the turn, unless none of the turn is in the conversation yet. */
  private idle(): void {
    const turn = this.current;
    if (!turn || !this.runEndedFor(turn)) return;
    // The work that ended was not this turn's: the backend has not taken its first input yet.
    if (!turn.inserted && !turn.cancelledBy) return;
    // A prompt receipt can follow idle. Wait for it on normal completion and stop; a failed execution instead
    // cancels and fences the unanswered requests in end(), so a broken backend cannot hold the turn forever.
    if (!turn.runEnd?.failure && turn.inputs.some((i) => i.sent === "prompt" && !i.in)) {
      if (turn.inputs.some(i => i.sent === "prompt" && !i.in && !i.targetTurnId)) return;
      const end = turn.runEnd;
      // Drain responses already received with idle. A targeted append cannot hold its turn open
      // solely to become a later execution; if still unconfirmed, end() fences the old binding.
      setImmediate(() => {
        if (this.current === turn && turn.runEnd === end && this.runEndedFor(turn) &&
          !turn.inputs.some(i => i.sent === "prompt" && !i.in && !i.targetTurnId)) this.end(end ?? { stopReason: "cancelled" });
      });
      return;
    }
    this.end(turn.runEnd ?? { stopReason: "cancelled" });
  }

  /** After a stop or a refusal: a turn that has nothing in the conversation or on its way ends at once; else at the backend's idle. */
  private settle(): void {
    const turn = this.current;
    if (!turn) return;
    if (!turn.inserted && !turn.inputs.some((i) => i.sent)) return this.end({ stopReason: "cancelled" });
    if (this.runEndedFor(turn)) this.idle();
  }

  /**
   * Only the end of an owned execution ends this turn. A stop before execution can finish once the backend is idle.
   */
  private runEndedFor(turn: Turn): boolean {
    return !!turn.runEnd || (!this.currentRun && !!turn.cancelledBy);
  }

  /** Take input out of the running turn. */
  private drop(input: Input): void {
    const turn = this.current;
    if (!turn) return;
    turn.inputs = turn.inputs.filter((i) => i !== input);
    turn.held = turn.held.filter((i) => i !== input);
    if (input.item) turn.items = turn.items.filter((m) => m !== input.item);
  }

  /**
   * Input that did not get into the conversation, and will not in this turn. The user's is kept, unanswered, for the
   * next turn (docs/DESIGN.md 3.1, 7). Mail waits for a turn of its own; unless the kernel took it back meanwhile (its
   * task was stopped).
   */
  private leave(input: Input, carry = false): void {
    const turn = this.current;
    this.drop(input);
    input.sent = undefined;
    if (this.userStopping) return this.discard(input);
    if (input.targetTurnId) {
      if (input.item) this.hub.kernel.ack([input.item.id]);
      return this.discard(input, new Error("Target turn has ended or changed."));
    }
    if (carry && users(input)) return void this.carried.push(input);
    if (!users(input) && (!input.item || !this.hub.state.mail.has(input.item.id))) return this.discard(input);
    if (turn) (turn.recovered ??= []).push(input);
  }

  private end(end: TurnEnd): void {
    const turn = this.current;
    if (!turn) return;
    const source = this.source(turn.id);
    if (end.failure && contextOverflow(end.failure) && this.canRecover(turn)) return void this.recover(turn, end.failure);
    if (this.currentRun?.turnId === turn.id) this.finishRun(end);
    if (!turn.cancelledBy) for (const update of turn.refusalChunks ?? []) this.emit(update);
    turn.refusalChunks = [];
    // The backend may report idle before the deferred halt hook runs. The committed
    // stop still owns this turn, including its unread input.
    if (!end.failure && !turn.cancelledBy && this.hub.kernel.sourceStopped({ agentId: this.agentId, sessionId: this.id })) {
      turn.cancelledBy = "hub";
      end = { ...end, stopReason: "cancelled" };
    }
    this.hub.permissions.cancel(this, "turn");
    // Session-scoped async questions can still be answered in an idle main conversation.
    // Task attempts, stops, failures and backend replacement always retire their pending requests.
    if (this.hub.elicitations) {
      const retainAsync = !turn.cancelledBy && !end.failure && end.stopReason === "end_turn" &&
        !this.hub.agent(this.agentId).workflowOwner;
      this.hub.elicitations.cancel(this, retainAsync ? "blocking" : "turn");
    }
    // What is not in the conversation: on its way, or held by the hub.
    const out = turn.inputs.filter((i) => !i.in);
    const order = turn.order ?? [...turn.inputs];
    const expiredAppend = out.some((i) => i.targetTurnId);
    // Only an append the backend was given can still surface in a later turn; one the hub held never reached it.
    const expiredAppendSent = out.some((i) => i.targetTurnId && i.sent);
    // Failed with input given and not answered: the backend may still have it, and run it. It is given again (`again`),
    // so the old backend is fenced first, as after a stop: one copy only ever reaches the model. (Read before `leave`
    // forgets what was sent.)
    const unanswered = !!end.failure && turn.started && out.some((i) => i.sent);
    // A prompt the turn ends without having in the conversation took prefaces along: they are owed still.
    const unsent = out.find((i) => i.sent && i.prefaces);
    if (unsent) this.restorePrefaces(unsent.batch ?? [unsent]);
    let next: Input[] = [];
    if (!turn.started && end.failure && !this.hub.stopping) {
      // It never reached the backend: nothing else will run what it brought (its tasks fail with it).
      for (const input of out) this.discard(input, end.failure);
    } else if (!turn.started && end.failure) {
      // While the hub stops, what never reached the backend stays in the inbox and runs on the next start.
      for (const input of out) this.leave(input);
    } else {
      // Stopped or failed: the backend drops what it did not take. Ended: it runs it next, a turn of its own (3.1, 5).
      if (turn.cancelledBy || end.failure || !turn.started || expiredAppend) for (const input of out) {
        if (input.sent && ((end.failure as RpcError)?.data && ((end.failure as RpcError).data as any).errorKind === "execution_uncertain" ||
          turn.cancelledBy === "user" && this.hub.state.ledger.get(input.messageId)?.offered)) {
          this.drop(input); this.discard(input, new RpcError(-32603, "Sending was interrupted before confirmation.", { errorKind: "execution_uncertain" }), "uncertain");
        } else this.leave(input);
      }
      else next = out;
    }
    const recovered = (turn.recovered ?? []).sort((a, b) => order.indexOf(a) - order.indexOf(b));
    this.queue.unshift(...recovered.map(again));
    if (turn.started || !end.failure) {
      turn.inputs = turn.inputs.filter((i) => i.in);
      turn.items = itemsOf(turn.inputs);
    }
    this.current = undefined;
    this.sendingBatch = undefined;
    this.publishQueue();
    this.turnChanged();
    if (unanswered && this.backend) this.backend.cancel(this.rec.backendSessionId!);
    // Turn isolation holds once cancelled work reports idle; a failure's unanswered input is not awaited, so it is
    // fenced whatever the backend promises.
    if ((unanswered || turn.cancelledBy && !this.backend?.caps.orderedCancellation) && this.backend) {
      // Untagged old MCP requests of stopped work cannot be distinguished after a new turn begins on the same bridge.
      // Fence the old transport/token; resume the saved session in a new process to retain backend history.
      // A turn that ended normally has no such requests: its backend reported the end after every tool call returned,
      // so the process, and its prompt cache, stay.
      this.backend.close?.(this.rec.backendSessionId!);
      this.hub.rotateBridge(this);
      this.hub.backends.stop(this.agentId);
      this.backend = undefined;
    }
    if (expiredAppendSent && !turn.cancelledBy && this.backend) {
      // Normal cancellation has already confirmed idle and settled prompt receipts:
      // keep that conversation and its tools, including image context. An unread
      // targeted append on normal completion still needs isolation before new work.
      this.backend.cancel(this.rec.backendSessionId!);
      this.backend.close?.(this.rec.backendSessionId!);
      this.hub.rotateBridge(this);
      this.hub.backends.stop(this.agentId);
      this.backend = undefined;
      this.save({ backendSessionId: undefined, renew: "isolated" });
    }
    if (this.used !== undefined && (this.used !== this.rec.used || this.contextSize !== this.rec.contextSize)) this.save({ used: this.used, contextSize: this.contextSize });
    // While the hub stops, nothing is acknowledged: the turn runs again on the next start.
    if (!this.hub.stopping) {
      if (end.failure) this.hub.log(`${this.agentId}/${this.id}: turn failed: ${errorMessage(end.failure)}`);
      // Its failure goes into the transcript, where the user sees it: the prompt that started it may have been answered long ago.
      if (end.failure) this.emit({ sessionUpdate: "session_info_update", _meta: { [TurnFailure.key]: { turnId: turn.id, message: errorMessage(end.failure), data: (end.failure as RpcError).data } } } as SessionUpdate);
      this.hub.state.atomic(() => {
        this.hub.state.afterCommit(() => this.lifecycle.emit("turn.ended", source, { stopReason: end.stopReason, failed: !!end.failure }));
        this.hub.state.afterCommit(() => this.hub.kernel.hooks.emit("acp.turn_ended", { agentId: this.agentId, sessionId: this.id, turnId: turn.id, stopReason: end.stopReason, failed: !!end.failure }));
        for (const provider of this.hub.sessionProviders.values()) provider.ended?.(this, turn, end);
        this.hub.delivery.turnEnded(this, turn, end);
        this.hub.state.afterCommit(() => this.hub.agentChanged(this.agentId));
      });
    }
    if (this.hub.stopping) this.lifecycle.emit("turn.ended", source, { stopReason: end.stopReason, failed: !!end.failure, shutdown: true });
    this.state("idle", end);
    turn.done.resolve(end);
    this.releaseUserStop(false);
    if (!end.failure) this.save({ contextRecovery: undefined });
    if (next.length && !this.hub.stopping) return this.resume(next,turn);
    this.renewIfLong(end.failure);
    this.pump();
  }

  /** Only an explicit refusal with no observed output/tools may replay. No task failure/notification is published yet. */
  private canRecover(turn: Turn): boolean {
    return !turn.cancelledBy && !turn.recovering && !turn.executed && !this.hub.stopping && !this.userStopping &&
      !this.hub.kernel.sourceStopped({ agentId: this.agentId, sessionId: this.id }) &&
      !turn.inputs.some((i) => i.targetTurnId) && (turn.recoveryAttempts ?? 0) < this.hub.policy(this.agentId).recoveryAttempts;
  }

  /**
   * Give the turn's input again on a context that fits: first the backend compacts the conversation in its own session
   * (`compactNative`); only if it cannot does the conversation go on in a new backend session with a handoff.
   */
  private async recover(turn: Turn, error: unknown, failed = true): Promise<void> {
    if (this.current !== turn || turn.recovering) return;
    turn.recovering = true;
    this.sendingBatch = undefined;
    this.finishRun({ stopReason: "error", failure: error });
    turn.refusalChunks = [];
    turn.started = false;
    if (failed) turn.recoveryAttempts = (turn.recoveryAttempts ?? 0) + 1;
    const used = this.used;
    // This is a conservative renewal policy from observed rejection, not a discovered API capacity.
    const renewAt = failed && used && used > 8192 ? Math.floor(used * 0.7) : this.rec.contextRenewAt;
    this.save({ contextRenewAt: renewAt, contextRecovery: { messageId: turn.first.messageId, attempts: turn.recoveryAttempts ?? 0 } });
    this.hub.log(`${this.agentId}/${this.id}: recovering context (${turn.recoveryAttempts ?? 0}); ${errorMessage(error)}`);
    const compacted = !turn.compactTried && this.mayCompact() && await this.compactNative(turn);
    if (this.current !== turn) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      if (compacted) {
        this.save({ compact: undefined });
        this.turnChanged();
      } else {
        const oldSessionId = this.rec.backendSessionId;
        this.save({ backendSessionId: undefined, renew: true, compact: undefined, used: undefined, contextSize: undefined });
        if (oldSessionId) this.backend?.close?.(oldSessionId);
        this.backend = undefined;
        this.hub.backends.stop(this.agentId);
        this.hub.rotateBridge(this);
        this.prefaces = [];
        this.forget();
        this.estimated = 0;
        this.turnChanged();
        await Promise.race([
          this.ensureBackend(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              if (this.current === turn) this.hub.backends.stop(this.agentId);
              reject(new Error("Context recovery timed out while opening the backend."));
            }, 30_000);
          }),
        ]);
      }
      if (this.current !== turn) return;
      turn.recovering = false;
      if (turn.cancelledBy || this.userStopping || this.hub.kernel.sourceStopped({ agentId: this.agentId, sessionId: this.id })) return this.end({ stopReason: "cancelled" });
      // Existing receipts stay valid; only the new backend's insertion is reset. Keep original order and tasks.
      if (!this.currentBatch(turn, turn.inputs).length) return this.end({ stopReason: "cancelled" });
      for (const input of turn.inputs) {
        if (input.item) {
          const rendered = this.hub.delivery.render(input.item, this);
          if (rendered) { input.content = rendered.prompt; input.prompt = rendered.prompt; input.gives = rendered.gives; }
        }
        input.in = false; input.sent = undefined; input.batch = undefined; input.runId = undefined;
      }
      turn.inserted = false;
      turn.started = true;
      turn.runEnd = undefined;
      this.lastRun = undefined;
      turn.held = [];
      turn.openingPrompt = "context";
      this.send([...turn.inputs]);
    } catch (failure) {
      if (this.current !== turn) return;
      turn.recovering = false;
      this.end({ stopReason: "error", failure });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Input given into work that ended without taking it is the next turn: the backend runs it next (a prompt waits
   * in the backend for later work), or was cancelled before insertion, and it is given
   * again, as a prompt.
   */
  private resume(inputs: Input[], previous: Turn): void {
    const turn: Turn = { id: newId("turn"), protected: inputs.some(users), first: inputs[0], inputs, order: [...inputs], held: [], inserted: false, items: itemsOf(inputs), started: true, done: deferred() };
    turn.taskIds = this.hub.kernel.openTasks(this.id).filter((t) => !t.stopping).map((t) => t.id);
    this.current = turn;
    this.lifecycle.emit("turn.started", this.source(), { protected: turn.protected, taskIds: turn.taskIds });
    this.turnChanged();
    for (const provider of this.hub.sessionProviders.values()) provider.inheritSeen?.(previous, turn);
    this.users(inputs[0]);
    this.hub.agentChanged(this.agentId);
    this.state("running");
    for (const input of inputs) {
      if (input.sent === "prompt") continue;
      input.sent = undefined;
      this.send([input]);
    }
  }

  /**
   * The first input of a turn, said by the user without it being a task: the turn is the user's, and the input that
   * of the user's task (docs/DESIGN.md 3.1, 5 and 8), where the record of its work begins (transcript.ts).
   */
  private users(input: Input): Input {
    if (!users(input) || input.item?.kind === "task") return input;
    const taskId = this.hub.delivery.userTurn(this, input);
    if (taskId) input.origin = { ...input.origin, taskId, role: "task" };
    return input;
  }

  /**
   * Put input into the running turn: once the backend has the turn's first input, it goes to the backend at once, on
   * its own (docs/DESIGN.md 3.1, 2-3). Returns undefined when no turn runs, or the running one is being stopped.
   */
  steer(req: TurnRequest, targetTurnId = req.targetTurnId ?? req.item?.targetTurnId): Input | undefined {
    const turn = this.current;
    // Accepting input does not grant execution permissions to an unowned run. Users still join and protect the
    // logical turn while its first prompt waits for insertion, as they do during context recovery.
    if (!turn || turn.cancelledBy || this.userStopping || (turn.recovering && req.origin.kind !== "user") ||
      this.hub.kernel.sourceStopped({ agentId: this.agentId, sessionId: this.id }) || (targetTurnId && targetTurnId !== turn.id)) return undefined;
    // An agent's word goes into an agent's turn only; once the user's (protected), it waits its turn (`enqueue`).
    if (req.origin.kind === "agent" && !targetTurnId && turn.protected) return undefined;
    if (req.origin.kind === "user") { turn.protected = true; this.suggestions = []; this.notifyControls(); }
    const input = inputOf({ ...req, targetTurnId, origin: { ...req.origin, steered: true } });
    turn.order ??= [...turn.inputs];
    turn.order.push(input);
    turn.inputs.push(input);
    if (req.item) turn.items.push(req.item);
    this.accept(input.messageId, input.origin, input.content, input.from);
    if (turn.started && turn.inserted) this.send([input]);
    else { turn.held.push(input); this.deliveryView(input, "waiting"); }
    return input;
  }

  /** Snapshot before committing cancellation; incoming work after this point is a new request. */
  beginUserStop() {
    // A wider stop can include a session already waiting for backend cancellation.
    // Take fresh queue IDs without releasing the existing stop if this request is vetoed.
    if (this.userStopping === "preparing") return undefined;
    const cancelling = this.userStopping === "cancelling";
    this.userStopping = "preparing";
    if (!cancelling) this.hub.kernel.hooks.emit("acp.turn_changed", { agentId: this.agentId, sessionId: this.id });
    const inputs = [...this.queue, ...this.carried, ...(this.current?.inputs ?? [])];
    return {
      cancelling,
      pending: inputs.filter((i) => !i.in && !i.receipted).map((i) => i.messageId),
      sent: inputs.filter((i) => !i.in && !i.receipted && i.sent).map((i) => i.messageId),
      inserted: inputs.filter((i) => i.in || i.receipted).map((i) => i.messageId),
    };
  }

  releaseUserStop(pump = true): void {
    this.userStopping = false;
    if (this.stopTimer) clearTimeout(this.stopTimer);
    this.stopTimer = undefined;
    if (pump) this.pump();
  }

  abortUserStop(cancelling: boolean): void {
    if (cancelling) this.userStopping = "cancelling";
    else this.releaseUserStop();
  }

  /** Persistent mail/tasks were withdrawn already. Retire local copies and stop the backend last. */
  cancelUserWork(): void {
    this.userStopping = "cancelling";
    this.hub.elicitations?.cancel(this, "turn");
    this.priorityTaskId = undefined;
    for (const input of [...this.queue.splice(0), ...this.carried.splice(0)]) this.discard(input);
    const turn = this.current;
    if (!turn) return this.releaseUserStop();
    if (turn.cancelledBy === "user" && this.stopTimer) return;
    turn.cancelledBy = "user";
    for (const input of turn.inputs.filter((i) => !i.in && !i.sent)) {
      this.drop(input);
      this.discard(input);
    }
    this.hub.permissions.cancel(this, "turn");
    if (!turn.started) return this.end({ stopReason: "cancelled" });
    this.stopTimer = setTimeout(() => {
      if (this.current !== turn) return;
      this.hub.log(`${this.agentId}/${this.id}: user stop timed out; closing the old backend`);
      // Close the transport before a new turn can bind: old replies and tools must not reach new work.
      this.hub.rotateBridge(this);
      this.hub.backends.stop(this.agentId);
      this.backend?.stop();
      this.backend = undefined;
      this.save({ backendSessionId: undefined, renew: "stopped" });
      this.end({ stopReason: "cancelled" });
    }, 10_000);
    this.backend?.cancel(this.rec.backendSessionId!);
    this.settle();
  }

  /**
   * Stop, as Esc does in Claude Code and Codex: the backend stops its work. What is not in the conversation yet does
   * not get there in this turn: the user's waits for the next, mail for a turn of its own. A turn for mail that has
   * not reached the backend yet is not the user's to stop: only what the user put into it waits.
   */
  cancel(): void {
    const turn = this.current;
    if (!turn) return;
    this.hub.permissions.cancel(this, "turn");
    this.hub.elicitations?.cancel(this, "turn");
    if (!turn.started && !users(turn.first)) {
      for (const input of turn.held.filter(users)) this.leave(input, true);
      return;
    }
    turn.cancelledBy = "user";
    if (turn.started && this.backend) this.backend.cancel(this.rec.backendSessionId!);
    this.settle();
  }

  /** A provider has withdrawn its input. Only stop a turn that still belongs exclusively to it. */
  revokeProviderInput(provider: string, messageId: string, notice: string): void {
    const turn = this.current;
    if (!turn || turn.cancelledBy || turn.first.provider !== provider || turn.first.messageId !== messageId ||
        this.acceptsInput(provider, messageId)) return;
    const shared = turn.protected || turn.inputs.some(input => input !== turn.first) || this.hub.kernel.openTasks(this.id).some(task => !task.stopping);
    if (!shared) return this.halt(turn.id);
    // An unsubmitted assignment will be filtered by the admission check. Once offered, its real receipt still owns it.
    if (turn.first.in || turn.first.sent) this.steer({ origin: { kind: "system" }, prompt: [assistantOnly(text(notice))] }, turn.id);
  }

  /** The hub stops the running turn, for the work it ran for was stopped. */
  halt(targetTurnId: string): void {
    const turn = this.current;
    if (!turn || turn.id !== targetTurnId) return;
    turn.cancelledBy ??= "hub";
    this.hub.permissions.cancel(this, "turn");
    this.hub.elicitations?.cancel(this, "turn");
    if (turn.started && !this.stopTimer) this.stopTimer = setTimeout(() => {
      if (this.current !== turn) return;
      this.hub.log(`${this.agentId}/${this.id}: task stop timed out; closing the old backend`);
      this.hub.rotateBridge(this);
      this.hub.backends.stop(this.agentId);
      this.backend?.stop();
      this.backend = undefined;
      this.save({ backendSessionId: undefined, renew: "stopped" });
      this.end({ stopReason: "cancelled" });
    }, 10_000);
    if (turn.started && this.backend) this.backend.cancel(this.rec.backendSessionId!);
    if (turn.started) this.settle();
  }
}
