/** The hub as an ACP v2 agent to editors, the CLI and the desktop app. Each new ACP session starts a main conversation. */
import { ConversationArchive, SessionControls, ToolServers, Agents, Backends, History, Boundaries, LanguageExt, MessageDelivery, Ledger, OriginExt, PROTOCOL_VERSION, RpcError, Tasks, userVisibleUpdate } from "@xsb/protocol";
import type { CancelBackground, Connection, HistoryImage, OriginMeta } from "@xsb/protocol";
import { describeBackends } from "./config.ts";
import type { Hub } from "./hub.ts";
import { isVeto } from "./hooks.ts";
import type { LiveSession } from "./session.ts";
import { historyEnd, historyFiles, historyImage, historyPage, replay } from "./history.ts";
import { newId, VERSION } from "./util.ts";

/**
 * The requests that would change the project: a read-only hub refuses them here, before anything runs. A function
 * decides by the params (a request that writes only sometimes).
 */
const WRITES: Record<string, true | ((params: any) => boolean)> = {
  "session/new": true,
  "session/prompt": true,
  "session/set_config_option": true,
  [MessageDelivery.cancel]: true,
  [Boundaries.clear]: true,
  [SessionControls.get]: (p) => p?.discover === true,
  [SessionControls.cancelBackground]: true,
  [ConversationArchive.set]: true,
  [ConversationArchive.update]: true,
  [ToolServers.apply]: true,
  [Agents.set]: true,
  [Agents.migrate]: true,
  [Agents.delete]: true,
  [Agents.purge]: true,
  [Tasks.cancel]: true,
};

export class Client {
  readonly conn: Connection;
  /** Opted in to hub-wide events and to permission requests of unattended sessions. */
  observer = false;
  /** Opted in to being sent its own input when it becomes part of a turn (see `OriginExt`). */
  echo = false;
  history = false;
  controls = false;
  forms = false;
  urls = false;
  private hub: Hub;
  private attached = new Set<LiveSession>();

  constructor(hub: Hub, conn: Connection) {
    this.hub = hub;
    this.conn = conn;
    const on: Connection["onRequest"] = (method, handler) => conn.onRequest(method, (p, ctx) => {
      const writes = WRITES[method];
      if (writes === true || writes?.(p)) hub.writable();
      return handler(p, ctx);
    });
    void conn.closed.then(() => {
      for (const session of this.attached) session.clients.delete(this);
    });

    on("initialize", (p) => {
      if (p?.protocolVersion < PROTOCOL_VERSION) throw new RpcError(-32022, `xsb speaks ACP v${PROTOCOL_VERSION}`, { supported: [PROTOCOL_VERSION] });
      const meta = p.capabilities?._meta;
      this.observer = meta?.[Agents.capability] != null;
      this.echo = meta?.[OriginExt.capability] != null;
      this.history = meta?.[History.capability] != null;
      this.controls = meta?.[SessionControls.capability] != null;
      this.forms = p.capabilities?.elicitation?.form != null;
      this.urls = p.capabilities?.elicitation?.url != null;
      hub.adoptLanguage(meta?.[LanguageExt.key]);
      if (this.observer) queueMicrotask(() => hub.requests.route());
      return {
        protocolVersion: PROTOCOL_VERSION,
        info: { name: "xsb", title: "xsb hub", version: VERSION },
        capabilities: {
          // Images are taken for every agent; a backend that cannot read them is told one was there (backend.ts).
          session: { prompt: { image: {}, skill: { inline: {} } }, mcp: { stdio: {} } },
          _meta: {
            [Agents.capability]: { version: 1 },
            [ConversationArchive.capability]: { version: 1 },
            [History.capability]: { version: 1 },
            [SessionControls.capability]: { version: 1 },
            [Backends.capability]: { version: 1 },
            [Tasks.capability]: { version: 1 },
            [OriginExt.capability]: { version: 1 },
          },
        },
        authMethods: [],
      };
    });
    on("authenticate", () => ({}));

    on("session/new", async (p) => {
      const session = hub.createConversation(p._meta?.[Agents.backendKey], p.title, Array.isArray(p.mcpServers) ? p.mcpServers : []);
      this.attach(session);
      return { sessionId: session.id, ...setup(session), _meta: sessionMeta(session) };
    });

    // Resuming with `replayFrom` replays the transcript first, then says where the session's work stands.
    on("session/resume", (p) => {
      const session = hub.session(p.sessionId);
      if (p.replayFrom && p.replayFrom.type !== "start") throw RpcError.invalidParams(`unsupported replayFrom "${p.replayFrom.type}"`);
      if (p.replayFrom) {
        for (const update of replay(hub.state, session.id)) {
          const view = userVisibleUpdate(update);
          if (view) conn.notify("session/update", { sessionId: session.id, update: view });
        }
      }
      conn.notify("session/update", { sessionId: session.id, update: { sessionUpdate: "state_update", state: session.feed.state, background: session.background.list } });
      this.attach(session);
      return { ...setup(session), _meta: sessionMeta(session) };
    });

    on(History.page, (p) => {
      const session = hub.session(p.sessionId);
      if (p.before !== undefined && (!Number.isSafeInteger(p.before) || p.before < 0)) throw RpcError.invalidParams("invalid history cursor");
      // Subscribe at the end of the log without reading it: later pages stop at this offset, so later records arrive once, live.
      const page = p.attachOnly === true && p.before === undefined
        ? { updates: [], cursor: historyEnd(hub.state, session.id), deferred: true }
        : historyPage(hub.state, session.id, p.before, 10);
      if (p.before === undefined) this.attach(session);
      const plans = Object.values(session.rec.plans ?? {});
      return { ...page, state: session.busy ? "running" : "idle", agent: hub.agentInfo(hub.agent(session.agentId)), ...(plans.length && { plans }) };
    });
    on(History.files, (p) => {
      const session = hub.session(p.sessionId);
      if (hub.agent(session.agentId).deleted) throw RpcError.notFound("main conversation");
      return historyFiles(hub, session);
    });
    on(History.image, (p: HistoryImage) => {
      const session = hub.session(p.sessionId);
      if (!this.attached.has(session)) throw RpcError.notFound("unattached session");
      return historyImage(hub.state, { ...p, sessionId: session.id });
    });

    on("session/list", () => {
      const sessions = [...hub.live.values()].flatMap((s) => {
        const agent = hub.state.agent(s.agentId);
        if (!agent?.conversation || agent.deleted || agent.archivedAt) return [];
        return [{ sessionId: s.id, cwd: agent.workspace, title: s.rec.title ?? s.agentId, updatedAt: s.rec.updatedAt, _meta: sessionMeta(s) }];
      });
      return { sessions };
    });

    on("session/close", (p) => {
      const session = hub.session(p.sessionId);
      // Closing detaches this client; the session lives on.
      session.clients.delete(this);
      this.attached.delete(session);
      hub.requests.detach(session, this);
      return {};
    });

    on("session/prompt", (p, ctx) => {
      const session = this.own(p.sessionId);
      if (!Array.isArray(p.prompt)) throw RpcError.invalidParams("prompt must be an array of content blocks");
      if (!p.prompt.length) throw RpcError.invalidParams("prompt must not be empty");
      // Answered once it is in the conversation (delivery.ts, `fromUser`). A client may name the message to recognise its echo.
      const named = p._meta?.[OriginExt.key]?.messageId;
      const messageId: string = typeof named === "string" ? named : newId("m");
      const origin: OriginMeta = { kind: "user", messageId };
      // The same message sent again (its answer was lost): no second copy.
      if (hub.delivery.known(messageId)) return hub.delivery.fromUser(session, p.prompt, origin, this);
      session.prompted(p.prompt);
      return hub.requests.forward(this, ctx.id, ctx.signal, () => hub.delivery.fromUser(session, p.prompt, origin, this));
    });

    on(MessageDelivery.cancel, (p) => {
      if (typeof p.messageId !== "string") throw RpcError.invalidParams("messageId is required");
      this.own(p.sessionId).cancelQueued(p.messageId);
      return {};
    });

    on(Ledger.status, (p) => {
      if (!Array.isArray(p?.messageIds) || p.messageIds.length > 500 || !p.messageIds.every((id: unknown) => typeof id === "string")) throw RpcError.invalidParams("messageIds must be a list of ids");
      return { states: hub.delivery.status(p.messageIds) };
    });

    // The user's stop: the session's work, and the tasks it works on (delivery.ts, `userStop`).
    conn.onNotification("session/cancel", (p) => {
      const session = hub.live.get(p?.sessionId);
      if (session && !hub.readOnly) hub.delivery.userStop(session);
    });

    on(Boundaries.clear, (p) => {
      this.own(p.sessionId).clear();
      return {};
    });

    on(SessionControls.get, async (p, ctx) => {
      const session = this.own(p.sessionId);
      // Its settings are the backend session's: a new conversation opens one here, given nothing yet (`backendFresh`).
      if (p.discover === true) await hub.requests.forward(this, ctx.id, ctx.signal, () => session.binding.ensure());
      return session.feed.controls();
    });

    // The user stops one background item; the turn and the rest of the list are untouched.
    on(SessionControls.cancelBackground, async (p: CancelBackground) => {
      if (typeof p?.type !== "string" || typeof p.id !== "string") throw RpcError.invalidParams("type and id are required");
      await this.own(p.sessionId).cancelBackground(p.type, p.id);
      return {};
    });

    on("session/set_config_option", (p, ctx) => {
      const session = this.own(p.sessionId);
      return hub.requests.forward(this, ctx.id, ctx.signal, () => session.binding.setConfig(p));
    });

    on(Agents.list, (p) => {
      const blocked = hub.archive.blockedAgents();
      const agents = [...hub.state.agents.values()].filter(a => a.conversation && !a.deleted &&
        (p?.includeArchived === true || !a.archivedAt));
      return { agents: agents.map(a => hub.agentInfo(a, blocked)) };
    });
    on(ConversationArchive.get, () => hub.archive.sweep());
    on(ConversationArchive.set, p => {
      if (typeof p?.autoArchive !== "boolean") throw RpcError.invalidParams("autoArchive must be a boolean");
      return hub.archive.setPreference(p.autoArchive);
    });
    on(ConversationArchive.update, p => {
      if (typeof p?.agentId !== "string" || typeof p.archived !== "boolean") throw RpcError.invalidParams("Expected agentId and archived");
      return { agent: hub.agentInfo(hub.archive.update(p.agentId, p.archived)) };
    });
    on(ToolServers.apply, () => ({ waiting: hub.applyTools() }));

    // The user's choices for a main conversation: its title, icon and backend.
    on(Agents.set, (p) => {
      const { agentId, title, avatar, backend } = p ?? {};
      if (title !== undefined && (typeof title !== "string" || !title.trim() || title.trim().length > 64))
        throw RpcError.invalidParams("title must be a nonempty string of at most 64 characters");
      if (avatar !== undefined && (typeof avatar !== "string" || avatar.length > 64 || !/^[a-z0-9-]*$/.test(avatar)))
        throw RpcError.invalidParams("avatar must be a bundled avatar id");
      if (backend !== undefined && typeof backend !== "string") throw RpcError.invalidParams("backend must be a name");
      hub.setAgent(agentId, { title: title?.trim(), avatar, backend });
      return { agent: hub.agentInfo(hub.agent(agentId)) };
    });
    on(Agents.migrate, (p) => {
      const agent = hub.state.agent(p?.agentId);
      if (!agent) throw RpcError.notFound(`agent ${p?.agentId}`);
      if (typeof p.backend !== "string" || !p.backend) throw RpcError.invalidParams("backend must be a name");
      const created = hub.migrate(agent.id, p.backend);
      return { agent: hub.agentInfo(hub.agent(created.agentId)) };
    });
    on(Agents.delete, async (p) => {
      await hub.deleteConversation(p?.agentId);
      return {};
    });
    on(Agents.purge, () => hub.purgeDeleted());

    on(Backends.list, () => ({ backends: describeBackends() }));
    on(Tasks.list, (p) => ({
      tasks: [...hub.state.tasks.values()].filter((t) => (!p.agentId || t.to.agentId === p.agentId) && (!p.status || t.status === p.status)),
    }));
    // Only a client reaches this, on the user's word: the user may stop any task.
    on(Tasks.cancel, (p) => {
      const task = hub.state.tasks.get(p?.taskId);
      if (!task) throw RpcError.notFound(`task ${p?.taskId}`);
      const stopped = hub.delivery.cancelTask(task);
      if (isVeto(stopped)) throw RpcError.invalidParams(stopped.veto);
      return { task: hub.state.tasks.get(task.id) };
    });
  }

  private attach(session: LiveSession): void {
    session.clients.add(this);
    if (this.attached.has(session)) return;
    this.attached.add(session);
    this.hub.requests.attach(session, this);
  }

  /** A session this client may drive. Attaching is implicit: the hub is local and single-user. */
  private own(sessionId: string): LiveSession {
    const session = this.hub.session(sessionId);
    this.attach(session);
    return session;
  }
}

function setup(session: LiveSession): Record<string, unknown> {
  const { configOptions, availableCommands } = session.binding.setup;
  return { ...(configOptions ? { configOptions } : {}), ...(availableCommands ? { availableCommands } : {}) };
}

function sessionMeta(session: LiveSession): Record<string, unknown> {
  return { [Agents.sessionKey]: session.agentId, [Agents.mainKey]: session.rec.main };
}
