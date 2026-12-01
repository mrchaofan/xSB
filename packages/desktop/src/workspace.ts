import { TerminalViews } from "./terminal-views.ts";
/**
 * One project's workspace: an ACP connection to the project's hub, turned into
 * what the renderer shows (bridge.ts).
 *
 * The hub speaks in sessions and `session/update`s; the renderer shows one
 * transcript of entries per agent. This file maintains that view and coordinates workspace operations. It
 * keeps no state the hub does not have, apart from the user's
 * messages the hub has not yet made part of a turn, and the permission
 * requests the user has not yet answered.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { findProject, hubSocket, initProject } from "@xsb/hub";
import type { Paths } from "@xsb/hub";
import type { ComposerState, WorkflowView } from "@xsb/protocol";
import { BackgroundRequest, Question, RunExt, TurnExt, SessionControls, ToolServers, Workflow, Agents, ConversationArchive, fileChanges, fileEditPath, Backends, History, Boundaries, Connection, MessageDelivery, Accepted, DeliveredAs, Discarded, Ledger, Redelivered, TurnFailure, LanguageExt, OriginExt, PROTOCOL_VERSION, RpcError, Tasks, failure, isTerminal, elicitationForm, elicitationContent, conversationEntry, historyTurn, userVisibleUpdate } from "@xsb/protocol";
import type { RunUpdate, HistoryImage, HistoryPage, AgentInfo, BackendInfo, Boundary, Language, OriginMeta, PermissionRequest, PermissionResponse, SessionUpdate, Task } from "@xsb/protocol";
import type { Activity, Artifact, BackendView, Entry, Event, Snapshot, TranscriptPage } from "./bridge.ts";
import type { Answer, ElicitationRequest, ElicitationResponse } from "@xsb/protocol";
import { append } from "./content.ts";
import type { Content } from "./content.ts";
import { artifactKind, artifactPath, workflowFileLinks } from "./artifact-link.ts";

export const ARTIFACT_SCHEME = "xsb-artifact";

export type DesktopInteractions = {
  url?: (request: import("@xsb/protocol").UrlElicitationRequest, signal: AbortSignal) => Promise<ElicitationResponse>;
};

type Emit = (event: Event) => void;

/**
 * What the user is told of even when they are not looking (main.ts makes it a notification of the system):
 * the work they set going is over, or went wrong, or waits for them. `detail` is in the words it came in.
 */
export type Notice = { agentId: string; name: string; kind: "done" | "failed" | "cancelled" | "interrupted" | "workflow" | "confirm" | "permission" | "question" | "background"; detail: string; entryId?: string };
type Notify = (notice: Notice) => void;
type Tool = Extract<Entry, { kind: "tool" }>;

const TOOL_STATUS = new Map<string, Tool["status"]>([
  ["pending", "pending"], ["in_progress", "running"], ["paused", "paused"],
  ["completed", "done"], ["failed", "failed"], ["cancelled", "failed"],
]);
const TOOL_ACTIVITY: Partial<Record<Tool["status"], Activity["kind"]>> = {
  pending: "preparing", running: "tool", paused: "toolPaused", unknown: "toolUnknown",
};

export class Workspace {
  readonly paths: Paths;
  /** Absolute path -> artifact. Only these files are served to the renderer. */
  readonly artifacts = new Map<string, Artifact & { linkKey?: string }>();

  private conn: Connection;
  private say: (e: unknown) => string;
  private emit: Emit;
  /** False while `load` gathers the snapshot: what arrives then is part of it, not an event. */
  private live = false;
  private markReady!: () => void;
  private ready = new Promise<void>(resolve => { this.markReady = resolve; });
  /** This side closed the connection (`close`): its end is then no news. */
  private left = false;
  /** No window shows this workspace (`setShown`). */
  private hidden = false;
  private workflows = new Map<string, WorkflowView>();
  private agents = new Map<string, AgentInfo>();
  private archiveSettings = { autoArchive: true };

  /** The backend of the agent whose main conversation `sessionId` is. */
  backendOf(sessionId: string): string | undefined {
    return [...this.agents.values()].find((agent) => agent.mainSessionId === sessionId)?.backend;
  }
  private agentVersions = new Map<string, number>();
  private tasks = new Map<string, Task>();
  private taskVersions = new Map<string, number>();
  private transcripts = new Map<string, Entry[]>();
  /** Agent id -> its main session, attached to. Where its transcript comes from and its input goes. */
  private mains = new Map<string, Promise<string>>();
  private sessionAgent = new Map<string, string>();
  /** Agent id -> output segments indexed by run and owner (including legacy output without run metadata). */
  private growing = new Map<string, Map<string, Extract<Entry, { kind: "output" }>>>();
  /** Messages that answer or skip a question: the question's card shows them, not a message of their own. */
  private replies = new Set<string>();
  /** The user's messages that were sent but are not yet part of a turn, by id: shown, to be replaced by the hub's echo. */
  private pending = new Set<string>();
  /** Agent id -> what it is doing, while it has a turn running, and the tool calls of it that have not ended. */
  private activities = new Map<string, Activity>();
  private tools = new Map<string, Map<string, Activity>>();
  private terminalViews = new TerminalViews();
  private backgroundTools = new Map<string, Set<string>>();
  /** Entry id -> how to answer the permission request it shows. */
  private asking = new Map<string, { agentId: string; entry: Extract<Entry, { kind: "permission" }>; request: PermissionRequest; answer: (r: PermissionResponse) => void }>();
  private seq = 0;
  private nativeQuestions = new Map<string, { agentId: string; form: ReturnType<typeof elicitationForm>; entry: Extract<Entry, { kind: "question" }>; answer: (r: ElicitationResponse) => void }>();
  private replaying: false | "history" | "foreground" = false;
  private initialWaiting = new WeakSet<Activity>();
  private historyUpdates = new Map<string, SessionUpdate[]>();
  private historyCursors = new Map<string, number | null>();
  private deferredHistory = new Set<string>();
  private historyLoading = new Map<string, Promise<TranscriptPage>>();
  /** While older pages remain, distinguish turns seen from their start from late fragments. */
  private historyTurns = new Map<string, Map<string, boolean>>();
  private historyImages = new Set<string>();
  private notify: (notice: Omit<Notice, "name">) => void;
  /**
   * Open the project's workspace, making the folder a project first if it is none.
   * `language` is the one the user reads, and `say` words an error in it.
   */
  static async open(paths: Paths, env: NodeJS.ProcessEnv, language: Language, say: (e: unknown) => string, emit: Emit, notify: Notify, interactions: DesktopInteractions = {}, siblingRoots: string[] = []): Promise<Workspace> {
    if (!fs.existsSync(paths.dir)) initProject(paths);
    // The app's own hub: started for this process and stopped with it (a hub an earlier app left is replaced), with
    // the environment of the app's child processes (`env`, clis.ts): it finds the agents' programs on its PATH.
    const socket = await hubSocket(paths, true, env, siblingRoots);
    const conn = new Connection(socket, socket, "hub");
    // Requests may arrive in the same stream chunk as initialize's response.
    const workspace = new Workspace(paths, conn, say, emit, notify, interactions);
    await conn.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      info: { name: "xsb-desktop", version: "0.1.0" },
      // An observer of all agents, and a transcript: sent its own input too, when it gets into the conversation.
      capabilities: { session: { promptSuggestions: {}, commands: { skill: {} } }, elicitation: { form: {}, ...(interactions.url ? { url: {} } : {}) }, _meta: { [Agents.capability]: {}, [History.capability]: {}, [SessionControls.capability]: {}, [OriginExt.capability]: {}, [LanguageExt.key]: language } },
    }).catch(error => { workspace.close(); throw error; });
    return workspace;
  }

  private constructor(paths: Paths, conn: Connection, say: (e: unknown) => string, emit: Emit, notify: Notify, interactions: DesktopInteractions = {}) {
    this.paths = paths;
    this.conn = conn;
    this.say = say;
    this.notify = (notice) => {
      if (!this.left && !this.replaying) notify({ ...notice, name: this.agents.get(notice.agentId)?.name ?? notice.agentId });
    };
    this.emit = (event) => {
      if (this.live && !this.replaying) emit(event);
    };
    // The hub stopped, or died: the window says so, whatever it is in the middle of. Not when it was this side that left.
    void conn.closed.then(() => this.left || this.onHubGone(emit));
    conn.onNotification("session/update", (p) => this.onUpdate(p.sessionId, p.update));
    conn.onNotification(SessionControls.update, ({agentId, controls}) => {
      this.setBackgroundTools(agentId, controls.background);
      this.emit({agentId, controls});
    });
    conn.onNotification(Agents.update, (p) => this.onAgent(p.agent));
    conn.onNotification(ConversationArchive.changed, ({ autoArchive }) => {
      this.archiveSettings = { autoArchive };
      this.emit(this.archiveSettings);
    });
    conn.onNotification(Agents.removed, (p) => this.onAgentRemoved(p.id));
    conn.onNotification(Workflow.update, ({ workflow }: { workflow: WorkflowView }) => {
      const prior = this.workflows.get(workflow.sessionId);
      this.workflows.set(workflow.sessionId, workflow);
      this.emit({workflow});
      if (prior) this.workflowNotices(prior, workflow);
    });
    conn.onNotification(Tasks.update, (p) => this.onTask(p.task));
    conn.onNotification(Agents.asks, (p) => {
      this.notify({ agentId: p.agentId, kind: "confirm", detail: p.question });
    });
    conn.onRequest("session/request_permission", (p, ctx) => this.onPermission(p, ctx.signal));
    conn.onRequest("elicitation/create", (p: ElicitationRequest, ctx) => p.mode === "url"
      ? interactions.url?.(p, ctx.signal) ?? { action: "decline" }
      : this.onElicitation(p, ctx.signal));
  }

  get connected(): boolean {
    return !this.conn.isClosed;
  }

  close(): void {
    this.left = true;
    this.markReady();
    for (const pending of this.nativeQuestions.values()) pending.answer({ action: "cancel" });
    this.conn.close();
  }

  /**
   * Whether a window shows this workspace. When none does, the hub runs on and the connection stays, to know when
   * the app quits whether agents are at work here; but nobody is here to be asked anything.
   */
  setShown(shown: boolean): void {
    this.hidden = !shown;
    if (!shown) for (const entryId of [...this.asking.keys()]) this.answer(entryId, "cancelled");
    if (!shown) for (const pending of this.nativeQuestions.values()) pending.answer({ action: "cancel" });
  }

  /** An error in the user's words. One that is only the connection ending says what ended: the hub. */
  private why(e: unknown): string {
    return this.say(this.conn.isClosed ? failure("hub_gone") : e);
  }

  /** With the hub gone nothing runs: no agent is at work any more, and no question of theirs waits for an answer. */
  private onHubGone(emit: Emit): void {
    this.backgroundTools.clear();
    this.markReady();
    for (const pending of this.nativeQuestions.values()) pending.answer({ action: "cancel" });
    for (const [agentId, entries] of this.transcripts) for (const entry of entries)
      if (entry.kind === "question" && entry.source === "acp" && entry.state === "open") this.put(agentId, { ...entry, state: "cancelled" });
    for (const entryId of [...this.asking.keys()]) this.answer(entryId, "cancelled");
    for (const agent of [...this.agents.values()]) this.onAgent({ ...agent, state: "idle", currentTurnId: undefined });
    emit({ hub: "down" });
  }

  /** Agents doing a turn, running background work, or holding unfinished tasks, including jobs awaited between turns. */
  working(): string[] {
    if (this.conn.isClosed) return [];
    return [...this.atWork()].map((id) => this.agents.get(id)?.name ?? id);
  }

  private atWork(): Set<string> {
    const busy = new Set([...this.agents.values()].filter((agent) => agent.state !== "idle" || agent.background).map((agent) => agent.id));
    for (const task of this.tasks.values()) {
      if (!isTerminal(task.status) && this.agents.has(task.to.agentId)) busy.add(task.to.agentId);
    }
    return busy;
  }

  sessionOwner(agentId: string): string | undefined {
    const agent = this.agents.get(agentId);
    return agent?.workflowOwner ?? agent?.mainSessionId;
  }

  /** Each Hub gives its browser launcher its own tool-context socket. Older launchers provide only their cwd. */
  static forBrowser(projects: Iterable<Workspace>, cwd: string, contextSocket?: string): Workspace | undefined {
    const known = [...projects];
    if (contextSocket !== undefined) return known.find(w => w.paths.socket("mcp") === contextSocket);
    const real = (dir: string): string => {
      try { return fs.realpathSync.native(dir); } catch { return path.resolve(dir); }
    };
    const dir = real(cwd);
    const root = findProject(dir);
    const matches = known.filter(w => w.paths.project === root || [...w.agents.values()].some(agent => real(agent.workspace) === dir));
    if (matches.length > 1) throw new Error("Several xsb workspaces use this directory. Restart the agent with the current browser launcher to select its workspace.");
    return matches[0];
  }

  /** Everything of the workspace that the window shows at first. What changes afterwards arrives as events. */
  async load(): Promise<Omit<Snapshot, "pages" | "backends">> {
    this.live = false;
    // Keep updates received while these requests are pending. Notifications run synchronously;
    // a response's promise may run later even when the response came first in the same chunk.
    const agentVersions = new Map(this.agentVersions);
    const taskVersions = new Map(this.taskVersions);
    const unchanged = (versions: Map<string, number>, before: Map<string, number>, id: string): boolean =>
      (versions.get(id) ?? 0) === (before.get(id) ?? 0);
    const priorFlows = new Map(this.workflows);
    const priorArchiveSettings = this.archiveSettings;
    await Promise.all([
      this.conn.request<{ autoArchive: boolean }>(ConversationArchive.get, {}).then(settings => {
        if (this.archiveSettings === priorArchiveSettings) this.archiveSettings = settings;
      }),
      this.conn.request<{ workflows: WorkflowView[] }>(Workflow.list).then(({workflows}) => {
        for (const flow of workflows) if (priorFlows.get(flow.sessionId) === this.workflows.get(flow.sessionId)) this.workflows.set(flow.sessionId,flow);
      }),
      this.conn.request<{ agents: AgentInfo[] }>(Agents.list, { includeArchived: true }).then(({ agents }) => {
        const ids = new Set(agents.map(agent => agent.id));
        for (const id of this.agents.keys()) if (!ids.has(id) && unchanged(this.agentVersions, agentVersions, id)) this.onAgentRemoved(id);
        for (const agent of agents) if (unchanged(this.agentVersions, agentVersions, agent.id)) this.onAgent(agent);
      }),
      this.conn.request<{ tasks: Task[] }>(Tasks.list, {}).then(({ tasks }) => {
        const next = new Map(tasks.map(task => [task.id, task]));
        for (const [id, task] of this.tasks) if (!unchanged(this.taskVersions, taskVersions, id)) next.set(id, task);
        this.tasks = next;
      }),
    ]);
    // Establish each subscription before the snapshot, including for conversations outside the window.
    await Promise.allSettled(this.mains.values());
    await this.restoreOutbox();
    for (const agentId of this.growing.keys()) this.settle(agentId);
    // What the replayed history ended on is what an agent that is still at work is doing.
    for (const agent of this.agents.values()) if (agent.state === "idle") this.does(agent.id, null);
    this.live = true;
    this.markReady();
    return {
      workspace: { name: path.basename(this.paths.project), path: this.paths.project, id: this.paths.projectId, previousPaths: this.paths.previousRoots },
      autoArchive: this.archiveSettings.autoArchive,
      agents: [...this.agents.values()],
      tasks: [...this.tasks.values()],
      artifacts: [...this.artifacts.values()],
      workflows:Object.fromEntries(this.workflows),
      transcripts: Object.fromEntries(this.transcripts),
      activities: Object.fromEntries(this.activities),
      history: Object.fromEntries(this.historyCursors),
      deferredHistory: Object.fromEntries(Array.from(this.deferredHistory, id => [id, true])),
      partialTurnIds: Object.fromEntries([...this.transcripts.keys()].map(id => [id, this.partialTurnIds(id)])),
    };
  }

  /** The backends of this machine, as the hub that starts them sees them now. */
  async backends(): Promise<BackendView[]> {
    const { backends } = await this.conn.request<{ backends: BackendInfo[] }>(Backends.list);
    return backends.map((b) => ({ name: b.name, command: [b.command, ...b.args].join(" "), installed: b.installed }));
  }

  // ---- agents and their transcripts -------------------------------------------

  private onAgent(agent: AgentInfo): void {
    this.agentVersions.set(agent.id, (this.agentVersions.get(agent.id) ?? 0) + 1);
    const prior = this.agents.get(agent.id);
    this.agents.set(agent.id, agent);
    // One notice when all of an agent's background work is over, not one per item.
    if (prior?.background && !agent.background && !this.conn.isClosed) this.notify({ agentId: agent.id, kind: "background", detail: "" });
    if (!this.transcripts.has(agent.id)) this.transcripts.set(agent.id, []);
    // A history that cannot be read is said so, where it would have been shown.
    const failed = (e: unknown): void => this.put(agent.id, { id: this.newId(), kind: "error", turnId: null, text: this.why(e) });
    if (agent.mainSessionId && !this.mains.has(agent.id)) this.session(agent, !this.live).catch(failed);
    if (agent.state === "idle") {
      this.settle(agent.id);
      this.does(agent.id, null);
      this.finishTools(agent.id);
    } else if (!this.activities.has(agent.id)) {
      this.does(agent.id, "waiting"); // a turn began: nothing has come back yet
      this.initialWaiting.add(this.activities.get(agent.id)!);
    }
    this.emit({ agent });
  }

  private onTask(task: Task): void {
    this.taskVersions.set(task.id, (this.taskVersions.get(task.id) ?? 0) + 1);
    const agentId = task.to.agentId;
    const previous = this.tasks.get(task.id);
    this.tasks.set(task.id, task);
    this.emit({ task });
    if (previous && isTerminal(previous.status)) return;
    const status = task.status;
    if (status === "completed" || status === "failed" || status === "cancelled" || status === "interrupted")
      this.notify({ agentId, kind: status === "completed" ? "done" : status, detail: task.title });
  }

  /** Workflow assignments publish accepted deliveries in the graph independently of the task ledger. */
  private workflowNotices(prior: WorkflowView, workflow: WorkflowView): void {
    const previousByAgent = new Map(prior.nodes.map(node => [node.agentId, node]));
    for (const node of workflow.nodes) {
      if (node.kind !== "task" || !node.agentId) continue;
      const previous = previousByAgent.get(node.agentId);
      if (!previous) continue;
      const delivered = node.deliveryId ? node.deliveryId !== previous.deliveryId :
        node.status === "completed" && (node.target !== previous.target || previous.status === "choosing");
      if (delivered)
        this.notify({ agentId: node.agentId, kind: "done", detail: node.name });
      if (!node.additionalResults?.length) continue;
      const known = new Set(previous.additionalResults?.map(result => result.id));
      for (const result of node.additionalResults) if (!known.has(result.id))
        this.notify({ agentId: node.agentId, kind: "done", detail: result.summary });
    }
    if (workflow.state === "completed" && prior.state !== "completed") {
      const owner = this.sessionAgent.get(workflow.sessionId);
      if (owner) this.notify({ agentId: owner, kind: "workflow", detail: "" });
    }
  }

  private onAgentRemoved(id: string): void {
    for (const [entryId, permission] of this.asking) if (permission.agentId === id) this.answer(entryId, "cancelled");
    for (const pending of this.nativeQuestions.values()) if (pending.agentId === id) pending.answer({ action: "cancel" });
    // Invalidate a pending history page too: it must not restore a removed agent.
    this.agentVersions.set(id, (this.agentVersions.get(id) ?? 0) + 1);
    for (const [sessionId, agentId] of this.sessionAgent) if (agentId === id) this.sessionAgent.delete(sessionId);
    for (const perAgent of [this.agents, this.transcripts, this.mains, this.growing, this.activities, this.tools, this.backgroundTools, this.historyUpdates, this.historyCursors, this.historyTurns, this.deferredHistory, this.historyLoading]) perAgent.delete(id);
    this.emit({ removedAgent: id });
  }

  /** Attach at the end of the log for a workspace snapshot, or with a page for a newly discovered agent. */
  private session(agent: AgentInfo, attachOnly = false): Promise<string> {
    const existing = this.mains.get(agent.id);
    if (existing) return existing;
    const sessionId = agent.mainSessionId;
    if (!sessionId) throw Error("This agent has no started session");
    // Live updates may arrive before the attachment's promise resolves.
    this.sessionAgent.set(sessionId, agent.id);
    this.historyUpdates.set(agent.id, []);
    const version = this.agentVersions.get(agent.id);
    const session = Promise.resolve().then(() => this.conn.request<HistoryPage>(History.page, { sessionId, attachOnly })).then(page => {
      if (this.sessionAgent.get(sessionId) !== agent.id) return sessionId;
      this.historyUpdates.set(agent.id, [...page.updates, ...(this.historyUpdates.get(agent.id) ?? [])]);
      this.historyCursors.set(agent.id, page.cursor);
      if (page.deferred && page.cursor != null) this.deferredHistory.add(agent.id);
      this.rebuildHistory(agent.id);
      if (this.agentVersions.get(agent.id) === version) this.onAgent(page.agent);
      // A newly discovered node can already have edits, questions or live permission requests.
      this.emit({ agentId: agent.id, transcript: this.transcriptPage(agent.id) });
      this.emit({ filesChanged: agent.workflowOwner ?? sessionId });
      return sessionId;
    });
    this.mains.set(agent.id, session);
    session.catch(() => { if (this.mains.get(agent.id) === session) this.mains.delete(agent.id); });
    return session;
  }

  /** Show an entry of an agent's transcript, in place of the one with its id if there is one. Nothing, once the agent is gone. */
  private imageReferences(update: SessionUpdate): SessionUpdate {
    const content = (block: any) => {
      const ref = block?._meta?.[History.imageKey] as HistoryImage | undefined;
      if (!ref) return block;
      const key = JSON.stringify(ref);
      this.historyImages.add(key);
      return { ...block, url: `${ARTIFACT_SCHEME}://history/image?workspace=${encodeURIComponent(this.paths.project)}&ref=${encodeURIComponent(key)}` };
    };
    const discarded = update._meta?.[Discarded.key] as Discarded | undefined;
    if (discarded) return { ...update, _meta: { ...update._meta, [Discarded.key]: { ...discarded, content: discarded.content.map(content) } } };
    return update.content ? { ...update, content: content(update.content) } : update;
  }

  async historyImage(key: string): Promise<{ data: string; mimeType: string }> {
    if (!this.historyImages.has(key)) throw new Error("unknown history image");
    return this.conn.request(History.image, JSON.parse(key));
  }

  private rebuildHistory(agentId: string): void {
    // Local inputs and permission requests may exist before any saved page has been read.
    const local = this.transcripts.get(agentId)?.filter(entry => entry.kind === "permission" || entry.kind === "input" &&
      (entry.unsent || entry.pending && this.pending.has(entry.id.slice(entry.id.indexOf(":") + 1)))) ?? [];
    this.transcripts.set(agentId, []);
    this.growing.delete(agentId);
    if (this.historyCursors.get(agentId) != null) this.historyTurns.set(agentId, new Map());
    else this.historyTurns.delete(agentId);
    const agent = this.agents.get(agentId);
    const updates = this.historyUpdates.get(agentId) ?? [];
    const run = agent?.currentTurnId && agent.state !== "idle" ? updates.findLast(update => {
      const run = update._meta?.[RunExt.key] as RunUpdate | undefined;
      // Late results of earlier runs retain their idle attribution.
      return run && run.turnId === agent.currentTurnId && (run.state === "running" || update.sessionUpdate === "session_info_update");
    })?._meta?.[RunExt.key] as RunUpdate | undefined : undefined;
    const live = this.activities.get(agentId), liveTools = this.tools.get(agentId);
    if (run?.state === "running") {
      this.activities.delete(agentId);
      this.tools.delete(agentId);
    }
    this.replaying = "history";
    try {
      if (agent?.mainSessionId) for (const update of updates) {
        const owner = update._meta?.[RunExt.key] as RunUpdate | undefined;
        this.replaying = run?.state === "running" && owner?.id === run.id && owner.turnId === run.turnId && owner.state === "running" ? "foreground" : "history";
        this.onUpdate(agent.mainSessionId, update);
      }
      // A long-lived async form's opening record can precede the loaded history page.
      for (const pending of this.nativeQuestions.values()) if (pending.agentId === agentId) this.put(agentId, pending.entry);
      for (const entry of local) {
        if (entry.kind === "permission" || !this.inputEntry(agentId, entry.id)) this.put(agentId, entry);
      }
      if (this.agents.get(agentId)?.state === "idle") {
        this.settle(agentId);
        this.finishTools(agentId);
      }
    } finally {
      this.replaying = false;
      if (run?.state === "running") {
        let replayed = this.activities.get(agentId);
        const tools = this.tools.get(agentId) ?? new Map<string, Activity>();
        let useReplay = !live || this.initialWaiting.has(live);
        for (const [id, observed] of liveTools ?? []) {
          const recovered = tools.get(id);
          if (!recovered) {
            const card = this.transcripts.get(agentId)?.find(entry => entry.id === id);
            if (card?.kind === "tool" && card.turnId === undefined && TOOL_ACTIVITY[card.status]) {
              tools.set(id, observed); // Live updates from older backends may have no run attribution.
              continue;
            }
          } else if (recovered.kind === observed.kind) {
            const phase = recovered.detail === observed.detail ? observed : { ...recovered, since: observed.since };
            tools.set(id, phase);
            if (replayed === recovered) replayed = phase;
          }
          if (observed === live) useReplay = true;
        }
        if (tools.size) this.tools.set(agentId, tools);
        if (live) this.activities.set(agentId, live);
        else this.activities.delete(agentId);
        // A sparse live patch may only gain its tool phase and title once its earlier history arrives.
        // A real-time model reply or wait still takes precedence over the replay.
        if (useReplay && replayed) this.does(agentId, replayed);
      }
    }
  }

  private transcriptPage(agentId: string): TranscriptPage {
    return { entries: this.transcripts.get(agentId) ?? [], cursor: this.historyCursors.get(agentId) ?? null,
      partialTurnIds: this.partialTurnIds(agentId), ...(this.deferredHistory.has(agentId) && { deferred: true }) };
  }

  /** Prepend one page. Opening a lane requests only its first page, even when reopened during a read. */
  history(agentId: string, initialOnly = false): Promise<TranscriptPage> {
    const prior = this.historyLoading.get(agentId);
    if (prior) return prior;
    const cursor = this.historyCursors.get(agentId) ?? null;
    const sessionId = this.agents.get(agentId)?.mainSessionId;
    if (cursor === null || !sessionId || initialOnly && !this.deferredHistory.has(agentId)) return Promise.resolve(this.transcriptPage(agentId));
    const loading = this.conn.request<HistoryPage>(History.page, { sessionId, before: cursor }).then((page) => {
      if (this.sessionAgent.get(sessionId) !== agentId) return this.transcriptPage(agentId);
      this.historyUpdates.set(agentId, [...page.updates, ...(this.historyUpdates.get(agentId) ?? [])]);
      this.historyCursors.set(agentId, page.cursor);
      this.deferredHistory.delete(agentId);
      this.rebuildHistory(agentId);
      const transcript = this.transcriptPage(agentId);
      this.emit({ agentId, transcript });
      return transcript;
    }).finally(() => { if (this.historyLoading.get(agentId) === loading) this.historyLoading.delete(agentId); });
    this.historyLoading.set(agentId, loading);
    return loading;
  }

  private partialTurnIds(agentId: string): string[] {
    return Array.from(this.historyTurns.get(agentId) ?? []).filter(([, complete]) => !complete).map(([id]) => id);
  }

  private trackHistoryTurn(agentId: string, update: SessionUpdate): void {
    const turns = this.historyTurns.get(agentId);
    if (!turns) return;
    const turn = historyTurn(update);
    if (!turn || turn.record === "metadata") return;
    const complete = turn.record !== "entry";
    const prior = turns.get(turn.id);
    if (prior || prior === complete) return;
    turns.set(turn.id, complete);
    if (!this.replaying && (prior === false || !complete)) this.emit({ agentId, partialTurnIds: this.partialTurnIds(agentId) });
  }

  private put(agentId: string, entry: Entry): void {
    const entries = this.transcripts.get(agentId);
    if (!entries) return;
    const index = entries.findIndex((e) => e.id === entry.id);
    if (index < 0) entries.push(entry);
    else entries[index] = entry;
    this.emit({ agentId, entry });
  }

  private drop(agentId: string, entryId: string): void {
    const index = this.transcripts.get(agentId)?.findIndex((e) => e.id === entryId) ?? -1;
    if (index < 0) return;
    this.transcripts.get(agentId)!.splice(index, 1);
    this.emit({ agentId, removedEntry: entryId });
  }

  private newId(): string {
    return `e${++this.seq}`;
  }

  /** The agent's output so far is complete: whatever comes next starts a new entry. */
  private settle(agentId: string, runId?: string): void {
    const entries = this.growing.get(agentId);
    if (!entries) return;
    for (const [key, entry] of entries) {
      if (runId && entry.run?.id !== runId) continue;
      entries.delete(key);
      this.put(agentId, { ...entry, streaming: false });
    }
    if (!entries.size) this.growing.delete(agentId);
  }

  /** `items`: the Hub's view of the list (`id`), or the ACP list of a `state_update` (`toolCallId`, `terminalId`). */
  private setBackgroundTools(agentId: string, items?: ComposerState["background"] | Record<string, unknown>[] | null): void {
    if (!Array.isArray(items)) return;
    const ids = items.map((item: Record<string, unknown>) => item.type === "subagent" ? undefined : item.id ?? item.toolCallId ?? item.terminalId).filter((id): id is string => typeof id === "string");
    this.backgroundTools.set(agentId, new Set(ids));
    const sessionId = this.agents.get(agentId)?.mainSessionId;
    if (!sessionId) return;
    for (const id of this.tools.get(agentId)?.keys() ?? []) {
      if (this.isBackgroundTool(agentId, sessionId, id)) this.toolActivity(agentId, id, undefined);
    }
    // A card says whether its work goes on in the background. One that left the list with no final status ended
    // with a result nobody reported: it is not called a success or a failure.
    for (const entry of this.transcripts.get(agentId) ?? []) {
      if (entry.kind !== "tool") continue;
      const listed = this.isBackgroundTool(agentId, sessionId, entry.id);
      if (listed && TOOL_ACTIVITY[entry.status] && !entry.background) this.put(agentId, { ...entry, background: true });
      else if (!listed && entry.background) {
        const { background: _, ...rest } = entry;
        this.put(agentId, TOOL_ACTIVITY[rest.status] ? { ...rest, status: "unknown", backgroundEnded: true } : rest);
      }
    }
  }

  private isBackgroundTool(agentId: string, sessionId: string, entryId: string): boolean {
    for (const id of this.backgroundTools.get(agentId) ?? []) {
      if (entryId === `${sessionId}:${id}` || this.terminalViews.refers(entryId, sessionId, id)) return true;
    }
    return false;
  }

  private finishTools(agentId: string): void {
    const sessionId = this.agents.get(agentId)?.mainSessionId;
    for (const entry of this.transcripts.get(agentId) ?? []) {
      if (entry.kind === "tool" && TOOL_ACTIVITY[entry.status] && !entry.backgroundEnded && !(sessionId && this.isBackgroundTool(agentId, sessionId, entry.id)))
        this.put(agentId, { ...entry, status: "failed" });
    }
  }

  /** Note what an agent is doing, when that is news. `null`: its turn is over. */
  private does(agentId: string, phase: "waiting" | "thinking" | "writing" | Activity | null): void {
    if (this.replaying === "history") return;
    const prior = this.activities.get(agentId);
    if (prior) this.initialWaiting.delete(prior);
    if (phase === null) {
      this.tools.delete(agentId);
      if (this.activities.delete(agentId)) this.emit({ agentId, activity: null });
    } else {
      if (typeof phase === "string" ? prior?.kind === phase : prior === phase) return;
      const activity = typeof phase === "string" ? { kind: phase, since: new Date().toISOString() } : phase;
      this.activities.set(agentId, activity);
      this.emit({ agentId, activity });
    }
  }

  private toolActivity(agentId: string, id: string, kind: Activity["kind"] | undefined, title = "", first = false): void {
    const open = this.tools.get(agentId) ?? new Map<string, Activity>();
    const prior = open.get(id);
    const shown = this.activities.get(agentId);
    if (!kind) {
      open.delete(id);
      if (!open.size) this.tools.delete(agentId);
      // A result can arrive while the model is already replying, or as the call's first event.
      if ((prior && shown === prior) || (first && !open.size)) this.does(agentId, [...open.values()].at(-1) ?? "waiting");
      return;
    }
    const detail = title.replace(/\s+/g, " ").slice(0, 120);
    if (prior?.kind === kind && prior.detail === detail) return;
    const started = prior?.kind !== kind;
    const activity = { kind, detail, since: started ? new Date().toISOString() : prior.since };
    if (started) open.delete(id); // New phases go last; a title patch keeps the call's place and clock.
    open.set(id, activity);
    this.tools.set(agentId, open);
    if (started || shown === prior) this.does(agentId, activity);
  }

  private onUpdate(sessionId: string, event: SessionUpdate): void {
    const agentId = this.sessionAgent.get(sessionId);
    if (!agentId) return;
    let update = userVisibleUpdate(event);
    if (!update) return;
    this.trackHistoryTurn(agentId, update);
    if (!this.replaying) this.historyUpdates.get(agentId)?.push(update);
    if (update.sessionUpdate === "state_update") {
      if (this.replaying) return;
      this.setBackgroundTools(agentId, update.background);
      const agent = this.agents.get(agentId);
      if (update.state === "idle") {
        this.settle(agentId);
        this.does(agentId, null);
        this.finishTools(agentId);
        // Background work's requests belong to no turn: the Hub withdraws them when their binding ends.
        for (const [entryId, asked] of this.asking) if (asked.agentId === agentId && !asked.entry.background) this.answer(entryId, "cancelled");
      }
      if (agent && ["idle", "running", "requires_action"].includes(update.state)) this.onAgent({
        ...agent, state: update.state, ...(update.state === "idle" && { currentTurnId: undefined }),
      });
      return;
    }
    update = this.imageReferences(update);
    const run = update._meta?.[RunExt.key] as RunUpdate | undefined;
    const offTurn = run?.turnId === null;
    if (update.sessionUpdate === "session_info_update" && run) {
      if (run.state === "idle") {
        this.settle(agentId, run.id);
        // Mark every segment of this execution, including output before an insertion claimed it.
        for (const entry of this.transcripts.get(agentId) ?? []) {
          if (entry.kind === "output" && entry.run?.id === run.id) this.put(agentId, { ...entry, streaming: false, stopReason: run.stopReason, runOrigin: run.origin });
        }
      } else {
        // An ownership change starts a new segment; it never changes the owner of earlier text.
        const entries = this.growing.get(agentId);
        if (entries) for (const entry of entries.values()) if (entry.run?.id === run.id && entry.run.turnId !== run.turnId) this.settle(agentId, run.id);
      }
      return;
    }
    if (update.sessionUpdate === "agent_thought_chunk") return offTurn || run?.state === "idle" ? undefined : this.does(agentId, "thinking");
    const boundary = update.sessionUpdate === "session_info_update" ? (update._meta?.[Boundaries.key] as Boundary | undefined) : undefined;
    if (boundary) {
      this.settle(agentId);
      return this.put(agentId, { id: this.newId(), kind: "boundary", boundary });
    }
    const info = update.sessionUpdate === "session_info_update" ? update._meta : undefined;
    const publication = info && conversationEntry(update, sessionId);
    if (publication) {
      const id = `publication:${JSON.stringify([sessionId, publication.source.id, publication.id])}`;
      const prior = this.transcripts.get(agentId)?.find(entry => entry.id === id);
      if (prior && (!publication.withdrawn || prior.kind !== "publication" || prior.withdrawn)) return;
      // New publications split a streaming reply. A rollback replaces the existing entry in place.
      if (!prior) this.settle(agentId);
      return this.put(agentId, { id, kind: "publication", source: publication.source, markdown: publication.markdown,
        ...(publication.withdrawn && { withdrawn: true }) });
    }
    // Transcript records also replay legacy questions. Only a live request makes a card answerable.
    const question = info?.[Question.key] as Question | undefined;
    if (question) {
      const id = `${sessionId}:question:${question.id}`;
      const prior = this.transcripts.get(agentId)?.find((e): e is Extract<Entry, { kind: "question" }> => e.id === id && e.kind === "question");
      const entry: Extract<Entry, { kind: "question" }> = { ...prior, id, kind: "question", questionId: question.id,
        turnId: question.turnId ?? prior?.turnId, ...(question.background || prior?.background ? { background: true } : {}), questions: question.questions ?? prior?.questions ?? [], state: question.state,
        ...(question.source ? { source: question.source } : {}), ...(question.delivery ? { delivery: question.delivery } : {}) };
      if (question.state === "open") {
        this.settle(agentId);
        if (question.source !== "acp" && !prior) this.notify({ agentId, kind: "question", detail: entry.questions[0]?.question ?? "", entryId: id });
        return this.put(agentId, { ...entry, answerable: this.nativeQuestions.has(question.id) });
      }
      if (question.reply && question.state !== "superseded") {
        this.replies.add(question.reply);
        const input = this.inputEntry(agentId, `${sessionId}:${question.reply}`);
        if (input) this.put(agentId, { ...input, reply: true });
      }
      if (!this.replaying) this.nativeQuestions.get(question.id)?.answer({ action: "cancel" });
      if (prior || question.questions) this.put(agentId, { ...entry, answerable: false, ...(question.answers ? { answers: question.answers } : {}) });
      return;
    }
    const accepted = info?.[Accepted.key] as Accepted | undefined;
    if (accepted) {
      // xsb has it, and the model not yet: it waits, also after a restart, until it is in or discarded (same id).
      const id = `${sessionId}:${accepted.messageId}`;
      this.pending.delete(accepted.messageId);
      this.unsend(accepted.messageId);
      const prior = this.inputEntry(agentId, id);
      if (prior && !prior.pending && !prior.unsent) return;
      return this.put(agentId, { id, kind: "input", origin: accepted.origin, content: accepted.content, pending: true });
    }
    const delivery = info?.[MessageDelivery.key] as MessageDelivery | undefined;
    if (delivery) {
      const prior = this.inputEntry(agentId, `${sessionId}:${delivery.messageId}`);
      if (prior && prior.pending) this.put(agentId, { ...prior, delivery: delivery.state,
        canCancel: delivery.canCancel, canSendNow: delivery.canSendNow, isQueueHead: delivery.isHead, targetTurnId: delivery.targetTurnId, sendNowBlockedBy: delivery.sendNowBlockedBy });
      return;
    }
    const discarded = info?.[Discarded.key] as Discarded | undefined;
    if (discarded) {
      // The model did not see it: it stays where it was, said so and why; never taken out of the transcript.
      const id = `${sessionId}:${discarded.messageId}`;
      const prior = this.inputEntry(agentId, id);
      this.pending.delete(discarded.messageId);
      if (discarded.resentAs) return prior && this.put(agentId, { ...prior, owed: false, resentAs: discarded.resentAs });
      return this.put(agentId, { id, kind: "input", origin: prior?.origin ?? discarded.origin, content: prior?.content?.length ? prior.content : discarded.content,
        pending: false, unsent: false, discarded: true, reason: discarded.reason ?? prior?.reason ?? "stopped", detail: discarded.detail ?? prior?.detail, owed: !!discarded.owed });
    }
    const redelivered = info?.[Redelivered.key] as Redelivered | undefined;
    if (redelivered) {
      // Owed messages went to the model in front of a later one: the model has them now.
      for (const messageId of redelivered.messageIds) {
        const prior = this.inputEntry(agentId, `${sessionId}:${messageId}`);
        if (prior) this.put(agentId, { ...prior, owed: false, redelivered: true });
      }
      return;
    }
    const failed = info?.[TurnFailure.key] as { turnId?: string; message: string; data?: unknown } | undefined;
    if (failed) {
      this.does(agentId, null);
      // A turn that a task or a message started failed: nobody else would hear of it.
      this.settle(agentId);
      const text = this.say(new RpcError(-32603, failed.message, failed.data));
      this.put(agentId, { id: this.newId(), kind: "error", turnId: failed.turnId, text });
      // The hub settles this session's running ledger tasks immediately after reporting its turn failure.
      if (!this.replaying && ![...this.tasks.values()].some(task => !task.tool && task.to.sessionId === sessionId && task.status === "running"))
        this.notify({ agentId, kind: "failed", detail: text });
      return;
    }
    if (update.sessionUpdate === "agent_message_chunk") {
      if (update.content?.type === "text" && update.content.text === "") return;
      if (!offTurn && run?.state !== "idle") this.does(agentId, "writing");
      const entries = this.growing.get(agentId) ?? new Map<string, Extract<Entry, { kind: "output" }>>();
      const key = run ? JSON.stringify([run.id, run.turnId]) : "legacy";
      const entry = entries.get(key) ?? { id: this.newId(), kind: "output" as const, content: [], streaming: run?.state !== "idle", ...(run ? { run: { id: run.id, turnId: run.turnId } } : {}) };
      entry.content = append(entry.content, update.content);
      if (run?.state === "idle") { entry.streaming = false; entry.stopReason = run.stopReason; entry.runOrigin = run.origin; }
      entries.set(key, entry);
      this.growing.set(agentId, entries);
      return this.put(agentId, { ...entry });
    }
    if (update.sessionUpdate === "user_message_chunk") {
      // A message arrives block by block under one id.
      const id = `${sessionId}:${update.messageId}`;
      const prior = this.inputEntry(agentId, id);
      const deliveredAs = update._meta?.[DeliveredAs.key] as DeliveredAs | undefined;
      // Its first block settles the waiting entry (`Accepted`) into the one the model has; the rest follow it.
      if (prior && !prior.pending && !prior.unsent && !prior.discarded) return this.put(agentId, { ...prior, content: append(prior.content, update.content) });
      // Input marks where a turn begins, or where a message entered the running one: what was said before is complete.
      this.settle(agentId);
      // An insertion receipt can arrive after its tool has started. Keep that tool's name and start time.
      if (!this.tools.get(agentId)?.size) this.does(agentId, "waiting");
      this.pending.delete(update.messageId);
      this.unsend(update.messageId);
      this.put(agentId, { id, kind: "input", origin: (update._meta?.[OriginExt.key] as OriginMeta | undefined) ?? prior?.origin ?? { kind: "user" }, content: [update.content], ...(deliveredAs ? { deliveredAs } : {}), ...(this.replies.has(update.messageId) ? { reply: true } : {}) });
    } else if (update.sessionUpdate === "terminal_update" || update.sessionUpdate === "terminal_output_chunk") {
      for (const id of this.terminalViews.update(sessionId, update)) {
        const tool = this.transcripts.get(agentId)?.find((e): e is Tool & { id: string } => e.kind === "tool" && e.id === id);
        if (tool) this.put(agentId, { ...tool, terminalOutput: this.terminalViews.read(id) });
      }
    } else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      const id = `${sessionId}:${update.toolCallId}`;
      const prior = this.transcripts.get(agentId)!.find((e): e is Tool & { id: string } => e.id === id);
      // Only a new card splits the reply. Later patches update that card in place.
      if (!prior) this.settle(agentId, run?.id);
      const directory = this.agents.get(agentId)?.workspace ?? this.paths.project;
      const fileUri = (target: string) => pathToFileURL(this.paths.resolveStored(path.resolve(directory, target))).href;
      const changes = update.content === undefined ? prior?.changes : fileChanges(update.content).map(change => ({ ...change, uri: fileUri(change.path) }));
      const name = update.name === undefined ? prior?.name : update.name ?? undefined;
      const input = update.rawInput === undefined ? update.input ?? prior?.input : update.rawInput ?? undefined;
      // History preserves Codex's saved image path and the target of Claude edits with no diff.
      const imagePath = update.rawOutput === undefined ? prior?.imagePath : update.rawOutput?.savedPath;
      const savedPath = imagePath ?? (changes?.length ? undefined : fileEditPath(name, input));
      const savedFile = typeof savedPath === "string" && savedPath ? { path: savedPath, uri: fileUri(savedPath) } : undefined;
      const title = update.title === undefined ? prior?.title ?? name ?? "" : update.title ?? "";
      const status = update.status === undefined ? prior?.status ?? "pending" : TOOL_STATUS.get(update.status ?? "pending") ?? "unknown";
      const toolKind = update.kind ?? prior?.toolKind;
      const background = TOOL_ACTIVITY[status] && this.isBackgroundTool(agentId, sessionId, id);
      this.put(agentId, { id, kind: "tool", turnId: run ? run.turnId : prior?.turnId, title, status, toolKind, changes, savedFile, imagePath, name, input,
        ...(background ? { background: true } : {}),
        output: update.output ?? update.rawOutput ?? update.content ?? prior?.output,
        terminalOutput: this.terminalViews.attach(id, sessionId, update.content) ?? prior?.terminalOutput,
      });
      const hasFiles = status === "done" && (!!changes?.length || !!savedFile);
      const hadFiles = prior?.status === "done" && (!!prior.changes?.length || !!prior.savedFile);
      // The starting diff can precede the oldest loaded page. A sparse completion then
      // refreshes the authoritative list; it supplies no change to display in the chat.
      const unseenDetails = update.status === "completed" && prior?.status !== "done" && toolKind !== "read" &&
        this.historyCursors.get(agentId) != null && (changes === undefined || (update.rawOutput === undefined && !savedFile));
      if (!this.replaying && (unseenDetails || hasFiles !== hadFiles || (hasFiles && (changes !== prior?.changes || savedFile?.path !== prior?.savedFile?.path)))) {
        const owner = this.sessionOwner(agentId);
        if (owner) this.emit({ filesChanged: owner });
      }
      if (this.replaying !== "history" && !offTurn && run?.state !== "idle") {
        const background = this.isBackgroundTool(agentId, sessionId, id);
        this.toolActivity(agentId, id, background ? undefined : TOOL_ACTIVITY[status], title || name || "", !prior && !background);
      }
    }
  }

  // ---- talking to an agent ----------------------------------------------------

  /**
   * Say something to the agent. The user's word never waits: the hub starts a
   * turn with it, or puts it into the one that is running. The message shows
   * at once; the hub sends it back under the same id when it has become part
   * of a turn, and that entry takes the place of this one.
   */
  async send(agentId: string, content: Content, target?: string, again?: { messageId?: string; resendOf?: string }): Promise<void> {
    const agent = this.agents.get(agentId)!;
    // One id for the message, kept until xsb has it: sent again under it, it is never a second copy (the hub knows it).
    const messageId = again?.messageId ?? `m_${randomUUID()}`;
    let sessionId: string;
    try {
      sessionId = await this.session(agent);
    } catch (e) {
      const text = this.why(e);
      this.put(agentId, { id: `unsent:${messageId}`, kind: "input", origin: { kind: "user" }, content, discarded: true, unsent: true, reason: "failed", detail: text });
      this.notify({ agentId, kind: "failed", detail: text });
      return;
    }
    const id = `${sessionId}:${messageId}`;
    this.drop(agentId, `unsent:${messageId}`);
    this.pending.add(messageId);
    this.outbox(agentId, messageId, content, again?.resendOf);
    this.put(agentId, { id, kind: "input", origin: { kind: "user" }, content, pending: true });
    // Answered once it is in the conversation. Once xsb has it (`Accepted`), the transcript says what becomes of it:
    // in the conversation, or discarded and why (and whether it is owed to the model with the next message).
    await this.conn.request("session/prompt", { sessionId, prompt: content, _meta: { [OriginExt.key]: { messageId, ...(again?.resendOf ? { resendOf: again.resendOf } : {}) }, [Workflow.target]: target } }).catch((e) => {
      if (!this.pending.delete(messageId)) return;
      // xsb did not take it, or its answer was lost: shown as not delivered, to be sent again under the same id.
      const prior = this.inputEntry(agentId, id);
      this.put(agentId, { id, kind: "input", origin: prior?.origin ?? { kind: "user" }, content: prior?.content ?? content, discarded: true, unsent: true, reason: "failed", detail: this.why(e) });
    });
  }

  /**
   * Send again a message the model did not see. One xsb never had goes again under its own id; one it discarded goes
   * as a message of its own that names it (`resendOf`), so that it is no longer owed and never reaches the model twice.
   */
  async resend(agentId: string, entryId: string): Promise<void> {
    const entry = this.inputEntry(agentId, entryId);
    if (!entry?.discarded || entry.origin.kind !== "user" || entry.redelivered || entry.resentAs) throw new Error("this message cannot be sent again");
    const messageId = entryId.slice(entryId.indexOf(":") + 1);
    if (entry.unsent) {
      const replacement = randomUUID();
      this.put(agentId, { ...entry, resentAs: replacement });
      this.unsend(messageId);
      return this.send(agentId, entry.content, undefined, { messageId: replacement });
    }
    return this.send(agentId, entry.content, undefined, { resendOf: messageId });
  }

  async cancelMessage(agentId: string, entryId: string): Promise<void> {
    const entry = this.inputEntry(agentId, entryId);
    if (!entry?.pending || !entry.canCancel) throw new Error("this message is no longer queued");
    await this.conn.request(MessageDelivery.cancel, { sessionId: await this.session(this.agents.get(agentId)!), messageId: entryId.slice(entryId.indexOf(":") + 1) });
  }

  async sendMessageNow(agentId: string, entryId: string): Promise<void> {
    const entry = this.inputEntry(agentId, entryId);
    if (!entry?.pending || !entry.canSendNow || !entry.targetTurnId) throw new Error("only the queue head can be sent now");
    await this.conn.request(MessageDelivery.sendNow, { sessionId: await this.session(this.agents.get(agentId)!),
      messageId: entryId.slice(entryId.indexOf(":") + 1), targetTurnId: entry.targetTurnId });
  }

  private inputEntry(agentId: string, id: string): Extract<Entry, { kind: "input" }> | undefined {
    return this.transcripts.get(agentId)?.find((e): e is Extract<Entry, { kind: "input" }> => e.id === id && e.kind === "input");
  }

  // ---- the outbox: messages xsb may not have yet --------------------------------

  private get outboxFile(): string {
    return path.join(this.paths.dir, "desktop", "outbox.json");
  }

  private readOutbox(): Record<string, { agentId: string; content: Content; resendOf?: string }> {
    try { return JSON.parse(fs.readFileSync(this.outboxFile, "utf8")) ?? {}; } catch { return {}; }
  }

  private writeOutbox(outbox: Record<string, unknown>): void {
    fs.mkdirSync(path.dirname(this.outboxFile), { recursive: true });
    const temporary = `${this.outboxFile}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(outbox));
    fs.renameSync(temporary, this.outboxFile);
  }

  /** Kept on disk until xsb has the message: a restart in between still shows it, as not delivered. */
  private outbox(agentId: string, messageId: string, content: Content, resendOf?: string): void {
    this.writeOutbox({ ...this.readOutbox(), [messageId]: { agentId, content, ...(resendOf ? { resendOf } : {}) } });
  }

  private unsend(messageId: string): void {
    const outbox = this.readOutbox();
    if (!(messageId in outbox)) return;
    delete outbox[messageId];
    this.writeOutbox(outbox);
  }

  /** After a restart: what the hub never got is shown as not delivered; what it got, its transcript shows. */
  private async restoreOutbox(): Promise<void> {
    const outbox = this.readOutbox();
    const ids = Object.keys(outbox);
    if (!ids.length) return;
    let states: Record<string, string>;
    try { ({ states } = await this.conn.request<{ states: Record<string, string> }>(Ledger.status, { messageIds: ids })); } catch { return; }
    if (!states) return; // A hub without the query: its transcript is all there is to show.
    for (const [messageId, { agentId, content }] of Object.entries(outbox)) {
      const sessionId = this.agents.get(agentId)?.mainSessionId;
      if (states[messageId] !== "unknown" || !sessionId) { this.unsend(messageId); continue; }
      this.put(agentId, { id: `${sessionId}:${messageId}`, kind: "input", origin: { kind: "user" }, content, discarded: true, unsent: true, reason: "failed" });
    }
  }

  /** Clear the agent's context: its model starts anew and sees nothing of what was said. The transcript keeps it. */
  async clear(agentId: string): Promise<void> {
    const sessionId = await this.mains.get(agentId);
    if (sessionId) await this.conn.request(Boundaries.clear, { sessionId }).catch((e) => this.put(agentId, { id: this.newId(), kind: "error", turnId: null, text: this.why(e) }));
  }

  /** Stop the running turn. Its open permission requests are void; background work's are not the turn's. */
  async cancel(agentId: string): Promise<void> {
    for (const [entryId, asked] of this.asking) if (asked.agentId === agentId && !asked.entry.background) this.answer(entryId, "cancelled");
    const sessionId = await this.mains.get(agentId);
    if (sessionId) this.conn.notify("session/cancel", { sessionId });
  }

  /** Stop one item of the main session's background list; the turn and the other items go on. */
  async cancelBackground(agentId: string, type: string, id: string): Promise<void> {
    const sessionId = await this.mains.get(agentId);
    if (!sessionId) throw RpcError.notFound("conversation");
    await this.conn.request(SessionControls.cancelBackground, { sessionId, type, id });
  }

  private async onPermission(request: PermissionRequest, signal: AbortSignal): Promise<PermissionResponse> {
    if (!this.live) await this.ready;
    if (signal.aborted || this.left || this.conn.isClosed) return { outcome: { outcome: "cancelled" } };
    const agentId = this.sessionAgent.get(request.sessionId);
    // A session this window does not show, or no window at all: leave the question to a client that can show it.
    if (!agentId || this.hidden) throw RpcError.notFound(`session ${request.sessionId}`);
    this.settle(agentId);
    const background = request._meta?.[BackgroundRequest.key] != null;
    const entry = {
      id: `${request.sessionId}:permission:${randomUUID()}`,
      kind: "permission" as const,
      ...(background ? { background: true } : {}),
      turnId: background ? null : (request._meta?.[TurnExt.key] as { id?: string } | undefined)?.id ?? this.agents.get(agentId)?.currentTurnId,
      detail: request.title || request.subject?.toolCall?.title || request.subject?.toolCall?.toolCallId || "",
    };
    return new Promise(resolve => {
      const cancel = () => this.answer(entry.id, "cancelled");
      const answer = (response: PermissionResponse) => {
        signal.removeEventListener("abort", cancel);
        resolve(response);
      };
      this.asking.set(entry.id, { agentId, entry, request, answer });
      signal.addEventListener("abort", cancel, { once: true });
      this.put(agentId, entry);
      this.notify({ agentId, kind: "permission", detail: entry.detail, entryId: entry.id });
    });
  }

  answerQuestion(agentId: string, answer: Answer): void {
    const pending = this.nativeQuestions.get(answer.questionId);
    if (!pending || pending.agentId !== agentId) throw RpcError.notFound("This question has expired");
    pending.answer(answer.skipped ? { action: "decline" }
      : { action: "accept", content: elicitationContent(pending.form, answer.answers ?? []) });
  }

  private async onElicitation(request: import("@xsb/protocol").FormElicitationRequest, signal: AbortSignal): Promise<ElicitationResponse> {
    if (!this.live) await this.ready;
    if (signal.aborted || this.left || this.conn.isClosed) return { action: "cancel" };
    const agentId = this.sessionAgent.get(request.sessionId);
    if (!agentId || this.hidden) throw RpcError.notFound(`session ${request.sessionId}`);
    const form = elicitationForm(request);
    const question = request._meta?.[Question.key] as Pick<Question, "id" | "turnId" | "background"> | undefined;
    const questionId = question?.id;
    if (!questionId) throw RpcError.invalidParams("Missing question identity");
    if (this.nativeQuestions.has(questionId)) throw RpcError.invalidParams("Duplicate question identity");
    const id = `${request.sessionId}:question:${questionId}`;
    const entry: Extract<Entry, { kind: "question" }> = { id, kind: "question", source: "acp", questionId, turnId: question?.turnId, ...(question?.background ? { background: true } : {}), state: "open",
      answerable: true, questions: form.questions, ...((request._meta?.codex as any)?.delivery === "async" ? { delivery: "async" } : {}) };
    return new Promise((resolve) => {
      let settled = false;
      const answer = (response: ElicitationResponse) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", cancel);
        this.nativeQuestions.delete(questionId);
        this.put(agentId, { ...entry, answerable: false });
        resolve(response);
      };
      const cancel = () => answer({ action: "cancel" });
      this.nativeQuestions.set(questionId, { agentId, form, entry, answer });
      this.put(agentId, entry);
      this.notify({ agentId, kind: "question", detail: form.questions[0]?.question ?? request.message, entryId: id });
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) cancel();
    });
  }


  /** Answer the permission request an entry shows. */
  permit(entryId: string, allow: boolean): void {
    this.answer(entryId, allow ? "allowed" : "rejected");
  }

  private answer(entryId: string, outcome: "allowed" | "rejected" | "cancelled"): void {
    const asked = this.asking.get(entryId);
    if (!asked) return;
    this.asking.delete(entryId);
    const option = outcome !== "cancelled" && asked.request.options.find((o) => o.kind.startsWith(outcome === "allowed" ? "allow" : "reject"));
    asked.answer({ outcome: option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" } });
    this.put(asked.agentId, { ...asked.entry, outcome });
  }

  async newSession(backend?: string, title?: string): Promise<AgentInfo> {
    const result = await this.conn.request("session/new",{title,_meta:{[Workflow.backend]:backend}});
    return this.agents.get(result._meta[Agents.sessionKey])!;
  }

  /** The user's tool servers changed: conversations take them by resuming their backend session in a new process. */
  applyTools(): Promise<{ waiting: number }> {
    return this.conn.request(ToolServers.apply, {});
  }

  /** The user's title for a conversation, overriding automatic backend titles. */
  async renameConversation(agentId: string, title: string): Promise<AgentInfo> {
    const { agent } = await this.conn.request<{ agent: AgentInfo }>(Agents.set, { agentId, title });
    this.onAgent(agent);
    return agent;
  }

  setAutoArchive(autoArchive: boolean): Promise<{ autoArchive: boolean }> {
    return this.conn.request(ConversationArchive.set, { autoArchive });
  }

  async setConversationArchived(agentId: string, archived: boolean): Promise<AgentInfo> {
    const { agent } = await this.conn.request<{ agent: AgentInfo }>(ConversationArchive.update, { agentId, archived });
    return agent;
  }

  /** The icon the user chose for a conversation; "" is the default. */
  async setAvatar(agentId: string, avatar: string): Promise<AgentInfo> {
    const { agent } = await this.conn.request<{ agent: AgentInfo }>(Agents.set, { agentId, avatar });
    this.onAgent(agent);
    return agent;
  }

  /** Move a conversation that was never given to its agent program to another backend (the hub refuses one that was). */
  async setBackend(agentId: string, backend: string): Promise<AgentInfo> {
    const { agent } = await this.conn.request<{ agent: AgentInfo }>(Agents.set, { agentId, backend });
    this.onAgent(agent);
    return agent;
  }

  /**
   * Move a conversation its agent program has onto another backend: a new conversation, whose model reads this one
   * as history (`Agents.migrate`). Returns the new conversation.
   */
  async migrate(agentId: string, backend: string): Promise<AgentInfo> {
    const { agent } = await this.conn.request<{ agent: AgentInfo }>(Agents.migrate, { agentId, backend });
    this.onAgent(agent);
    return agent;
  }

  /** Delete a conversation (`Agents.delete`): it leaves the list when the hub says it is removed. Its files stay until `cleanUp`. */
  async deleteConversation(agentId: string): Promise<void> {
    await this.conn.request(Agents.delete, { agentId });
  }

  /** Remove for good what deleted conversations left in `.xsb2/` (`Agents.purge`). */
  cleanUp(): Promise<{ conversations: number; bytes: number }> {
    return this.conn.request(Agents.purge, {});
  }

  async composerState(agentId: string, discover = false): Promise<ComposerState> {
    const sessionId = await this.session(this.agents.get(agentId)!);
    return this.conn.request(SessionControls.get, { sessionId, discover });
  }

  async setComposerOption(agentId: string, configId: string, value: string) {
    const sessionId = await this.session(this.agents.get(agentId)!);
    await this.conn.request("session/set_config_option", { sessionId, configId, type: "id", value });
    return this.conn.request<ComposerState>(SessionControls.get, { sessionId });
  }

  stopWorkflow(sessionId: string, version: string, node?: string) {
    return this.conn.request(Workflow.stop, { sessionId, version, node });
  }

  // ---- artifacts --------------------------------------------------------------

  canServeArtifact(file: string, key: string | null): boolean {
    const known = this.artifacts.get(file);
    return !!known && (!known.linkKey || known.linkKey === key);
  }

  private resolveArtifactLink(href: string, agentId?: string, options: { baseFile?: string; localOnly?: boolean } = {}): string {
    const agent = agentId ? this.agents.get(agentId) : undefined;
    const { baseFile, localOnly } = options;
    const directory = baseFile ? path.dirname(baseFile) : agent?.workspace || this.paths.project;
    const file = this.paths.resolveStored(artifactPath(href, directory));
    if (localOnly && file.startsWith("\\\\")) throw new Error("not a local file");
    // Project-relative links also occur when the agent has its own working directory.
    if (!baseFile && directory !== this.paths.project && !fs.existsSync(file)) return artifactPath(href, this.paths.project);
    return file;
  }

  /** A file explicitly clicked in the transcript or another document. */
  openArtifact(href: string, agentId?: string, baseFile?: string): Artifact {
    if (baseFile && !this.artifacts.has(baseFile)) throw new Error("unknown source document");
    const artifact = this.artifact(this.resolveArtifactLink(href, agentId, { baseFile }), agentId ?? "");
    if (!artifact) throw new Error(`file not found: ${href}`);
    return artifact;
  }

  /** Recheck an already-open preview without admitting another path into the preview server. */
  refreshArtifact(id: string): void {
    const known = this.artifacts.get(id);
    if (!known) return;
    if (this.artifact(id, known.agentId, undefined, known.linkKey) || known.missing) return;
    const missing = { ...known, missing: true };
    this.artifacts.set(id, missing);
    this.emit({ artifact: missing });
  }

  /** Successful edits and local files delivered by Markdown workflow tasks share one catalog entry per path. */
  async conversationFiles(sessionId: string): Promise<Artifact[]> {
    const { files } = await this.conn.request<{ files: { path: string; agentId: string }[] }>(History.files, { sessionId });
    const items = new Map<string, Artifact>();
    for (const file of files) {
      const absolute = this.paths.resolveStored(path.resolve(this.agents.get(file.agentId)?.workspace ?? this.paths.project, file.path));
      const preview = this.artifact(absolute, file.agentId, sessionId);
      if (preview) items.set(absolute, preview);
    }
    for (const { agentId, href } of workflowFileLinks(this.workflows.get(sessionId))) {
      try {
        const file = this.resolveArtifactLink(href, agentId, { localOnly: true });
        if (items.has(file)) continue;
        // A delivery alone must not let an embedded HTML document read a file by guessing its path.
        const known = this.artifacts.get(file);
        const preview = this.artifact(file, agentId, sessionId, known ? known.linkKey : randomUUID());
        if (preview) items.set(file, preview);
      } catch { /* A remote, invalid or unreadable link contributes no local file. */ }
    }
    return [...items.values()];
  }

  private artifact(file: string, agentId: string, owner = this.sessionOwner(agentId), linkKey?: string): Artifact | undefined {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile()) return undefined;
    const updatedAt = stat.mtime.toISOString();
    const known = this.artifacts.get(file);
    const sessionIds = new Set(known?.sessionIds);
    if (owner) sessionIds.add(owner);
    const url = `${ARTIFACT_SCHEME}://file/${encodeURIComponent(file)}?v=${stat.mtimeMs}-${stat.ctimeMs}-${stat.size}${linkKey ? "&key=" + linkKey : ""}`;
    if (known?.url === url && !known.missing && sessionIds.size === known.sessionIds?.length && known.agentId === agentId) return known;
    const artifact = {
      id: file, name: path.basename(file), sessionIds: [...sessionIds], fileUri: pathToFileURL(file).href,
      kind: artifactKind(file), agentId, path: path.relative(this.paths.project, file),
      url, updatedAt, ...(linkKey && { linkKey }),
    };
    this.artifacts.set(file, artifact);
    this.emit({ artifact });
    return artifact;
  }
}
