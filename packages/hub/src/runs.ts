/**
 * The backend's executions (runs) in one session, bounded by ACP `running` and `idle`; the session decides which turn
 * owns each (docs/TURN-LIFECYCLE.md 4). Kept here: the current and last run, their announcements, and what a later
 * receipt needs of them: the run an input was shown in (its insertion window), and the runs an accepted asynchronous
 * answer may start without a hub prompt.
 */
import { InsertionTrace, RunExt } from "@xsb/protocol";
import type { BackendRun, RunUpdate } from "@xsb/protocol";
import type { LiveSession, TurnEnd } from "./session.ts";
import { newId } from "./util.ts";

/** A native input echo can precede running, and its matching prompt response can follow idle. */
export type InsertionWindow = { runId?: string; end?: TurnEnd };

export class RunTracker {
  current?: BackendRun;
  last?: RunUpdate;
  /** The windows inputs were shown in while a prompt awaits its receipt, by the backend's message id. */
  readonly windows = new Map<string, InsertionWindow>();
  private announced?: BackendRun;
  /** The window of the run under way, or of the next one. */
  private window: InsertionWindow = {};
  private echoed?: string;
  private asyncReplies?: { turnId: string; count: number };
  private session: LiveSession;

  constructor(session: LiveSession) {
    this.session = session;
  }

  /** `unprompted`: no hub prompt is out, so it may be the follow-up of an accepted asynchronous answer. */
  open(turnId: string | null, unprompted: boolean): BackendRun {
    const run: BackendRun = { id: newId("run"), turnId };
    this.current = run;
    this.window.runId = run.id;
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

  close(end: TurnEnd, origin?: unknown): void {
    const run = this.current!;
    this.current = undefined;
    this.window.end = end;
    this.window = {};
    const by = origin !== undefined ? { origin } : {};
    this.last = { ...run, state: "idle", stopReason: end.stopReason, ...by };
    const at = { agentId: this.session.agentId, sessionId: this.session.id };
    this.session.feed.emit({ sessionUpdate: "session_info_update", _meta: { [RunExt.key]: { ...this.last } } });
    this.session.hub.hooks.emit("acp.run_ended", { ...at, run: { ...run }, stopReason: end.stopReason, ...by });
    this.session.hub.hooks.emit("acp.turn_changed", at);
  }

  /** A new backend session: nothing of the runs of the one before is followed. */
  reset(): void {
    this.window = {};
    this.windows.clear();
    this.echoed = undefined;
    this.last = undefined;
    this.asyncReplies = undefined;
  }

  /** The backend showed input `id`; if `awaited`, its window is kept for the receipt, which can follow idle. */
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

  expectReply(turnId: string): void {
    if (this.asyncReplies?.turnId === turnId) this.asyncReplies.count++;
    else this.asyncReplies = { turnId, count: 1 };
  }

  get awaitingReply(): boolean {
    return !!this.asyncReplies;
  }

  /** Input of `turnId` got in: replies expected for another turn no longer race it. */
  inserted(turnId: string): void {
    if (this.asyncReplies?.turnId !== turnId) this.asyncReplies = undefined;
  }

  /** The run an update is attributed to: that of the work it reports on, else the current or last. */
  of(work?: { run?: BackendRun }): RunUpdate | undefined {
    if (work) return work.run && { ...work.run, state: this.current?.id === work.run.id ? "running" as const : "idle" as const };
    return this.current ? { ...this.current, state: "running" as const } : this.last;
  }
}
