/**
 * What backends ask of a human: permissions, form questions (docs/ASK.md) and URL interactions.
 *
 * The hub decides nothing and passes the request on: to the clients attached to the session, or failing that to any
 * observer. A client that cannot answer (it has no handler for the request: a script, a log) says so by failing it,
 * and is passed over. The first answer counts; the request is withdrawn from the other clients.
 *
 * A request of the session (a permission, a form) has the scope `LiveSession.requestScope` gave it: the running turn's,
 * which ends with that turn, or the backend binding's, for work outside turns, which outlives turns and stops. An
 * answer reaches the backend only while `LiveSession.answerable` says the scope still stands; otherwise the backend
 * is told the request was cancelled. When nobody connected can answer, a request waits for the next client, except
 * that a turn a client still waits on (a script's `xsb send`) is not left hanging.
 *
 * A URL interaction has no turn: it lives as long as the backend's request, or the client request it serves.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { Ajv } from "ajv";
import { BackgroundRequest, Question, TurnExt, elicitationAnswers, elicitationForm, elicitationResponseSchema } from "@xsb/protocol";
import type { Connection, ElicitationResponse, FormElicitationRequest, PermissionRequest, PermissionResponse, QuestionState, UrlElicitationRequest } from "@xsb/protocol";
import type { Client } from "./acp-server.ts";
import type { Backend } from "./backend.ts";
import type { Hub } from "./hub.ts";
import type { LiveSession, RequestScope } from "./session.ts";
import { Paths } from "./paths.ts";
import { deferred, newId, type Deferred } from "./util.ts";

const validator = new Ajv({ strict: false, validateFormats: false });

/** A request of a backend, and how its kind differs. */
type Ask<A> = {
  agentId: string;
  method: "session/request_permission" | "elicitation/create";
  params: object;
  /** Asked: the session's clients, else the observers; or `client` alone, whose request it serves. */
  session?: LiveSession;
  client?: Client;
  scope?: RequestScope;
  able(client: Client): boolean;
  /** An async question: it holds no work, and may be answered after its turn's normal end. */
  lingers?: boolean;
  /** What the backend is told when no answer counts. */
  none: A;
  /** The backend's answer for a client's answer that still counts. */
  take(answer: A): A;
  done?(answer: A, asked: Client[]): void;
};

type Pending<A = any> = Ask<A> & {
  signal: AbortSignal;
  answer: Deferred<A>;
  /** Clients asked, each with what withdraws the request from it. */
  asked: Map<Client, AbortController>;
  /** Clients that failed the request, or left. */
  unable: Set<Client>;
  drop(): void;
};

/** A client request being served (`forward`), and the backend requests sent for it. */
type Served = { client: Client; requestId: string | number; signal: AbortSignal; sent: { conn: Connection; id: number }[] };

export class Requests {
  private hub: Hub;
  private pending = new Set<Pending>();
  private serving = new AsyncLocalStorage<Served>();
  private served = new Set<Served>();
  /** Accepted URL interactions by the backend's id, until the backend says they are complete. */
  private opened = new WeakMap<Backend, Map<string, { id: string; clients: Client[] }>>();

  constructor(hub: Hub) {
    this.hub = hub;
  }

  /**
   * Whether a request of the agent waits for a human. `any`: whatever is open. Of the rest, only those that hold work
   * count: `turn` the running turn's, `question` its form questions, `background` those of work outside turns.
   */
  waitingOn(agentId: string, which: "any" | "turn" | "question" | "background" = "any"): boolean {
    return [...this.pending].some((p) => {
      if (p.agentId !== agentId) return false;
      if (which === "any") return true;
      if (!p.scope || p.lingers) return false;
      if (which === "background") return !p.scope.turnId;
      return !!p.scope.turnId && (which === "turn" || p.method === "elicitation/create");
    });
  }

  permission(session: LiveSession, request: PermissionRequest, signal: AbortSignal | undefined, scope: RequestScope): Promise<PermissionResponse> {
    const meta = { ...request._meta };
    delete meta[TurnExt.key];
    delete meta[BackgroundRequest.key];
    const owner = scope.turnId ? { [TurnExt.key]: { id: scope.turnId } } : background(scope);
    return this.ask<PermissionResponse>({
      agentId: session.agentId, method: "session/request_permission", session, scope, able: () => true,
      // The client knows the hub's session id, not the backend's.
      params: { ...request, sessionId: session.id, _meta: { ...meta, ...owner } },
      none: { outcome: { outcome: "cancelled" } },
      take: (answer) => answer,
    }, signal);
  }

  /** A native form: its answer is checked against the form, and its card in the transcript follows it. */
  form(session: LiveSession, request: FormElicitationRequest, signal: AbortSignal, scope: RequestScope): Promise<ElicitationResponse> {
    const form = elicitationForm(request);
    const validate = validator.compile(elicitationResponseSchema(request));
    const id = newId("elicitation");
    const lingers = (request._meta?.codex as { delivery?: string } | undefined)?.delivery === "async";
    const owner = scope.turnId ? { turnId: scope.turnId } : { background: true };
    const meta = { ...request._meta };
    delete meta[BackgroundRequest.key];
    const record = (state: QuestionState, response?: ElicitationResponse): void => this.record(session, {
      id, ...owner, source: "acp", state,
      ...((lingers || state === "open") ? { questions: form.questions } : {}),
      ...(lingers ? { delivery: "async" } : {}),
      ...(response?.action === "accept" ? { answers: elicitationAnswers(form, response.content ?? {}) } : {}),
    });
    record("open");
    return this.ask<ElicitationResponse>({
      agentId: session.agentId, method: "elicitation/create", session, scope, able: (c) => c.forms, lingers,
      params: { ...request, sessionId: session.id, _meta: { ...meta, [Question.key]: { id, ...owner, source: "acp" }, ...(scope.turnId ? {} : background(scope)) } },
      none: { action: "cancel" },
      take: (answer) => answer?.action === "decline" || answer?.action === "accept" && validate(answer.content ?? {}) ? answer : { action: "cancel" },
      done: (answer) => {
        // An async answer with content may start a follow-up run of the backend's own; it claims no turn.
        if (scope.turnId && lingers && answer.action === "accept" && elicitationAnswers(form, answer.content ?? {}).some(
          value => Array.isArray(value) ? value.length > 0 : typeof value === "string" && value.trim().length > 0,
        )) session.runs.expectReply(scope.turnId);
        record(answer.action === "accept" ? "answered" : answer.action === "decline" ? "skipped" : "cancelled", answer);
      },
    }, signal);
  }

  /**
   * A URL interaction, for a session of the backend, or for one of its requests in flight. Session ids belong to a
   * backend connection, so it never reaches a later binding. A request-scoped one goes to the client whose request
   * the backend's request serves (`forward`), under that client's own request id.
   */
  url(backend: Backend, request: UrlElicitationRequest, signal: AbortSignal): Promise<ElicitationResponse> {
    if (this.hub.stopping) return Promise.resolve({ action: "cancel" });
    const session = "sessionId" in request ? backend.session(request.sessionId) : undefined;
    const served = "requestId" in request && backend.conn.hasPendingRequest(request.requestId)
      ? [...this.served].find((s) => !s.signal.aborted && s.sent.some((r) => r.conn === backend.conn && r.id === request.requestId)) : undefined;
    if (!session && !served) return Promise.resolve({ action: "decline" });
    const id = newId("url");
    const { sessionId: _session, requestId: _request, ...body } = request as UrlElicitationRequest & { sessionId?: string; requestId?: string | number };
    return this.ask<ElicitationResponse>({
      agentId: backend.agentId, method: "elicitation/create", session, client: served?.client, able: (c) => c.urls,
      params: { ...body, elicitationId: id, ...(session ? { sessionId: session.id } : { requestId: served!.requestId }) },
      none: { action: "cancel" },
      take: (answer) => ({ action: answer?.action === "accept" || answer?.action === "decline" ? answer.action : "cancel" }),
      done: (answer, clients) => {
        if (answer.action !== "accept") return;
        if (!this.opened.has(backend)) this.opened.set(backend, new Map());
        this.opened.get(backend)!.set(request.elicitationId, { id, clients });
      },
    }, served ? AbortSignal.any([signal, served.signal]) : signal);
  }

  /** The backend says an accepted URL interaction is complete: so are the clients told. */
  complete(backend: Backend, elicitationId: string): void {
    const opened = this.opened.get(backend)?.get(elicitationId);
    this.opened.get(backend)?.delete(elicitationId);
    for (const client of opened?.clients ?? []) client.conn.notify("elicitation/complete", { elicitationId: opened!.id });
  }

  /** Serve a client request: what the backend asks during it, scoped to the backend's request, goes to this client. */
  async forward<T>(client: Client, requestId: string | number, signal: AbortSignal, call: () => Promise<T>): Promise<T> {
    const over = new AbortController();
    const served: Served = { client, requestId, signal: AbortSignal.any([signal, over.signal]), sent: [] };
    this.served.add(served);
    try { return await this.serving.run(served, call); } finally {
      this.served.delete(served);
      over.abort();
    }
  }

  /** A request was sent to a backend: if it serves a client request, it is that one's. */
  sent(conn: Connection, id: number): void {
    this.serving.getStore()?.sent.push({ conn, id });
  }

  /** Ask whoever can answer and has not been asked. Called when clients come, attach, or turn out unable to answer. */
  route(): void {
    for (const p of [...this.pending]) {
      const able = (clients: Iterable<Client>): Client[] => [...clients].filter((c) => p.able(c) && !c.conn.isClosed && !p.unable.has(c));
      const attached = able(p.client ? [p.client] : p.session!.clients);
      const targets = attached.length || p.client ? attached : able(this.hub.clients).filter((c) => c.observer);
      for (const client of targets) {
        if (p.asked.has(client)) continue;
        const abort = new AbortController();
        p.asked.set(client, abort);
        client.conn.request(p.method, p.params, { signal: abort.signal, notify: "$/cancel_request" }).then(
          (answer) => { if (!abort.signal.aborted) this.settle(p, answer); },
          () => {
            if (abort.signal.aborted) return;
            p.asked.delete(client);
            p.unable.add(client);
            this.route(); // another one may still answer
          },
        );
      }
      if (targets.length) continue;
      // Nobody to ask. A URL interaction is for now or never; a turn a client waits on is not left hanging. The rest
      // waits for whoever comes next.
      const caller = p.scope?.turnId ? p.session!.current?.first.from : undefined;
      if (!p.scope || caller && !caller.conn.isClosed) this.settle(p);
    }
  }

  attach(session: LiveSession, client: Client): void {
    for (const p of this.pending) if (p.session === session) p.unable.delete(client);
    this.route();
  }

  detach(session: LiveSession, client: Client): void {
    for (const p of this.pending) {
      if (p.session !== session) continue;
      p.unable.add(client);
      p.asked.get(client)?.abort();
      p.asked.delete(client);
    }
    this.route();
  }

  /**
   * Cancel requests of the session. `binding`: all of them, the backend binding is over. `turn`: the turns', the turn
   * that asked is over or stopped. `held`: the turn's that hold its work, as it ends normally: an async question
   * lingers. `questions`: the turn's synchronous questions, which the user's ordinary message supersedes.
   */
  cancel(session: LiveSession, which: "binding" | "turn" | "held" | "questions"): void {
    for (const p of [...this.pending]) {
      if (p.session !== session || !p.scope || which !== "binding" && !p.scope.turnId) continue;
      if ((which === "held" || which === "questions") && p.lingers || which === "questions" && p.method !== "elicitation/create") continue;
      this.settle(p);
    }
  }

  /** The hub shuts down: nothing open can be answered. */
  close(): void {
    for (const p of [...this.pending]) this.settle(p);
  }

  /** A request cannot survive the process that owned its original JSON-RPC id. */
  restart(): void {
    const { state } = this.hub;
    const legacy = new Map<string, Question[]>();
    for (const session of this.hub.live.values()) {
      if (session.rec.openForms) continue;
      // A pre-index transcript is scanned once. Only the latest state of each native form matters.
      const open: Question[] = [];
      const seen = new Set<string>();
      const file = Paths.transcript(session.agentId, session.id);
      for (const { record } of state.store.readBackwardEntries(file, state.store.completeBytes(file))) {
        const q = record.update?._meta?.[Question.key] as Question | undefined;
        if (q?.source !== "acp" || seen.has(q.id)) continue;
        seen.add(q.id);
        if (q.state === "open") open.push(q);
      }
      legacy.set(session.id, open.reverse());
    }
    if (legacy.size) {
      state.indexOpenForms(legacy);
      for (const id of legacy.keys()) this.hub.session(id).rec = state.sessions.get(id)!;
    }
    for (const session of this.hub.live.values()) {
      for (const q of session.rec.openForms!) this.record(session, { ...q, state: "cancelled" });
    }
  }

  /** A native form's card, as it stands, in the transcript; the session's index of open forms follows with it. */
  private record(session: LiveSession, question: Question): void {
    const indexed = this.hub.state.sessions.get(session.id);
    const openForms = indexed?.openForms && [...indexed.openForms.filter(form => form.id !== question.id), ...(question.state === "open" ? [question] : [])];
    session.feed.emit({ sessionUpdate: "session_info_update", _meta: { [Question.key]: question } }, undefined,
      openForms ? { openForms, updatedAt: indexed!.updatedAt } : undefined);
  }

  private ask<A>(spec: Ask<A>, signal = new AbortController().signal): Promise<A> {
    const p: Pending<A> = { ...spec, signal, answer: deferred(), asked: new Map(), unable: new Set(), drop: () => this.settle(p) };
    this.pending.add(p);
    signal.addEventListener("abort", p.drop, { once: true });
    if (signal.aborted) p.drop();
    else this.route();
    this.hub.agentChanged(p.agentId);
    return p.answer.promise;
  }

  /** End the request with a client's answer, or without one. */
  private settle<A>(p: Pending<A>, answer?: A): void {
    if (!this.pending.delete(p)) return;
    p.signal.removeEventListener("abort", p.drop);
    for (const abort of p.asked.values()) abort.abort();
    const counts = answer !== undefined && !p.signal.aborted && (!p.scope || p.session!.answerable(p.scope, p.lingers));
    const final = counts ? p.take(answer) : p.none;
    p.done?.(final, [...p.asked.keys()]);
    p.answer.resolve(final);
    this.hub.agentChanged(p.agentId);
  }
}

/** Marks a request of work outside turns, for the client. */
const background = (scope: RequestScope) => ({ [BackgroundRequest.key]: scope.toolCallId ? { toolCallId: scope.toolCallId } : {} });
