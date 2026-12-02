import { Lifecycle } from "./lifecycle.ts";
import type { HubHooks } from "./lifecycle.ts";
/**
 * The hub: the one long-running process of a project.
 *
 *   outside (editor, CLI) --ACP--> Client (acp-server.ts) --> Delivery --> Kernel, LiveSession --ACP--> Backend
 *                                                                       LiveSession --> Kernel (SessionLedger)
 *
 * This class is the composition root. It owns the registries (agents,
 * sessions, connected clients) and the two sockets, and wires the rest:
 * `kernel` keeps the user's tasks, the inboxes and the ledger without knowing ACP; `delivery` carries what the user
 * does to it and to the sessions; `hooks` is where extensions, the audit and the clients' feed observe and decide.
 * `backends` runs the agent processes, `requests` finds a human for what a backend asks.
 * All durable state is in `state`.
 */
import fs from "node:fs";
import net from "node:net";
import { Agents, Connection, Ledger, PluginPublication, RpcError, Tasks, failure, errorMessage } from "@xsb/protocol";
import type { AgentInfo, AgentSpec, Language, McpServer } from "@xsb/protocol";
import { Store, atomicWrite, syncDirectory } from "@xsb/store";
import { Client } from "./acp-server.ts";
import { auditHook, auditReports } from "./audit.ts";
import { BackendPool } from "./backends.ts";
import { adoptProjectLanguage, backendLimits, backendSpec, consultationSettings, DEFAULT_BACKEND, projectLanguage } from "./config.ts";
import type { BackendLimits } from "./config.ts";
import { Delivery } from "./delivery.ts";
import { Archive } from "./archive.ts";
import { Hooks } from "./hooks.ts";
import { Kernel } from "./kernel.ts";
import { activePlugins, toolsKey } from "./plugins.ts";
import { contextServer, serveToolContext } from "./tool-context.ts";
import type { ContextOwner } from "./tool-context.ts";
import { servePublications } from "./publications.ts";
import type { Publisher } from "./publications.ts";
import { randomBytes } from "node:crypto";
import { Paths } from "./paths.ts";
import { Requests } from "./requests.ts";
import { conversationPrompt, conversationRecord, isXsbText } from "./prompts.ts";
import { contextRef } from "./context.ts";
import { Transcript, turnsSinceCleared } from "./transcript.ts";
import { Boundaries, Question } from "@xsb/protocol";
import type { SessionUpdate } from "@xsb/protocol";
import path from "node:path";
import type { ToolOrigin } from "./prompts.ts";
import { LiveSession } from "./session.ts";
import type { MailItem, SessionRec } from "./state.ts";
import { State, conversed, ops } from "./state.ts";
import { newId, now } from "./util.ts";

/** How long deleting a conversation waits for its stopped turns to end: past a session's own 10 s stop timeout. */
const DELETE_STOP_WAIT_MS = 15_000;

type PublicationGrant = { publisher: Publisher; origin: LiveSession; toolKey: string; bound: () => boolean };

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
  readonly lifecycle: Lifecycle;
  /** Set by `shutdown`: nothing starts, and turns cut short by it stay unacknowledged; the next start settles them without replaying them (Kernel.restart). */
  stopping = false;

  private servers: net.Server[] = [];
  private contextTokens = new Map<string, ContextOwner>();
  private publicationTokens = new Map<string, PublicationGrant>();
  private mcpClients = new Set<Connection>();
  private failedStorage?: Promise<void>;
  private maintenanceScheduled = false;

  constructor(project: string, siblingRoots: string[] = []) {
    this.paths = new Paths(project);
    const store = new Store(this.paths.dir);
    const legacy = fs.existsSync(path.join(this.paths.dir, "project.json")) ? undefined : store.read("conversations/agents.jsonl").map(r => r.agent).find(a => a?.conversation && typeof a.workspace === "string")?.workspace;
    this.paths.prepare(legacy, siblingRoots);
    this.state = new State(store, this.paths);
    this.state.load();
    this.resumeCleanup();
    const movedBindings = [...this.state.sessions.values()].filter(rec => rec.backendSessionId &&
      (rec.backendWorkspace ? rec.backendWorkspace !== this.state.agents.get(rec.agentId)?.workspace : this.paths.moved || this.paths.previousRoots.length > 0));
    if (movedBindings.length) this.state.commit(movedBindings.map(rec => ops.putSession({ ...rec, backendSessionId: undefined, backendFresh: undefined, renew: "project_moved", used: undefined })));
    this.backends = new BackendPool((line) => this.log(line), {
      url: (backend, request, signal) => this.requests.url(backend, request, signal),
      urlComplete: (backend, id) => this.requests.complete(backend, id),
      requestSent: (conn, id) => this.requests.sent(conn, id),
    });
    const hooks: HubHooks = this.hooks = new Hooks(auditReports(this.state.store, (line) => this.log(line)));
    this.kernel = new Kernel(this.state, hooks);
    this.lifecycle = new Lifecycle(hooks);
    this.requests = new Requests(this);
    this.delivery = new Delivery(this);
    this.archive = new Archive(this);
    auditHook(hooks, this.state.store);
    // UserFeedHook: what the clients are shown of tasks and of the ledger.
    hooks.on("task.changed", (task) => { this.broadcast(Tasks.update, { task }); this.archive.refreshSoon(); });
    hooks.on("message.ledger", (entry) => this.broadcast(Ledger.update, { entry }));
    // A conversation that was working when its tool servers changed takes them when that work is over.
    hooks.on("turn.ended", ({ source }) => {
      if (this.toolsPending.has(source.agentId)) setImmediate(() => this.retool(source.agentId));
    });
    hooks.on("acp.turn_changed", () => this.archive.refreshSoon());
    hooks.on("session.background_changed", () => this.archive.refreshSoon());
    // One conversation per agent (docs/DESIGN.md): sessions a client once opened besides it are history, not live.
    for (const rec of this.state.sessions.values()) if (rec.main) this.track(new LiveSession(this, this.titled(rec)));
    this.state.store.onFailure = error => { void this.storageFailed(error); };
    this.state.onMaintenanceNeeded = () => {
      if (this.maintenanceScheduled || this.stopping) return;
      this.maintenanceScheduled = true;
      setImmediate(() => {
        this.maintenanceScheduled = false;
        if (!this.stopping) {
          try { this.state.compact(); } catch (error) { this.log(`storage maintenance failed: ${errorMessage(error)}`); }
        }
      });
    };
  }

  log(line: string): void {
    process.stderr.write(`${now()} ${line}\n`);
  }

  // ---- lifecycle ----------------------------------------------------------

  async start(): Promise<void> {
    fs.mkdirSync(this.paths.run, { recursive: true });
    fs.mkdirSync(this.paths.shared, { recursive: true });
    // A saved question ID belongs to the retired MCP call. Close its historical card once.
    for (const session of this.live.values()) {
      const id = session.rec.question;
      if (id) this.state.atomic(() => {
        session.save({ question: undefined });
        session.feed.emit({ sessionUpdate: "session_info_update", _meta: { [Question.key]: { id, state: "cancelled" } } });
      });
    }
    this.requests.restart();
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
    // What the last hub left unfinished is settled, not given again; whoever stopped it may have said that it is not
    // to be taken up again at all.
    const pending = this.state.mail.size;
    const abandoned = fs.existsSync(this.paths.abandonMark);
    this.delivery.restart(abandoned);
    if (abandoned) fs.rmSync(this.paths.abandonMark);
    this.archive.start();
    this.log(`hub up: ${this.state.agents.size} agents, ${pending} mail items settled${abandoned ? " (given up, as asked)" : ""}`);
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

  async shutdown(): Promise<void> {
    // From here no turn starts and no backend is started (LiveSession.pump, BackendPool.for): what waits, waits for
    // the next start.
    this.stopping = true;
    this.archive.close();
    this.requests.close();
    this.contextTokens.clear();
    this.publicationTokens.clear();
    for (const conn of this.mcpClients) conn.close();
    for (const server of this.servers) server.close();
    for (const client of this.clients) client.conn.close();
    await this.backends.close();
    for (const session of this.live.values()) this.lifecycle.emit("session.closed", session.source(), { reason: "shutdown" });
    fs.rmSync(this.paths.socket("acp"), { force: true });
    fs.rmSync(this.paths.socket("mcp"), { force: true });
  }

  /** Storage failure fences every execution without making further persistence calls. */
  storageFailed(error: unknown): Promise<void> {
    if (this.failedStorage) return this.failedStorage;
    this.stopping = true;
    this.contextTokens.clear();
    this.publicationTokens.clear();
    for (const conn of this.mcpClients) conn.close();
    for (const server of this.servers) server.close();
    for (const client of this.clients) client.conn.close();
    this.log(`storage failed; restart required: ${errorMessage(error)}`);
    return this.failedStorage = this.backends.close();
  }

  // ---- agents -------------------------------------------------------------

  agent(id: string): AgentSpec {
    const agent = this.state.agents.get(id);
    if (!agent) throw failure("agent_unknown", { agent: id, known: [...this.state.agents.keys()] });
    return agent;
  }

  agentInfo(agent: AgentSpec, blocked?: Set<string>): AgentInfo {
    const rec = this.state.mainSession(agent.id);
    const session = rec && this.live.get(rec.id);
    // A request of background work waits on no turn: it is shown on its own and leaves the state to the turn's work.
    const asking = this.requests.waitingOn(agent.id, "question");
    const state = this.requests.waitingOn(agent.id, "turn") ? "requires_action" : session?.busy ? "running" : "idle";
    const background = session?.background.list.length ?? 0;
    const backgroundAsking = this.requests.waitingOn(agent.id, "background");
    const turn = session?.current;
    return {
      ...agent,
      ...(!agent.archivedAt && (blocked?.has(agent.id) ?? this.archive.blockedHint(agent.id)) && { archiveBlocked: true }),
      ...(rec?.title && { name: rec.title }),
      state,
      mainSessionId: rec?.id,
      ...(rec && conversed(rec) ? { conversed: true } : {}),
      ...(rec?.promptedAt ? { promptedAt: rec.promptedAt } : {}),
      ...(asking ? { asking: true } : {}),
      ...(background ? { background } : {}),
      ...(backgroundAsking ? { backgroundAsking: true } : {}),
      ...(turn ? { currentTurnId: turn.id } : {}),
    };
  }

  /** The agent's own instructions, as its file says right now. */
  instructions(agentId: string): string {
    const file = this.paths.instructions(agentId);
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  }

  /**
   * The tool servers a conversation gets besides the hub's own: the plugins (plugins.ts, read from their folders on
   * every use) and those of the client that made it. A name taken earlier is not repeated.
   */
  toolServers(
    clientMcp: McpServer[] = [],
  ): { server: McpServer; from: ToolOrigin; pluginId?: string; revision?: string }[] {
    const all = [
      ...activePlugins(this.paths).map((t) => ({ ...t, from: "plugin" as const })),
      ...clientMcp.map((server) => ({ server, from: "client" as const })),
    ];
    const seen = new Set<string>();
    return all.filter((t) => !seen.has(t.server.name) && seen.add(t.server.name));
  }

  /** The context limits of an agent's backend (config.ts, `BACKEND_LIMITS`): set per backend on this machine. */
  limits(agentId: string): BackendLimits {
    return backendLimits(this.agent(agentId).backend);
  }

  /** The project's working language: English until a client or the user has set one. */
  get language(): Language {
    return projectLanguage(this.paths) ?? "en";
  }

  /** A client says which language its user reads. A config file that cannot be written leaves the handshake be. */
  adoptLanguage(language: unknown): void {
    try { adoptProjectLanguage(this.paths, language); } catch (error) { this.log(`project language not saved: ${errorMessage(error)}`); }
  }

  /** What a conversation's backend session is started with that a plugin change can alter: its tools and prompt. */
  toolsKeyFor(session: LiveSession): string {
    const agent = this.agent(session.agentId);
    return toolsKey(this.toolServers(session.clientMcp)) + this.systemPromptFor(agent, session.clientMcp);
  }

  /** Agents whose conversation was working when the tool servers changed (`applyTools`). */
  private toolsPending = new Set<string>();

  /**
   * The plugins may have changed: a conversation whose backend runs with other tools or another prompt than it would
   * now takes them by resuming its backend session in a new process, which keeps what the model saw. An idle one
   * now, a working one once its work is over; one with nothing changed is left alone (its prompt cache with it).
   * Returns how many wait for their work to end.
   */
  applyTools(): number {
    if (this.publicationTokens.size) {
      const active = new Set(activePlugins(this.paths).map(t => toolsKey([t])));
      for (const [token, grant] of this.publicationTokens)
        if (!active.has(grant.toolKey)) this.publicationTokens.delete(token);
    }
    for (const session of this.live.values()) {
      if (!session.rec.main || !this.state.agents.has(session.agentId) || !session.binding.toolsKey) continue;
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
    const tools = this.toolServers(clientMcp).map((t) => t.server.name).join("\n");
    const instructions = [`Working directory: ${agent.workspace}.`, this.instructions(agent.id), tools].filter(Boolean).join("\n\n");
    return conversationPrompt(agent.name, this.language, instructions, consultationSettings(this.paths).effective);
  }

  /**
   * The agent's one conversation: where the user and xsb reach it, and where it does all its work, one
   * turn at a time. The hub is its only registry: it is made here, once, and never by a delivery or a backend.
   * `clientMcp`: the MCP servers of the client that made it, passed on next to the hub's own.
   */
  createConversation(
    backend = DEFAULT_BACKEND,
    title?: string,
    clientMcp?: McpServer[],
    initial?: { agentId: string; migratedFrom: SessionRec["migratedFrom"]; update: SessionUpdate },
  ): LiveSession {
    const id = initial?.agentId ?? newId("chat"),
      sessionId = newId("ses");
    const spec: AgentSpec = {
      id,
      conversation: true,
      name: title?.trim() || (this.language === "zh-CN" ? "新会话" : "New session"),
      description: "",
      backend,
      workspace: this.paths.project,
      createdAt: now(),
    };
    backendSpec(backend, id);
    const rec: SessionRec = {
      id: sessionId,
      agentId: id,
      main: true,
      openForms: [],
      clientMcp,
      title: title?.trim() || undefined,
      ...(initial && { migratedFrom: initial.migratedFrom }),
      ...(title?.trim() ? { titleEdited: true } : {}),
      conversed: false,
      createdAt: now(),
      updatedAt: now(),
    };
    this.state.commit([ops.putAgent(spec), ops.putSession(rec),
      ...(initial ? [{ file: Paths.transcript(id, sessionId), rec: { ts: now(), update: initial.update } }] : [])]);
    const session = this.track(new LiveSession(this, rec));
    this.agentChanged(id);
    return session;
  }

  agentChanged(agentId: string, blocked?: Set<string>): void {
    const agent = this.state.agents.get(agentId);
    if (agent) this.broadcast(Agents.update, { agent: this.agentInfo(agent, blocked) });
    if (!blocked) this.archive.refreshSoon();
  }

  /** Notify the clients that opted in to hub-wide events. */
  broadcast(method: string, params: unknown): void {
    for (const client of this.clients) if (client.observer) client.conn.notify(method, params);
  }

  // ---- sessions -----------------------------------------------------------

  session(id: string): LiveSession {
    const session = this.live.get(id);
    if (!session) throw RpcError.notFound(`session ${id}`);
    return session;
  }

  /**
   * The user's choices for a main conversation (`Agents.set`). Its backend changes in place only while it has no
   * records; one with records moves to a new conversation (`migrate`), whose model reads this one as history.
   */
  setAgent(agentId: string, change: { title?: string; avatar?: string; backend?: string }): void {
    const agent = this.state.agents.get(agentId);
    if (!agent || agent.deleted) throw RpcError.notFound(`agent ${agentId}`);
    let next = agent;
    if (change.avatar !== undefined) {
      const { avatar: _, ...rest } = next;
      next = change.avatar ? { ...rest, avatar: change.avatar } : rest;
    }
    if (change.backend !== undefined && change.backend !== agent.backend) {
      backendSpec(change.backend, agentId);
      const session = this.mainSession(agentId);
      if (session.busy) throw turnRunning();
      if (conversed(session.rec))
        throw new RpcError(-32602, "This conversation has records; switching backends moves it to a new conversation.", { errorKind: "backend_started" });
      next = { ...next, backend: change.backend };
      // Its backend session held nothing, and the new backend opens its own. Without `conversed: false` a cleared
      // `backendFresh` would read as records (`conversed`, for older records).
      session.save({ conversed: false, ...(session.rec.backendSessionId ? { backendSessionId: undefined, backendFresh: undefined, backend: undefined, selectedConfig: undefined } : {}) });
      this.backends.stop(agentId);
    }
    this.state.commit([ops.putAgent(next)]);
    if (change.title !== undefined) this.mainSession(agentId).save({ title: change.title, titleEdited: true });
    this.agentChanged(agentId);
  }

  /**
   * Move a main conversation onto another backend (`Agents.migrate`): a new conversation on it, whose model reads the
   * frozen workspace snapshot of the old one. Its first message names that file. Only the
   * main conversation moves. The old conversation stays, as it was.
   */
  migrate(agentId: string, backend: string): LiveSession {
    const agent = this.agent(agentId);
    const old = this.mainSession(agentId);
    if (old.busy) throw turnRunning();
    backendSpec(backend, agentId);
    const title = old.rec.title ?? agent.name;
    const prior = old.migrationSource();
    const earlier = prior ? fs.readFileSync(path.join(this.paths.project, Paths.contextFile(agentId, prior.ref)), "utf8") : undefined;
    const record = conversationRecord(title, agent.backend, turnsSinceCleared(old.transcript), earlier);
    const nextId = newId("chat");
    const { ref } = contextRef(this.paths, nextId, record);
    const created = this.createConversation(backend, title, undefined, {
      agentId: nextId, migratedFrom: { agentId, sessionId: old.id, title, backend: agent.backend, ref, pending: true },
      update: { sessionUpdate: "session_info_update", _meta: { [Boundaries.key]: { kind: "migrated", backend, from: title, handoff: false } } } as SessionUpdate,
    });
    this.agentChanged(created.agentId);
    return created;
  }

  /**
   * Delete a main conversation (`Agents.delete`). Its work is stopped first, by the user's stop, and the deletion waits
   * for its turn to end; work that will not end in time refuses the deletion. Input still queued for it goes with it.
   * Its files stay until `purgeDeleted`.
   */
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
    const sessions = new Set([...this.state.sessions.values()].filter((s) => s.agentId === agentId).map((s) => s.id));
    const queued = [...this.state.mail.values()].filter((m) => sessions.has(m.to.sessionId)).map((m) => ops.ack(m.id));
    this.state.commit([...queued, ops.putAgent({ ...this.agent(agentId), deleted: now() })]);
    for (const id of sessions) {
      const session = this.live.get(id);
      if (session) this.requests.cancel(session, "binding");
      this.revokePublications(id);
    }
    this.backends.stop(agentId);
    this.broadcast(Agents.removed, { id: agentId });
  }

  /**
   * Clean up the project (`Agents.purge`): what deleted conversations left goes for good — the agents' folders
   * (transcripts, drafts, notes) and their records. The remaining logs are compacted.
   */
  purgeDeleted(): { conversations: number; bytes: number } {
    const deleted = [...this.state.agents.values()].filter((a) => a.deleted);
    const gone = new Set(deleted.map((a) => a.id));
    if (!gone.size) return { conversations: 0, bytes: 0 };
    for (const session of [...this.live.values()]) {
      if (!gone.has(session.agentId)) continue;
      this.lifecycle.emit("session.closed", session.source(), { reason: "purged" });
      this.live.delete(session.id);
      this.revokePublications(session.id);
    }
    const bytes = [...gone].reduce((sum, id) => sum + sizeOf(this.paths.agentDir(id)), 0);
    atomicWrite(this.cleanupFile, JSON.stringify({ agents: [...gone] }) + "\n");
    this.resumeCleanup();
    return { conversations: deleted.length, bytes };
  }

  private get cleanupFile(): string { return path.join(this.paths.dir, "conversations", "cleanup.json"); }
  private resumeCleanup(): void {
    if (!fs.existsSync(this.cleanupFile)) return;
    const plan = JSON.parse(fs.readFileSync(this.cleanupFile, "utf8"));
    if (!Array.isArray(plan.agents) || plan.agents.some((id: unknown) =>
      typeof id !== "string" || !id || id === "." || id === ".." || /[\\/]/.test(id)
    )) throw new Error("Invalid cleanup plan");
    const agents = new Set<string>(plan.agents);
    this.state.forget(agents);
    // Older plans included registered workspace files. Only conversation directories belong to this cleanup.
    for (const id of agents) fs.rmSync(this.paths.agentDir(id), { recursive: true, force: true });
    fs.rmSync(this.cleanupFile);
    syncDirectory(path.dirname(this.cleanupFile));
  }

  mainSession(agentId: string, clientMcp: McpServer[] = []): LiveSession {
    const rec = this.state.mainSession(agentId);
    if (rec) return this.live.get(rec.id)!;
    this.agent(agentId);
    const made: SessionRec = { id: newId("ses"), agentId, main: true, openForms: [], conversed: false, createdAt: now(), updatedAt: now() };
    this.state.commit([ops.putSession(made)]);
    const session = this.track(new LiveSession(this, made));
    session.clientMcp = clientMcp;
    this.agentChanged(agentId);
    return session;
  }

  /** A record an earlier version let be named after xsb's own words is named again, as it was first: after the user's. */
  private titled(rec: SessionRec): SessionRec {
    if (rec.titleEdited || !rec.title || !isXsbText(rec.title)) return rec;
    const said = turnsSinceCleared(new Transcript(this.state.store, rec.agentId, rec.id)).flatMap((turn) => turn.inputs);
    const first = said.find((input) => input.origin.kind === "user" && input.text.trim() && !isXsbText(input.text));
    const named = { ...rec, title: first?.text.trim().slice(0, 64) };
    this.state.commit([ops.putSession(named)]);
    return named;
  }

  private track(session: LiveSession): LiveSession {
    this.live.set(session.id, session);
    this.lifecycle.emit("session.opened", session.source(), { restored: !!session.rec.backendSessionId });
    return session;
  }

  /** Revoke an unresponsive backend's existing tool bridges before accepting a new run. */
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
  backendToolServers(origin: LiveSession, bound: () => boolean): McpServer[] {
    this.revokePublications(origin.id);
    const session = this.publicationDestination(origin);
    return this.toolServers(origin.clientMcp).map(tool => {
      const server = this.withToolContext(tool.server, origin);
      if (server.type !== "stdio" || !tool.pluginId || !session) return server;
      const token = randomBytes(32).toString("hex");
      this.publicationTokens.set(token, { publisher: { session, pluginId: tool.pluginId }, origin, bound, toolKey: toolsKey([tool]) });
      return { ...server, env: [...(server.env ?? []), { name: PluginPublication.tokenEnv, value: token }] };
    });
  }

  revokePublications(originId: string): void {
    for (const [token, grant] of this.publicationTokens)
      if (grant.origin.id === originId) this.publicationTokens.delete(token);
  }

  /** Publications go only to a current, live, undeleted main conversation. */
  private publicationDestination(origin: LiveSession): LiveSession | undefined {
    const agent = this.state.agents.get(origin.agentId);
    if (agent && !agent.deleted && origin.rec.main && this.live.get(origin.id) === origin) return origin;
  }

  private publisher(token: string): Publisher | undefined {
    const grant = this.publicationTokens.get(token);
    if (this.stopping || !grant || !grant.bound()) return;
    if (this.publicationDestination(grant.origin) === grant.publisher.session &&
        activePlugins(this.paths).some(t => toolsKey([t]) === grant.toolKey)) return grant.publisher;
    this.publicationTokens.delete(token);
  }
}

const turnRunning = () => new RpcError(-32602, "The conversation's current turn has not ended; switch its backend once it has.", { errorKind: "turn_running" });

/** Bytes a file or folder takes, 0 if it is not there. */
function sizeOf(file: string): number {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return 0;
  if (!stat.isDirectory()) return stat.size;
  return fs.readdirSync(file).reduce((sum, name) => sum + sizeOf(path.join(file, name)), 0);
}
