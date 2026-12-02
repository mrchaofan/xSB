/**
 * The hub, the one long-running process of a project, and its composition root:
 *
 *   outside (editor, CLI) --ACP--> Client (acp-server.ts) --> Delivery --> Kernel, LiveSession --ACP--> Backend
 *
 * It owns the registries (agents, sessions, clients) and the two sockets. `kernel` keeps tasks, inboxes and the
 * ledger without knowing ACP; `delivery` carries what the user does; `hooks` is where extensions decide, before a
 * change is appended, and `on` where they and the clients' feed observe the streams; `requests` finds a human for what
 * a backend asks. All durable state is in `state`.
 *
 * A project whose manifest requires what this build does not know is opened read-only (`readOnly`): what it holds
 * can be read, and every command that would write is refused where it comes in (acp-server.ts).
 */
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { Agents, Connection, Ledger, PluginPublication, RpcError, Tasks, failure, errorMessage } from "@xsb/protocol";
import type { AgentInfo, AgentSpec, Boundary, Language, McpServer } from "@xsb/protocol";
import { Client } from "./acp-server.ts";
import { BackendPool } from "./backends.ts";
import { adoptProjectLanguage, backendLimits, backendSpec, consultationSettings, DEFAULT_BACKEND, projectLanguage } from "./config.ts";
import type { BackendLimits } from "./config.ts";
import { Delivery } from "./delivery.ts";
import { Extension } from "./extensions.ts";
import type { ExtensionSetup } from "./extensions.ts";
import { Archive } from "./archive.ts";
import { Hooks } from "./hooks.ts";
import { Kernel } from "./kernel.ts";
import type { KernelDecide } from "./kernel.ts";
import { activePlugins, toolsKey } from "./plugins.ts";
import { contextServer, serveToolContext } from "./tool-context.ts";
import type { ContextOwner } from "./tool-context.ts";
import { servePublications } from "./publications.ts";
import type { Publisher } from "./publications.ts";
import { Paths } from "./paths.ts";
import { Requests } from "./requests.ts";
import { conversationPrompt, conversationRecord, migrationHandoff } from "./prompts.ts";
import type { ToolOrigin } from "./prompts.ts";
import { contextRef } from "./context.ts";
import { historyFiles } from "./history.ts";
import { TRANSCRIPT, turnsSinceCleared } from "./transcript.ts";
import { LiveSession } from "./session.ts";
import type { SessionDecide } from "./session.ts";
import type { Observer, SessionRec } from "./state.ts";
import { PROJECT, State, sessionOf, sessionStream } from "./state.ts";
import { newId, now } from "./util.ts";

/** How long deleting a conversation waits for its stopped turns to end: past a session's own 10 s stop timeout. */
const DELETE_STOP_WAIT_MS = 15_000;

export type HubHooks = Hooks<KernelDecide & SessionDecide>;

/** A plugin's publication credential: valid while its backend binding is (`bound`) and the plugin is as it was. */
type PublicationGrant = Publisher & { toolKey: string; bound: () => boolean };

export class Hub {
  readonly paths: Paths;
  readonly state: State;
  readonly live = new Map<string, LiveSession>();
  readonly clients = new Set<Client>();
  readonly backends: BackendPool;
  readonly hooks: HubHooks;
  readonly kernel: Kernel;
  readonly delivery: Delivery;
  readonly archive: Archive;
  readonly requests: Requests;
  readonly readOnly: boolean;
  /** Nothing starts; turns cut short stay unacknowledged and the next start settles them without replaying (Kernel.restart). */
  stopping = false;

  private servers: net.Server[] = [];
  private contextTokens = new Map<string, ContextOwner>();
  private publicationTokens = new Map<string, PublicationGrant>();
  private mcpClients = new Set<Connection>();
  private failedStorage?: Promise<void>;

  /** `extensions` are set up before any stream is read; one whose setup throws is logged, and the hub goes on. */
  constructor(project: string, options: { siblingRoots?: string[]; extensions?: ExtensionSetup[] } = {}) {
    this.paths = new Paths(project);
    this.paths.prepare(options.siblingRoots ?? []);
    this.readOnly = this.paths.readOnly;
    this.state = new State(this.paths, (line) => this.log(line));
    this.state.onFailure = error => { void this.storageFailed(error); };
    const named = new Set<string>();
    for (const { name, setup } of options.extensions ?? []) {
      try {
        if (named.has(name)) throw new Error("another extension has this name");
        named.add(name);
        setup(new Extension(this, name));
      } catch (error) { this.log(`extension ${name} left out: ${errorMessage(error)}`); }
    }
    if (!this.readOnly) {
      this.state.prune();
      // A binding made where the project was before cannot be resumed here: the next turn hands over instead.
      for (const rec of this.state.sessions.values()) {
        if (rec.backendSessionId && rec.backendWorkspace !== this.state.agent(rec.agentId)?.workspace)
          this.state.commit(sessionStream(rec.id), [{ type: "xsb.backend.released", data: { reason: "project_moved", renew: "project_moved" } }]);
      }
    }
    this.backends = new BackendPool((line) => this.log(line), {
      url: (backend, request, signal) => this.requests.url(backend, request, signal),
      urlComplete: (backend, id) => this.requests.complete(backend, id),
      requestSent: (conn, id) => this.requests.sent(conn, id),
    });
    // Vetoes go to the audit, a record for people, never read back: what happened is in the streams.
    this.hooks = new Hooks({ vetoed: (point, payload, veto) => fs.appendFileSync(this.paths.audit, JSON.stringify({ ts: now(), point, veto: veto.veto, payload }) + "\n") });
    this.kernel = new Kernel(this.state, this.hooks);
    this.requests = new Requests(this);
    this.delivery = new Delivery(this);
    this.archive = new Archive(this);
    this.on("xsb.task.", ({ event }) => {
      const data = event.data as { taskId?: string; task?: { id: string } };
      const task = this.state.tasks.get(data.taskId ?? data.task?.id ?? "");
      if (task) this.broadcast(Tasks.update, { task });
      this.archive.refreshSoon();
    });
    this.on("xsb.ledger.marked", ({ event }) => this.broadcast(Ledger.update, { entry: (event.data as { entry: unknown }).entry }));
    // A conversation that was working when its tool servers changed takes them when that work is over.
    this.on("xsb.turn.ended", ({ stream }) => {
      const agentId = this.state.session(sessionOf(stream)!)?.agentId;
      if (agentId && this.toolsPending.has(agentId)) setImmediate(() => this.retool(agentId));
    });
    this.on("live.turn.changed", () => this.archive.refreshSoon());
    // One conversation per agent (docs/DESIGN.md): sessions a client once opened besides it are history, not live.
    for (const rec of this.state.sessions.values()) if (rec.main) this.track(new LiveSession(this, rec));
  }

  log(line: string): void {
    process.stderr.write(`${now()} ${line}\n`);
  }

  /** Observe the streams: the events whose type starts with `prefix`, as they are appended (State.on). */
  on(prefix: string, observer: Observer): () => void {
    return this.state.on(prefix, observer);
  }


  async start(): Promise<void> {
    fs.mkdirSync(this.paths.run, { recursive: true });
    if (!this.readOnly) fs.mkdirSync(this.paths.shared, { recursive: true });
    if (!this.readOnly) this.requests.restart();
    await this.listen(this.paths.socket("acp"), (socket) => {
      const client = new Client(this, new Connection(socket, socket, "client"));
      this.clients.add(client);
      void client.conn.closed.then(() => this.clients.delete(client));
    });
    await this.listen(this.paths.socket("mcp"), (socket) => {
      const conn = new Connection(socket, socket, "mcp");
      this.mcpClients.add(conn);
      void conn.closed.then(() => this.mcpClients.delete(conn));
      serveToolContext(this, conn, (token) => this.contextTokens.get(token));
      servePublications(this, conn, (token) => this.publisher(token));
    });
    // What the last hub left unfinished is settled, not given again; its stopper may have abandoned it outright.
    const pending = this.state.mail.size;
    const abandoned = fs.existsSync(this.paths.abandonMark);
    if (!this.readOnly) {
      this.delivery.restart(abandoned);
      if (abandoned) fs.rmSync(this.paths.abandonMark);
      this.archive.start();
    }
    this.log(`hub up: ${this.state.agents.size} agents, ${pending} mail items settled${abandoned ? " (given up, as asked)" : ""}` +
      (this.readOnly ? `; read-only, as the project requires ${this.paths.missing.join(", ")}` : ""));
  }

  private listen(path: string, onSocket: (socket: net.Socket) => void): Promise<void> {
    fs.rmSync(path, { force: true });
    const server = net.createServer((socket) => {
      socket.on("error", () => {});
      onSocket(socket);
    });
    this.servers.push(server);
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, resolve);
    });
  }

  /** From here no turn and no backend starts (LiveSession.pump, BackendPool.for): what waits, waits for the next start. */
  private fence(): void {
    this.stopping = true;
    this.contextTokens.clear();
    this.publicationTokens.clear();
    for (const conn of this.mcpClients) conn.close();
    for (const server of this.servers) server.close();
    for (const client of this.clients) client.conn.close();
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    this.archive.close();
    this.requests.close();
    this.fence();
    await this.backends.close();
    if (!this.failedStorage) this.state.close();
    fs.rmSync(this.paths.socket("acp"), { force: true });
    fs.rmSync(this.paths.socket("mcp"), { force: true });
  }

  /** Storage failure fences every execution without making further persistence calls. */
  storageFailed(error: unknown): Promise<void> {
    if (this.failedStorage) return this.failedStorage;
    this.fence();
    this.log(`storage failed; restart required: ${errorMessage(error)}`);
    return this.failedStorage = this.backends.close();
  }


  /** The error for a command that would write to a read-only project. */
  writable(): void {
    if (this.readOnly) throw failure("read_only", { missing: this.paths.missing });
  }

  agent(id: string): AgentSpec {
    const agent = this.state.agent(id);
    if (!agent) throw failure("agent_unknown", { agent: id, known: [...this.state.agents.keys()] });
    return agent;
  }

  agentInfo(agent: AgentSpec, blocked?: Set<string>): AgentInfo {
    const rec = this.state.mainSession(agent.id);
    const session = rec && this.live.get(rec.id);
    const background = session?.background.list.length, turn = session?.current;
    // A request of background work waits on no turn: it is shown on its own and leaves the state to the turn's work.
    return {
      ...agent,
      ...(!agent.archivedAt && (blocked?.has(agent.id) ?? this.archive.blockedHint(agent.id)) && { archiveBlocked: true }),
      ...(rec?.title && { name: rec.title }),
      state: this.requests.waitingOn(agent.id, "turn") ? "requires_action" : session?.busy ? "running" : "idle",
      mainSessionId: rec?.id,
      ...(rec?.conversed && { conversed: true }),
      ...(rec?.promptedAt && { promptedAt: rec.promptedAt }),
      ...(this.requests.waitingOn(agent.id, "question") && { asking: true }),
      ...(background && { background }),
      ...(this.requests.waitingOn(agent.id, "background") && { backgroundAsking: true }),
      ...(turn && { currentTurnId: turn.id }),
    };
  }

  /** The plugins' tool servers (read from their folders on every use), then the client's; a name taken earlier is not repeated. */
  toolServers(clientMcp: McpServer[] = []): { server: McpServer; from: ToolOrigin; pluginId?: string; revision?: string }[] {
    const all = [
      ...activePlugins(this.paths).map((t) => ({ ...t, from: "plugin" as const })),
      ...clientMcp.map((server) => ({ server, from: "client" as const })),
    ];
    const seen = new Set<string>();
    return all.filter((t) => !seen.has(t.server.name) && seen.add(t.server.name));
  }

  limits(agentId: string): BackendLimits {
    return backendLimits(this.agent(agentId).backend);
  }

  get language(): Language {
    return projectLanguage(this.paths) ?? "en";
  }

  /** A config file that cannot be written leaves the client's handshake be. */
  adoptLanguage(language: unknown): void {
    if (this.readOnly) return;
    try { adoptProjectLanguage(this.paths, language); } catch (error) { this.log(`project language not saved: ${errorMessage(error)}`); }
  }

  /** What a conversation's backend session is started with that a plugin change can alter: its tools and prompt. */
  toolsKeyFor(session: LiveSession): string {
    return toolsKey(this.toolServers(session.clientMcp)) + this.systemPromptFor(this.agent(session.agentId), session.clientMcp);
  }

  /** Agents whose conversation was working when the tool servers changed (`applyTools`). */
  private toolsPending = new Set<string>();

  /** Conversations whose tools or prompt changed resume in a new process, idle ones now; returns how many wait for their work. */
  applyTools(): number {
    if (this.publicationTokens.size) {
      const active = new Set(activePlugins(this.paths).map(t => toolsKey([t])));
      for (const [token, grant] of this.publicationTokens)
        if (!active.has(grant.toolKey)) this.publicationTokens.delete(token);
    }
    for (const session of this.live.values()) {
      if (!session.rec.main || !this.state.agent(session.agentId) || !session.binding.toolsKey) continue;
      if (session.binding.toolsKey === this.toolsKeyFor(session)) continue;
      this.toolsPending.add(session.agentId);
      this.retool(session.agentId);
    }
    return this.toolsPending.size;
  }

  private retool(agentId: string): void {
    const rec = this.state.mainSession(agentId);
    const session = rec && this.live.get(rec.id);
    if (!session) return void this.toolsPending.delete(agentId);
    if (session.busy) return;
    this.toolsPending.delete(agentId);
    this.revokePublications(session.id);
    this.requests.cancel(session, "binding");
    this.backends.stop(agentId);
  }

  systemPromptFor(agent: AgentSpec, clientMcp: McpServer[] = []): string {
    const file = this.paths.instructions(agent.id);
    const tools = this.toolServers(clientMcp).map((t) => t.server.name).join("\n");
    const instructions = [`Working directory: ${agent.workspace}.`, fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "", tools].filter(Boolean).join("\n\n");
    return conversationPrompt(agent.name, this.language, instructions, consultationSettings(this.paths).effective);
  }

  /**
   * The hub is a conversation's only registry: it is made here, once, never by a delivery or a backend. Its session's
   * stream is written before the project lists it (state.ts).
   */
  createConversation(
    backend = DEFAULT_BACKEND,
    title?: string,
    clientMcp?: McpServer[],
    initial?: { agentId: string; migratedFrom: SessionRec["migratedFrom"]; boundary: Boundary; handoff: string },
  ): LiveSession {
    const id = initial?.agentId ?? newId("chat"), sessionId = newId("ses"), named = title?.trim();
    backendSpec(backend, id);
    const agent: AgentSpec = { id, conversation: true, name: named || (this.language === "zh-CN" ? "新会话" : "New session"),
      description: "", backend, workspace: this.paths.project, createdAt: now() };
    this.state.atomic(() => {
      this.state.commit(sessionStream(sessionId), [
        { type: "xsb.session.started", data: { agentId: id, main: true, ...(clientMcp?.length && { clientMcp }), ...(initial && { migratedFrom: initial.migratedFrom }) } },
        ...(initial ? [{ type: "xsb.context.boundary", data: { boundary: initial.boundary } }, { type: "xsb.context.handoff", data: { ref: initial.handoff } }] : []),
      ]);
      this.state.commit(PROJECT, [
        { type: "xsb.agent.created", data: { agent: { ...agent, workspace: this.paths.reference(agent.workspace) } } },
        { type: "xsb.session.created", data: { sessionId, agentId: id, main: true, ...(named && { title: named }) } },
      ]);
    });
    const session = this.track(new LiveSession(this, this.state.session(sessionId)!));
    this.agentChanged(id);
    return session;
  }

  agentChanged(agentId: string, blocked?: Set<string>): void {
    const agent = this.state.agent(agentId);
    if (agent) this.broadcast(Agents.update, { agent: this.agentInfo(agent, blocked) });
    if (!blocked) this.archive.refreshSoon();
  }

  broadcast(method: string, params: unknown): void {
    for (const client of this.clients) if (client.observer) client.conn.notify(method, params);
  }


  session(id: string): LiveSession {
    const session = this.live.get(id);
    if (!session) throw RpcError.notFound(`session ${id}`);
    return session;
  }

  /** `Agents.set`. The backend changes in place only while there are no records; then it moves (`migrate`). */
  setAgent(agentId: string, change: { title?: string; avatar?: string; backend?: string }): void {
    const agent = this.state.agent(agentId);
    if (!agent || agent.deleted) throw RpcError.notFound(`agent ${agentId}`);
    const changed: { agentId: string; avatar?: string | null; backend?: string } = { agentId };
    if (change.avatar !== undefined) changed.avatar = change.avatar || null;
    if (change.backend !== undefined && change.backend !== agent.backend) {
      backendSpec(change.backend, agentId);
      const session = this.mainSession(agentId);
      if (session.busy) throw turnRunning();
      if (session.rec.conversed)
        throw new RpcError(-32602, "This conversation has records; switching backends moves it to a new conversation.", { errorKind: "backend_started" });
      changed.backend = change.backend;
      if (session.rec.backendSessionId) this.state.atomic(() => {
        session.note("xsb.backend.released", { reason: "backend_changed" });
        session.note("xsb.config.selected", { selected: {} });
      });
      this.backends.stop(agentId);
    }
    const events = [
      ...(Object.keys(changed).length > 1 ? [{ type: "xsb.agent.changed", data: changed }] : []),
      ...(change.title !== undefined ? [{ type: "xsb.session.renamed", data: { sessionId: this.mainSession(agentId).id, title: change.title } }] : []),
    ];
    if (events.length) this.state.commit(PROJECT, events);
    this.agentChanged(agentId);
  }

  /**
   * `Agents.migrate`: a new conversation on `backend`, which the old one, staying as it was, hands over with the first
   * prompt, once: its latest turns, its whole record (after the record of the one it continued), and the files it changed.
   */
  migrate(agentId: string, backend: string): LiveSession {
    const agent = this.agent(agentId);
    const old = this.mainSession(agentId);
    if (old.busy) throw turnRunning();
    backendSpec(backend, agentId);
    const title = old.rec.title ?? agent.name;
    const prior = old.rec.migratedFrom;
    const earlier = prior ? this.state.blobs.get(prior.ref)?.toString("utf8") : undefined;
    const turns = turnsSinceCleared(this.state.view(old.stream, TRANSCRIPT).records);
    const record = contextRef(this.state.blobs, conversationRecord(title, agent.backend, turns, earlier));
    // Paths as the new conversation's model, working in the project, names them.
    const files = historyFiles(this, old).files.map(({ path: file }) => {
      const relative = path.relative(this.paths.project, file);
      return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative : file;
    });
    const handoff = migrationHandoff({ why: "migrated", title, from: agent.backend, to: backend }, turns, record.relativeFile, files);
    const created = this.createConversation(backend, title, undefined, {
      agentId: newId("chat"), migratedFrom: { title, backend: agent.backend, ref: record.ref },
      boundary: { kind: "migrated", backend, from: title, handoff: true }, handoff: contextRef(this.state.blobs, handoff).ref,
    });
    this.agentChanged(created.agentId);
    return created;
  }

  /** `Agents.delete`: a user stop first, then its turn's end; work that will not end in time refuses it. Records stay until `purgeDeleted`. */
  async deleteConversation(agentId: string): Promise<void> {
    const agent = this.agent(agentId);
    if (agent.deleted) throw RpcError.notFound(`agent ${agentId}`);
    const deadline = Date.now() + DELETE_STOP_WAIT_MS;
    const busy = () => [...this.live.values()].filter((s) => s.agentId === agentId && s.busy);
    for (let working = busy(); working.length; working = busy()) {
      if (Date.now() > deadline) throw failure("conversation_busy", { agent: agent.name });
      // A session that took new work since the last stop is stopped too.
      for (const s of working) this.delivery.userStop(s);
      await Promise.race([...working.flatMap((s) => s.current ? [s.current.done.promise] : []), new Promise((r) => setTimeout(r, 100))]);
      if (this.agent(agentId).deleted) return;
    }
    const sessions = [...this.state.sessions.values()].filter((s) => s.agentId === agentId).map((s) => s.id);
    // Its inboxes empty before the project marks it deleted: a crash between leaves a conversation with nothing waiting.
    this.state.atomic(() => {
      for (const id of sessions) {
        const queued = [...this.state.mail.values()].filter((m) => m.to.sessionId === id).map((m) => m.id);
        if (queued.length) this.state.commit(sessionStream(id), [{ type: "xsb.inbox.removed", data: { messageIds: queued } }]);
      }
      this.state.commit(PROJECT, [{ type: "xsb.agent.deleted", data: { agentId, at: now() } }]);
    });
    for (const id of sessions) {
      const session = this.live.get(id);
      if (session) this.requests.cancel(session, "binding");
      this.revokePublications(id);
    }
    this.backends.stop(agentId);
    this.broadcast(Agents.removed, { id: agentId });
  }

  /**
   * `Agents.purge`: deleted conversations go for good. The project forgets them first; their streams, views and
   * folders go after, and what a crash leaves of those the next start removes (`State.prune`).
   */
  purgeDeleted(): { conversations: number; bytes: number } {
    const deleted = [...this.state.agents.values()].filter((a) => a.deleted).map((a) => a.id);
    if (!deleted.length) return { conversations: 0, bytes: 0 };
    const gone = new Set(deleted);
    const sessions = [...this.state.sessions.values()].filter((s) => gone.has(s.agentId)).map((s) => s.id);
    for (const id of sessions) {
      const session = this.live.get(id);
      if (!session) continue;
      this.live.delete(id);
      this.revokePublications(id);
    }
    const bytes = [...deleted.map((id) => this.paths.agentDir(id)), ...sessions.map((id) => path.join(this.paths.streams, `${sessionStream(id)}.jsonl`))]
      .reduce((sum, file) => sum + sizeOf(file), 0);
    this.state.commit(PROJECT, [...sessions.map((sessionId) => ({ type: "xsb.session.deleted", data: { sessionId } })),
      ...deleted.map((agentId) => ({ type: "xsb.agent.purged", data: { agentId } }))]);
    for (const id of sessions) this.state.remove(id);
    for (const id of deleted) fs.rmSync(this.paths.agentDir(id), { recursive: true, force: true });
    return { conversations: deleted.length, bytes };
  }

  mainSession(agentId: string): LiveSession {
    const rec = this.state.mainSession(agentId);
    if (rec) return this.live.get(rec.id)!;
    this.agent(agentId);
    const sessionId = newId("ses");
    this.state.atomic(() => {
      this.state.commit(sessionStream(sessionId), [{ type: "xsb.session.started", data: { agentId, main: true } }]);
      this.state.commit(PROJECT, [{ type: "xsb.session.created", data: { sessionId, agentId, main: true } }]);
    });
    const session = this.track(new LiveSession(this, this.state.session(sessionId)!));
    this.agentChanged(agentId);
    return session;
  }

  private track(session: LiveSession): LiveSession {
    this.live.set(session.id, session);
    return session;
  }

  /** Revoke an unresponsive backend's tool bridges before accepting a new run. */
  rotateBridge(session: LiveSession): void {
    this.requests.cancel(session, "binding");
    this.revokePublications(session.id);
    for (const [token, owner] of this.contextTokens)
      if (owner.session === session) this.contextTokens.delete(token);
    session.bridgeToken = newId("tok");
  }

  /** Every stdio tool receives read-only runtime identity, never messaging rights. */
  withToolContext(server: McpServer, session: LiveSession): McpServer {
    if (server.type !== "stdio") return server;
    for (const [token, owner] of this.contextTokens)
      if (owner.session === session && owner.server === server.name)
        return contextServer(server, this.paths.socket("mcp"), token);
    const token = randomBytes(32).toString("hex");
    this.contextTokens.set(token, { session, server: server.name });
    return contextServer(server, this.paths.socket("mcp"), token);
  }

  /** Each ACP new/resume attempt gets fresh plugin credentials, valid only on that binding. */
  backendToolServers(session: LiveSession, bound: () => boolean): McpServer[] {
    this.revokePublications(session.id);
    const publishes = this.publishable(session);
    return this.toolServers(session.clientMcp).map(tool => {
      const server = this.withToolContext(tool.server, session);
      if (server.type !== "stdio" || !tool.pluginId || !publishes) return server;
      const token = randomBytes(32).toString("hex");
      this.publicationTokens.set(token, { session, pluginId: tool.pluginId, bound, toolKey: toolsKey([tool]) });
      return { ...server, env: [...(server.env ?? []), { name: PluginPublication.tokenEnv, value: token }] };
    });
  }

  revokePublications(sessionId: string): void {
    for (const [token, grant] of this.publicationTokens)
      if (grant.session.id === sessionId) this.publicationTokens.delete(token);
  }

  /** Publications go only to a current, live, undeleted main conversation. */
  private publishable(session: LiveSession): boolean {
    const agent = this.state.agent(session.agentId);
    return !!agent && !agent.deleted && session.rec.main && this.live.get(session.id) === session;
  }

  private publisher(token: string): Publisher | undefined {
    const grant = this.publicationTokens.get(token);
    if (this.stopping || !grant || !grant.bound()) return;
    if (this.publishable(grant.session) && activePlugins(this.paths).some(t => toolsKey([t]) === grant.toolKey)) return { session: grant.session, pluginId: grant.pluginId };
    this.publicationTokens.delete(token);
  }
}

const turnRunning = () => new RpcError(-32602, "The conversation's current turn has not ended; switch its backend once it has.", { errorKind: "turn_running" });

function sizeOf(file: string): number {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return 0;
  if (!stat.isDirectory()) return stat.size;
  return fs.readdirSync(file).reduce((sum, name) => sum + sizeOf(path.join(file, name)), 0);
}
