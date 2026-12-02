/**
 * A session's backend binding: the backend process with the session's backend session open in it. Binding resumes the
 * backend session the session record names, with the settings the user chose; one that cannot be resumed, or that the
 * conversation left behind (`renew`: it grew too long, the user stopped and the backend did not answer, the agent
 * changed backends), is replaced by a new one, handed what came before (docs/context-lifecycle-design.md 13). The
 * binding ends when the process is gone (`detach`), or when the hub lets it go (`retire`, `release`).
 */
import { RpcError, errorMessage, text } from "@xsb/protocol";
import type { Boundary } from "@xsb/protocol";
import type { AgentSpec } from "@xsb/protocol";
import type { Backend } from "./backend.ts";
import { contextRef } from "./context.ts";
import type { Renewal } from "./prompts.ts";
import type { LiveSession, Turn } from "./session.ts";
import type { SessionRec } from "./state.ts";
import { deferred } from "./util.ts";

/** How long a native compaction may take before the conversation goes on in a new backend session instead. */
const COMPACT_TIMEOUT_MS = 10 * 60_000;
/** How long a resumed backend session is given to list its commands before compaction is judged unavailable. */
const COMMANDS_WAIT_MS = 5_000;

const optionId = (option?: { configId?: string; id?: string }) => option?.configId ?? option?.id;

type SessionParams = () => Record<string, unknown>;

export class BackendBinding {
  /** The backend process with this session's backend session open in it. */
  backend?: Backend;
  /** What `session/new` or `session/resume` of the backend answered, as updated since: config options, commands. */
  setup: { configOptions?: unknown; availableCommands?: unknown } = {};
  /** The tools and prompt its backend session was last started with (Hub.toolsKeyFor): plugin changes compare to it. */
  toolsKey?: string;
  private binding?: Promise<void>;
  /** The bound backend session listed its commands: whether it offers `/compact` is known (`canCompact`). */
  private commandsListed = deferred<void>();
  private session: LiveSession;

  constructor(session: LiveSession) {
    this.session = session;
  }

  /** The backend process with this session open in it. */
  async ensure(): Promise<Backend> {
    const { hub } = this.session;
    const backend = await hub.backends.for(hub.agent(this.session.agentId));
    if (this.backend !== backend) {
      this.binding ??= this.bind(backend).catch(error => {
        hub.revokePublications(this.session.id);
        throw error;
      }).finally(() => (this.binding = undefined));
      await this.binding;
    }
    return backend;
  }

  private async bind(backend: Backend): Promise<void> {
    const { session } = this, { hub, rec } = session;
    session.leaveBinding();
    this.commandsListed = deferred<void>();
    const agent = hub.agent(session.agentId);
    const instructions = hub.systemPromptFor(agent, session.clientMcp);
    session.context.standing(instructions, !!backend.caps.systemPrompt);
    this.toolsKey = hub.toolsKeyFor(session);
    const params = () => ({
      cwd: agent.workspace,
      mcpServers: hub.backendToolServers(session, () => this.backend === backend && !!session.rec.backendSessionId && !backend.conn.isClosed),
      ...(backend.caps.systemPrompt ? { systemPrompt: { mode: "append", content: [text(instructions)] } } : {}),
      ...(backend.caps.additionalDirectories
        ? { additionalDirectories: [hub.paths.shared] }
        : {}),
    });

    const prior = rec.backendSessionId;
    // A backend session of another backend is not that backend's to restore: the conversation is handed over instead.
    let renewal: Renewal | undefined = prior && rec.backend && rec.backend !== agent.backend ? "backend_changed" : undefined;
    // A conversation that grew too long goes on in a new backend session, handed what came before (`renew`).
    if (!prior && rec.renew) renewal = rec.renew === true ? "renewed" : rec.renew;
    if (prior && !renewal) {
      try {
        return await this.resume(backend, prior, params, instructions, agent);
      } catch (e) {
        hub.log(`${session.id}: backend session ${prior} not restored (${errorMessage(e)}), starting a new one`);
        renewal = "not_restored";
      }
    }
    await this.create(backend, params, instructions, agent, prior, renewal);
  }

  /** Every ACP v2 agent resumes; the history is not replayed (the hub has it). */
  private async resume(backend: Backend, prior: string, params: SessionParams, instructions: string, agent: AgentSpec): Promise<void> {
    const { session } = this;
    backend.open(prior, session);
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
    session.context.resumed();
    session.composer.notify();
    // A resumed adapter without systemPrompt must also receive updated lifecycle/role instructions.
    if (!backend.caps.systemPrompt) session.context.instruct(instructions);
    session.context.pendingHandoff();
    if (!session.rec.backend || !session.rec.backendWorkspace) session.save({ backend: agent.backend, backendWorkspace: agent.workspace });
  }

  /** A new backend session, told what came before, as far as there was a conversation and it was not lost. */
  private async create(backend: Backend, params: SessionParams, instructions: string, agent: AgentSpec, prior: string | undefined, renewal: Renewal | undefined): Promise<void> {
    const { session } = this, { hub, context } = session;
    const created = await backend.conn.request("session/new", params());
    this.setup = created;
    if (renewal !== "backend_changed") await this.restoreConfig(backend, created.sessionId);
    // Without the system prompt capability the instructions ride on the first prompt.
    if (!backend.caps.systemPrompt) context.instruct(instructions);
    // A backend session that was given nothing held nothing, and a conversation with nothing in it has nothing to
    // tell: the new backend session then replaces the old one without a boundary or a handoff.
    const fresh = !!prior && !!session.rec.backendFresh;
    const lostContext = renewal === "not_restored" && !fresh;
    if (lostContext) context.dropHandoff();
    const checkpoint = renewal && !fresh && !lostContext ? context.handoff(renewal) : undefined;
    const checkpointRef = checkpoint === undefined ? undefined : contextRef(hub.paths, session.agentId, checkpoint).ref;
    session.save({ backendSessionId: created.sessionId, backendWorkspace: agent.workspace, backendFresh: true, backend: agent.backend, renew: undefined, compact: undefined, used: undefined, contextSize: undefined,
      contextEpoch: (session.rec.contextEpoch ?? 0) + 1, completedCompactions: undefined,
      ...(lostContext ? { contextCheckpoint: undefined, contextHandoffPending: undefined, migratedFrom: undefined } : checkpointRef ? { contextCheckpoint: checkpointRef, contextHandoffPending: checkpointRef } : {}),
      ...(renewal === "backend_changed" ? { contextRenewAt: undefined, contextRecovery: undefined, selectedConfig: undefined } : {}) });
    backend.open(created.sessionId, session);
    this.backend = backend;
    session.feed.dropPlans();
    this.bound(false);
    context.started();
    if (renewal && checkpoint !== undefined) {
      // The model starts anew: it has nothing it was given before.
      context.invalidate();
      session.composer.notify();
      // The handoff is made before the boundary is written: what it tells is what precedes the boundary.
      context.carryHandoff(checkpoint);
      session.feed.boundary({ kind: renewal, backend: agent.backend, handoff: true });
      hub.log(`${session.id}: ${renewal === "backend_changed" ? `now on backend "${agent.backend}"` : renewal === "renewed" ? "renewed, its conversation having grown long" : renewal === "stopped" ? "continued after stopping" : "backend session renewed"}, with a handoff of the conversation`);
    } else {
      if (lostContext) {
        context.invalidate();
        session.composer.notify();
        session.feed.boundary({ kind: "not_restored", backend: agent.backend, handoff: false });
      }
      if (renewal) hub.log(`${session.id}: backend session replaced; no old input was replayed`);
      context.pendingHandoff();
    }
    session.composer.notify();
  }

  /** A backend session is bound: it is told what it continues, and the observers learn of it. */
  private bound(resumed: boolean): void {
    this.session.context.notices(resumed);
    this.session.lifecycle.emit("session.bound", this.session.source(), { resumed });
  }

  // ---- settings -------------------------------------------------------------------

  private async restoreConfig(backend: Backend, sessionId: string) {
    const { session } = this;
    const options = this.setup.configOptions;
    const modelId = Array.isArray(options) ? optionId(options.find(o => o.category === "model" || optionId(o) === "model")) ?? "model" : "model";
    // Model selection can change the reasoning levels offered by the adapter.
    const entries = Object.entries(session.rec.selectedConfig ?? {}).sort(([a], [b]) => Number(b === modelId) - Number(a === modelId));
    const dropped: string[] = [];
    for (const [configId, value] of entries) {
      try {
        const response = await backend.conn.request("session/set_config_option", { sessionId, configId, type: "id", value });
        this.setup = { ...this.setup, ...response };
      } catch (e) {
        // A choice the backend no longer offers (a model gone after an update) falls back to its default.
        session.hub.log(`${session.id}: setting ${configId}=${value} not restored (${errorMessage(e)})`);
        dropped.push(configId);
      }
    }
    if (dropped.length) {
      const selectedConfig = { ...session.rec.selectedConfig };
      for (const id of dropped) delete selectedConfig[id];
      session.save({ selectedConfig });
    }
  }

  async setConfig(params: { configId: string; type?: string; value: unknown }) {
    const { session } = this, { context } = session;
    const { configId, value } = params;
    const backend = await this.ensure();
    const binding = session.rec.backendSessionId;
    const revision = context.revision;
    const previous = Array.isArray(this.setup.configOptions) ? this.setup.configOptions.find(o => optionId(o) === configId)?.currentValue : undefined;
    const result = await backend.conn.request("session/set_config_option", { type: typeof value === "string" ? "id" : undefined, ...params, sessionId: binding });
    if (!binding || this.backend !== backend || session.rec.backendSessionId !== binding) throw RpcError.invalidParams("Session changed while applying setting");
    this.setup = { ...this.setup, ...result };
    if (typeof configId === "string" && typeof value === "string") {
      const selectedConfig = { ...session.rec.selectedConfig, [configId]: value };
      const options = this.setup.configOptions;
      if (Array.isArray(options)) for (const id of Object.keys(selectedConfig)) {
        const option = options.find(o => optionId(o) === id);
        if (typeof option?.currentValue === "string") selectedConfig[id] = option.currentValue;
        else if (!option) delete selectedConfig[id];
      }
      const model = configId === "model" || (Array.isArray(options) && options.some(o => optionId(o) === configId && o.category === "model"));
      const changedModel = model && previous !== value;
      if (changedModel && context.revision === revision) context.invalidate();
      session.save({ selectedConfig, ...(changedModel ? { contextRenewAt: undefined, contextSize: context.size, used: context.used } : {}) });
    }
    session.composer.notify();
    return result;
  }

  /** The bound backend session listed its commands. */
  commandsChanged(commands: unknown): void {
    this.setup.availableCommands = commands;
    this.commandsListed.resolve();
  }

  // ---- native compaction ----------------------------------------------------------

  /** `canCompact`, or a bound backend session whose commands are not listed yet. */
  mayCompact(): boolean {
    return this.canCompact() || !!this.backend && !!this.session.rec.backendSessionId && !this.session.rec.backendFresh && !Array.isArray(this.setup.availableCommands);
  }

  /** The bound backend session compacts itself on `/compact` (Claude Code and Codex list it among their commands). */
  canCompact(): boolean {
    const commands = this.setup.availableCommands;
    return !!this.backend && !!this.session.rec.backendSessionId && !this.session.rec.backendFresh &&
      Array.isArray(commands) && commands.some((c: { name?: unknown }) => c?.name === "compact");
  }

  /**
   * The backend compacts the conversation in its own session (`/compact`): its model summarises it, and the session,
   * its tools and background work stay. True once it reports a completed compaction and goes idle. Of the command the
   * transcript gets only the `compacted` boundary.
   */
  async compact(turn: Turn): Promise<boolean> {
    const { session } = this;
    turn.compactTried = true;
    // A session just resumed lists its commands shortly after.
    if (!Array.isArray(this.setup.availableCommands)) await Promise.race([this.commandsListed.promise, new Promise((r) => setTimeout(r, COMMANDS_WAIT_MS).unref())]);
    if (session.current !== turn || !this.canCompact()) return false;
    const backend = this.backend!, sessionId = session.rec.backendSessionId!;
    const compacting = turn.compacting = { compacted: false, idle: deferred<boolean>() };
    session.hub.log(`${session.agentId}/${session.id}: compacting the conversation in its backend session`);
    let timer: NodeJS.Timeout | undefined;
    try {
      await backend.conn.request("session/prompt", { sessionId, prompt: [text("/compact")] });
      // A turn that ends meanwhile (the user stopped it) waits on no compaction.
      const ended = await Promise.race([compacting.idle.promise, turn.done.promise.then(() => false), new Promise<boolean>((resolve) => {
        timer = setTimeout(() => { backend.cancel(sessionId); resolve(false); }, COMPACT_TIMEOUT_MS);
      })]);
      if (!ended || !compacting.compacted) session.hub.log(`${session.agentId}/${session.id}: native compaction did not complete`);
      return ended && compacting.compacted;
    } catch (e) {
      session.hub.log(`${session.agentId}/${session.id}: native compaction failed (${errorMessage(e)})`);
      return false;
    } finally {
      if (timer) clearTimeout(timer);
      if (turn.compacting === compacting) turn.compacting = undefined;
    }
  }

  // ---- the end of the binding -----------------------------------------------------

  /**
   * The binding is over (`reason`): the observers learn of it (`session.unbound`), and what the process ran, now
   * unreachable, ends (`stepsEnd`) and leaves the background list.
   */
  detach(reason: string, stepsEnd: string): void {
    if (this.backend) this.session.lifecycle.emit("session.unbound", this.session.source(), { reason });
    this.backend = undefined;
    this.session.background.close(stepsEnd);
    this.session.composer.notify();
  }

  /**
   * Let go of the backend process: its session closes (`sessionId`, when given), its tool credentials are revoked, and
   * the process stops. Its exit no longer reaches onBackendGone, so the binding ends here (`detach`).
   */
  retire(reason: string, sessionId?: string): void {
    if (sessionId) this.backend?.close?.(sessionId);
    this.session.hub.rotateBridge(this.session);
    this.session.hub.backends.stop(this.session.agentId);
    this.detach(reason, "backend_closed");
  }

  /**
   * Let go of the backend session too: the process is retired, the model's context goes with it, and the record no
   * longer names it (with `patch`: `renew` says how the next turn continues). A `boundary` is recorded with the record.
   */
  release(reason: string, patch: Partial<SessionRec>, boundary?: Boundary): void {
    const { session } = this;
    this.retire(reason, session.rec.backendSessionId);
    session.context.forget();
    session.composer.notify();
    const record = { backendSessionId: undefined, used: undefined, contextSize: undefined, ...patch };
    if (boundary) session.feed.boundary(boundary, record);
    else session.save(record);
  }
}
