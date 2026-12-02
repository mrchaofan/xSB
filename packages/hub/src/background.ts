/**
 * The work of the backend a session follows: tool calls and terminals, with the run and turn each started in (its
 * source), their lifecycle steps, and the backend's list of background work (ACP v2 `state_update.background`). Listed
 * work outlives turns and user stops; it ends with the backend process (docs/TURN-LIFECYCLE.md 6).
 */
import type { BackendRun, BackgroundItem, ExecutionSource, SessionUpdate } from "@xsb/protocol";
import type { LiveSession } from "./session.ts";

type Step = ReturnType<LiveSession["lifecycle"]["step"]>;
/** The tool call or terminal an update reports on, as the session follows it. */
export type Work = { source: ExecutionSource; run?: BackendRun; toolCallId?: string };

/** The id that names an item of an ACP v2 background list. */
const backgroundId = (item: Record<string, any>): string | undefined => {
  const id = item.type === "terminal" ? item.terminalId : item.type === "tool_call" ? item.toolCallId : item.type === "subagent" ? item.sessionId : undefined;
  return typeof id === "string" ? id : undefined;
};

export class BackgroundWork {
  /** The ACP background list as the backend last reported it. */
  list: Record<string, any>[] = [];
  private steps = new Map<string, Step>();
  /** Tool calls by id, with the run they were announced in. */
  private tools = new Map<string, { source: ExecutionSource; run: BackendRun }>();
  private terminals = new Map<string, Work>();
  /** The tool calls the list holds, itself or through their terminals: their steps end when they leave it. */
  private listed = new Set<string>();
  /** What the backend said about entities that can be listed as background work, by `type:id`. */
  private info = new Map<string, { title?: string; since: string; cancellable: boolean }>();
  private session: LiveSession;

  constructor(session: LiveSession) {
    this.session = session;
  }

  /** Note what an update says of a tool call, terminal or child session: its title, and whether it can be stopped. */
  describe(update: SessionUpdate): void {
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") this.note("tool_call", update.toolCallId, update.title, update.capabilities);
    else if (update.sessionUpdate === "terminal_update") this.note("terminal", update.terminalId, update.command, update.capabilities);
    else if (update.sessionUpdate === "subagent_update") this.note("subagent", update.sessionId, update.title, update.capabilities);
  }

  /** A terminal first seen outside any tool call is the work of the run under way, or of no run. */
  terminalSeen(update: SessionUpdate, running?: BackendRun): void {
    if (update.sessionUpdate !== "terminal_update" || typeof update.terminalId !== "string" || this.terminals.has(update.terminalId)) return;
    this.terminals.set(update.terminalId, { source: this.session.source(running?.turnId ?? null), ...(running ? { run: { ...running } } : {}) });
  }

  /** The tool call or terminal an update reports on, if it is followed. */
  workOf(update: SessionUpdate): Work | undefined {
    if (update.sessionUpdate === "tool_call_update") return this.tools.get(update.toolCallId);
    if (update.sessionUpdate === "terminal_update" || update.sessionUpdate === "terminal_output_chunk") return this.terminals.get(update.terminalId);
  }

  /** Follow the steps of tool calls: started in the run under way, ended when they or their terminals end. */
  follow(update: SessionUpdate, running?: BackendRun): void {
    if (update.sessionUpdate === "tool_call" && typeof update.toolCallId === "string" && running) {
      const id = update.toolCallId;
      if (!this.steps.has(id)) {
        const step = this.session.lifecycle.step(this.session.source(running.turnId), `acp:${running.id}:${id}`, { title: update.title });
        this.steps.set(id, step);
        this.tools.set(id, { source: step.source, run: { ...running } });
        if (this.tools.size > 512) { const oldest = [...this.tools.keys()].find(key => !this.steps.has(key)); if (oldest) this.tools.delete(oldest); }
      }
    }
    if ((update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") && Array.isArray(update.content)) {
      const owner = this.tools.get(update.toolCallId);
      if (owner) for (const ref of update.content) if (ref.type === "terminal" && typeof ref.terminalId === "string") this.terminals.set(ref.terminalId, { ...owner, toolCallId: update.toolCallId });
    }
    if (update.sessionUpdate === "terminal_update" && update.exitStatus) {
      const owner = this.terminals.get(update.terminalId);
      if (owner?.toolCallId) this.endStep(owner.toolCallId, { status: update.exitStatus.exitCode === 0 ? "completed" : "failed" });
    }
    if ((update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") && ["completed", "failed", "cancelled"].includes(update.status)) {
      this.endStep(update.toolCallId, { status: update.status });
    }
  }

  /** Whether the background list holds this tool call. */
  holds(toolCallId: string): boolean {
    return this.listed.has(toolCallId);
  }

  /** The turn of the run a tool call was announced in: null for a run no turn owns, undefined for one not followed. */
  turnOf(toolCallId: string): string | null | undefined {
    return this.tools.get(toolCallId)?.run.turnId;
  }

  /** The list as the user sees it: what each item is, since when, and whether it can be stopped alone (`connected`). */
  items(connected: boolean): BackgroundItem[] {
    return this.list.flatMap(item => {
      const id = backgroundId(item);
      if (!id) return [];
      const info = this.info.get(`${item.type}:${id}`);
      const owner = item.type === "terminal" ? this.terminals.get(id)?.toolCallId : undefined;
      const title = info?.title ?? (owner ? this.info.get(`tool_call:${owner}`)?.title : undefined);
      return [{ type: String(item.type), id, ...(title ? { title } : {}), ...(info ? { since: info.since } : {}), cancellable: !!info?.cancellable && connected }];
    });
  }

  /** The backend reported its background list. What left it is over: its steps end. */
  snapshot(items: Record<string, any>[]): void {
    if (JSON.stringify(this.list) === JSON.stringify(items)) return;
    this.list = structuredClone(items);
    const ids = new Set(items.map(i => i.toolCallId ?? this.terminals.get(i.terminalId)?.toolCallId ?? i.terminalId).filter((id): id is string => typeof id === "string"));
    for (const id of this.listed) if (!ids.has(id)) this.endStep(id, { reason: "background_completed" });
    this.listed = ids;
    for (const item of items) { const id = backgroundId(item); if (id && !this.info.has(`${item.type}:${id}`)) this.note(item.type, id, undefined, undefined); }
    this.session.lifecycle.emit("session.background_changed", this.session.source(), { items: this.list.map(item => ({ ...item,
      source: (item.type === "terminal" ? this.terminals.get(item.terminalId)?.source : this.tools.get(item.toolCallId)?.source) ?? { ...this.session.source(null), turnId: null } })) });
    this.session.composer.notify();
    this.session.hub.agentChanged(this.session.agentId);
  }

  /** A listed item is gone although the backend did not say so. */
  unlist(type: string, id: string): void {
    this.snapshot(this.list.filter(i => !(i.type === type && backgroundId(i) === id)));
  }

  /** A run ended (`reason`): the steps of its foreground tool calls end with it; listed ones go on. */
  endForeground(reason: string): void {
    for (const id of this.steps.keys()) if (!this.listed.has(id)) this.endStep(id, { reason });
  }

  /** The backend process is let go, or rebound (`reason`): nothing it ran can be reached; the list empties. */
  close(reason: string): void {
    for (const id of this.steps.keys()) this.endStep(id, { reason });
    const wasListed = this.list.length > 0;
    this.listed.clear(); this.list = []; this.tools.clear(); this.terminals.clear(); this.info.clear();
    if (wasListed) this.session.hub.agentChanged(this.session.agentId);
  }

  private endStep(id: string, result: Record<string, unknown>): void {
    this.steps.get(id)?.end(result);
    this.steps.delete(id);
  }

  /** Note a tool call, terminal or child session the backend described; a field it leaves out keeps its value. */
  private note(type: string, id: unknown, title: unknown, capabilities: unknown): void {
    if (typeof id !== "string") return;
    const key = `${type}:${id}`, known = this.info.get(key);
    const info = known ?? { since: new Date().toISOString(), cancellable: false };
    if (typeof title === "string" && title.trim()) info.title = title.split(/\r?\n/)[0].trim();
    if (capabilities !== undefined) info.cancellable = (capabilities as { cancel?: unknown } | null)?.cancel != null;
    if (known) return;
    this.info.set(key, info);
    if (this.info.size > 512) {
      const listed = new Set(this.list.map(item => `${item.type}:${backgroundId(item)}`));
      const oldest = [...this.info.keys()].find(k => !listed.has(k));
      if (oldest) this.info.delete(oldest);
    }
  }
}
