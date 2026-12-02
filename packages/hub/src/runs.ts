/**
 * The backend's executions (runs) in one session. ACP v2 bounds a run by `running` and `idle`; which turn owns it the
 * session decides (docs/TURN-LIFECYCLE.md 4). This keeps the current and the last run, announces them, and remembers
 * what a later receipt needs to know of them: the run an input was shown in (its insertion window), and the runs an
 * accepted asynchronous answer may start without any prompt of the hub.
 */
import { InsertionTrace, RunExt } from "@xsb/protocol";
import type { BackendRun, RunUpdate } from "@xsb/protocol";
import type { LiveSession, TurnEnd } from "./session.ts";
import { newId } from "./util.ts";

/** A native input echo can precede running, and its matching prompt response can follow idle. */
export type InsertionWindow = { runId?: string; end?: TurnEnd };

export class RunTracker {
  /** The execution under way, between its running and its idle. */
  current?: BackendRun;
  /** The execution that ended last. */
  last?: RunUpdate;
  private announced?: BackendRun;
  /** The window of the run under way (or of the next one); an input shown now is inserted in it. */
  private window: InsertionWindow = {};
  /** The windows inputs were shown in while a prompt awaits its receipt, by the backend's message id. */
  private windows = new Map<string, InsertionWindow>();
  /** The id of the input the backend showed last. */
  private echoed?: string;
  /** An accepted asynchronous answer can start an execution without a Hub prompt or an insertion receipt. */
  private asyncReplies?: { turnId: string; count: number };
  private session: LiveSession;

  constructor(session: LiveSession) {
    this.session = session;
  }

  /**
   * The backend began an execution, owned by `turnId` or by no turn. `unprompted`: no prompt of the hub is out, so it
   * may be the follow-up of an accepted asynchronous answer.
   */
  open(turnId: string | null, unprompted: boolean): BackendRun {
    const run: BackendRun = { id: newId("run"), turnId };
    this.current = run;
    this.window.runId = run.id;
    // A follow-up that already started without any Hub submission cannot also be racing a future prompt.
    if (this.asyncReplies && unprompted && --this.asyncReplies.count === 0) this.asyncReplies = undefined;
    return run;
  }

  /** Input of `turnId` was inserted into the unowned execution under way: it claims it from this point. */
  claim(turnId: string): void {
    this.current!.turnId = turnId;
    this.announce();
  }

  /** Announce the current run, once for each owner it has. */
  announce(): void {
    const run = this.current!;
    if (this.announced?.id === run.id && this.announced.turnId === run.turnId) return;
    this.announced = { ...run };
    const at = { agentId: this.session.agentId, sessionId: this.session.id };
    this.session.feed.emit({ sessionUpdate: "session_info_update", _meta: { [RunExt.key]: { ...run, state: "running" } } });
    this.session.hub.hooks.emit("acp.run_started", { ...at, run: { ...run } });
    this.session.hub.hooks.emit("acp.turn_changed", at);
  }

  /** The current run ended: it is the last one now. */
  close(end: TurnEnd, origin?: unknown): void {
    const run = this.current!;
    this.current = undefined;
    this.window.end = end;
    this.window = {};
    this.last = { ...run, state: "idle", stopReason: end.stopReason, ...(origin !== undefined ? { origin } : {}) };
    const at = { agentId: this.session.agentId, sessionId: this.session.id };
    this.session.feed.emit({ sessionUpdate: "session_info_update", _meta: { [RunExt.key]: { ...this.last } } });
    this.session.hub.hooks.emit("acp.run_ended", { ...at, run: { ...run }, stopReason: end.stopReason, ...(origin !== undefined ? { origin } : {}) });
    this.session.hub.hooks.emit("acp.turn_changed", at);
  }

  /** The turn that gives its input anew does not follow the last run. */
  forgetLast(): void {
    this.last = undefined;
  }

  /** A new backend session: nothing of the runs of the one before is followed. */
  reset(): void {
    this.window = {};
    this.windows.clear();
    this.echoed = undefined;
    this.last = undefined;
    this.asyncReplies = undefined;
  }

  /**
   * The backend showed an input of its conversation (`id`): one this session may be waiting for, if `awaited`. Its
   * insertion position is noted for the receipt, which can follow idle. Returns its window.
   */
  echo(id: string, awaited: boolean): InsertionWindow | undefined {
    if (id && id !== this.echoed) {
      if (awaited && !this.windows.has(id)) this.windows.set(id, this.window);
      this.session.feed.emit({ sessionUpdate: "session_info_update", _meta: { [InsertionTrace.key]: {
        phase: "observed", backendSessionId: this.session.rec.backendSessionId, nativeMessageId: id,
      } } });
    }
    this.echoed = id;
    return this.windows.get(id);
  }

  /** The window an input of the prompt awaiting its receipt was shown in. */
  windowOf(id: string): InsertionWindow | undefined {
    return this.windows.get(id);
  }

  /** A prompt was given, or the one given got its receipt: inputs shown before belong to neither. */
  forgetWindows(): void {
    this.windows.clear();
  }

  /** An accepted asynchronous answer of `turnId` may start a run of the backend's own. */
  expectReply(turnId: string): void {
    if (this.asyncReplies?.turnId === turnId) this.asyncReplies.count++;
    else this.asyncReplies = { turnId, count: 1 };
  }

  get awaitingReply(): boolean {
    return !!this.asyncReplies;
  }

  /** Input of `turnId` got into the conversation: replies expected for another turn no longer race it. */
  inserted(turnId: string): void {
    if (this.asyncReplies?.turnId !== turnId) this.asyncReplies = undefined;
  }

  /**
   * The run an update is attributed to: that of the tool call or terminal it reports on (`work`), else the current or
   * the last run. Late output after idle stays settled.
   */
  of(work?: { run?: BackendRun }): RunUpdate | undefined {
    if (work) return work.run && { ...work.run, state: this.current?.id === work.run.id ? "running" as const : "idle" as const };
    return this.current ? { ...this.current, state: "running" as const } : this.last;
  }
}
