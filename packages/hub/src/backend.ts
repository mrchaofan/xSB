/**
 * One backend agent process, driven as a plain ACP v2 client over stdio.
 *
 * This is the end of the chain, and the only place where backends differ.
 * All input uses standard `session/prompt`. The pinned official
 * adapters prioritize ordinary input into active work; input callbacks and control commands
 * may defer it. A response acknowledges insertion, independently of execution completion.
 */
import { AIR_COMPATIBILITY } from "./air-compat.ts";
import { codexQuestionConfig } from "./codex-config.ts";
import { skillPrompt } from "./prompt-capabilities.ts";
import spawn from "cross-spawn";
import type { ChildProcess } from "node:child_process";
import { Connection, OriginExt, PROTOCOL_VERSION, RpcError, failure, text } from "@xsb/protocol";
import type { ElicitationRequest, ElicitationResponse, UrlElicitationRequest, ContentBlock, InitializeResponse, OriginMeta, PermissionRequest, PromptResponse } from "@xsb/protocol";
import { INSTALL_HINT, findCommand } from "./config.ts";
import type { BackendSpec } from "./config.ts";
import type { LiveSession } from "./session.ts";
import { VERSION } from "./util.ts";

export type BackendCaps = {
  systemPrompt: boolean;
  skill?: boolean;
  inlineSkill?: boolean;
  additionalDirectories: boolean;
  /** Reads `image` content blocks. Text and `resource_link` are what every ACP agent reads. */
  image: boolean;
};

export type BackendEvents = {
  onExit(reason: string): void;
  log(line: string): void;
  url?(backend: Backend, request: UrlElicitationRequest, signal: AbortSignal): Promise<ElicitationResponse>;
  urlComplete?(backend: Backend, elicitationId: string): void;
  /** A request was sent to the backend (Requests.forward). */
  requestSent?(conn: Connection, id: number): void;
};

/** How long a stopped backend may take to exit before it is killed. */
const STOP_GRACE_MS = 3000;

export class Backend {
  readonly conn: Connection;
  readonly agentId: string;
  caps: BackendCaps = { systemPrompt: false, additionalDirectories: false, image: false };
  info = "";
  private proc: ChildProcess;
  /** Settles with why the process is gone (or never started): only then is what it held, such as session locks, free. */
  private ended: Promise<string>;
  /** Backend session id -> the hub session that has it open. */
  private sessions = new Map<string, LiveSession>();
  private stderrTail: string[] = [];

  private constructor(agentId: string, command: string, proc: ChildProcess, events: BackendEvents) {
    this.agentId = agentId;
    this.proc = proc;
    this.conn = new Connection(proc.stdout!, proc.stdin!, `backend:${agentId}`);
    this.ended = new Promise((resolve) => {
      proc.once("error", (e) => resolve(`cannot start "${command}": ${e.message}`));
      proc.once("exit", (code, signal) => resolve(`exited (${signal ?? code})`));
    });
    void this.ended.then((reason) => {
      this.conn.close();
      for (const session of this.sessions.values()) session.onBackendGone(this, reason);
      this.sessions.clear();
      events.onExit(reason);
    });
    // The pipe usually closes a moment before the exit status is known. A process still there a second later is ended.
    void this.conn.closed.then(() => setTimeout(() => { if (!proc.killed) void this.stop(); }, 1000));
    proc.stdin!.on("error", () => {});
    proc.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
      for (const line of chunk.split("\n")) {
        if (!line.trim()) continue;
        events.log(line);
        this.stderrTail = [...this.stderrTail, line].slice(-5);
      }
    });
    this.serve(events);
  }

  /** Start the backend `backendName` for the agent `agentId` and shake hands. */
  static async start(agentId: string, backendName: string, spec: BackendSpec, cwd: string, events: BackendEvents): Promise<Backend> {
    const about = { agent: agentId, backend: backendName, command: spec.command };
    if (!findCommand(spec.command)) throw failure("backend_not_installed", { ...about, hint: INSTALL_HINT[spec.command] });
    const codex = backendName === "codex" || /(^|[/\\])codex-acp(?:\.cmd|\.exe)?$/.test(spec.command);
    // Let Codex ask blocking questions in its ordinary execution mode as well as Plan mode.
    // Apply the override only to this agent process. Providers and credentials stay user-configured.
    const env = codex ? { ...process.env, CODEX_CONFIG: codexQuestionConfig(process.env.CODEX_CONFIG) } : process.env;
    const proc = spawn(spec.command, spec.args ?? [], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    const backend = new Backend(agentId, spec.command, proc, events);
    // The hub offers no editor surface: agents use their own file and shell tools.
    const init = await backend.conn
      .request<InitializeResponse>("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        info: { name: "xsb", title: "xsb hub", version: VERSION },
        // codex-acp reports a compaction as `compaction_update` only to a client that says it takes them.
        capabilities: { elicitation: { url: {}, form: {} }, session: { promptSuggestions: {}, commands: { skill: {} }, compaction: {} }, ...((spec.airCompatibility ?? codex) ? { _meta: AIR_COMPATIBILITY } : {}) },
      })
      .catch(async (e) => {
        // A process that died during startup is the real story, not the closed pipe.
        if (!backend.conn.isClosed) throw e;
        throw failure("backend_start_failed", { ...about, exit: await backend.ended, stderr: backend.stderrTail });
      });
    if (init.protocolVersion !== PROTOCOL_VERSION) {
      void backend.stop();
      throw failure("backend_incompatible", { ...about, backendVersion: init.protocolVersion, hubVersion: PROTOCOL_VERSION });
    }
    const session = init.capabilities?.session ?? {};
    backend.caps = {
      systemPrompt: session.systemPrompt != null,
      additionalDirectories: session.additionalDirectories != null,
      image: session.prompt?.image != null,
      skill: session.prompt?.skill != null,
      inlineSkill: session.prompt?.skill?.inline != null,
    };
    backend.info = init.info ? `${init.info.name} ${init.info.version}` : agentId;
    return backend;
  }

  /** What the process asks and says, routed to the hub session it concerns. */
  private serve(events: BackendEvents): void {
    const { conn } = this;
    conn.onRequestSent = (id) => events.requestSent?.(conn, id);
    conn.onNotification("session/update", (p) => {
      const session = this.sessions.get(p.sessionId);
      // Every session of a backend is one the hub opened (LiveSession.bind): anything else is not taken into account.
      if (!session) return events.log(`update of session ${p.sessionId}, which the hub did not open: ignored`);
      session.onBackendUpdate(p.update, p.sessionId);
    });
    conn.onRequest("session/request_permission", (p: PermissionRequest, ctx) => {
      const session = this.sessions.get(p.sessionId);
      if (!session) throw RpcError.notFound(`session ${p.sessionId}`);
      return session.onBackendPermission(p, ctx.signal);
    });
    conn.onNotification("elicitation/complete", (p) => events.urlComplete?.(this, p.elicitationId));
    conn.onRequest("elicitation/create", (p: ElicitationRequest, ctx) => {
      if (p.mode === "url") return events.url?.(this, p, ctx.signal) ?? { action: "decline" };
      const session = this.sessions.get(p.sessionId);
      if (!session) return { action: "cancel" };
      return session.onBackendElicitation(p, ctx.signal);
    });
  }

  /** Route what the process says about one of its sessions to `session`. */
  open(backendSessionId: string, session: LiveSession): void {
    this.sessions.set(backendSessionId, session);
  }

  session(id: string): LiveSession | undefined { return this.sessions.get(id); }

  /** Retire a stopped conversation before a new one can receive its late updates. */
  close(backendSessionId: string): void {
    this.sessions.delete(backendSessionId);
  }

  /** What this backend can read of some input: an image it cannot see is named instead, so the model knows one was there. */
  private readable(prompt: ContentBlock[]): ContentBlock[] {
    prompt = skillPrompt(prompt, this.caps);
    if (this.caps.image) return prompt;
    return prompt.map((block) => block.type === "image"
      ? { ...text(`[An image (${block.mimeType}) was attached here; you cannot see images.]`), ...(block.annotations && { annotations: block.annotations }) }
      : block);
  }

  /**
   * Give the session a user message. Resolves with the id the backend gave it once it is inserted into the
   * conversation: at once when the agent is idle or steers, later when it holds it. Rejects with -32800
   * (`RpcError.CANCELLED`) when the work was cancelled before it was inserted.
   */
  async prompt(sessionId: string, prompt: ContentBlock[], origin: OriginMeta): Promise<string> {
    const answer = await this.conn.request<PromptResponse>("session/prompt", { sessionId, prompt: this.readable(prompt), ...(origin.messageId ? { idempotencyKey: origin.messageId } : {}), _meta: { [OriginExt.key]: origin } });
    return answer.messageId;
  }

  /** Stop the session's work, as Esc does in Claude Code and Codex; prompts not inserted yet are answered with -32800. */
  cancel(sessionId: string): void {
    this.conn.notify("session/cancel", { sessionId });
  }

  /** Stop one item of a session's background list. ACP v2 `session/cancel` leaves those running. */
  async cancelBackground(sessionId: string, type: string, id: string): Promise<void> {
    if (type === "terminal") await this.conn.request("terminal/cancel", { sessionId, terminalId: id });
    else if (type === "tool_call") await this.conn.request("tool_call/cancel", { sessionId, toolCallId: id });
    else if (type === "subagent") this.conn.notify("session/cancel", { sessionId: id });
    else throw RpcError.invalidParams(`cannot stop background work of type "${type}"`);
  }

  /** End the process: asked first, forced after a grace period. Resolves when it has exited. */
  async stop(): Promise<void> {
    this.conn.close();
    if (this.proc.exitCode === null && this.proc.signalCode === null && !this.proc.killed) {
      this.proc.kill();
      const force = setTimeout(() => this.proc.kill("SIGKILL"), STOP_GRACE_MS);
      force.unref();
      void this.ended.then(() => clearTimeout(force));
    }
    await this.ended;
  }
}
