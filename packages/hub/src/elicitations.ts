/**
 * Native form replies stay on the original backend RPC. Codex can leave optional questions open after foreground work.
 * A question of background work belongs to no turn: it stays open across turns and stops, ends with the backend
 * binding, and its answer neither protects nor claims a turn (session.ts, `requestScope`).
 */
import { Ajv } from "ajv";
import { BackgroundRequest, Question, elicitationAnswers, elicitationForm, elicitationResponseSchema } from "@xsb/protocol";
import type { FormElicitationRequest, ElicitationResponse, QuestionState } from "@xsb/protocol";
import type { Client } from "./acp-server.ts";
import type { Hub } from "./hub.ts";
import type { BackgroundScope, LiveSession, RequestScope } from "./session.ts";
import { deferred, newId } from "./util.ts";
import { Paths } from "./paths.ts";

const validator = new Ajv({ strict: false, validateFormats: false });
type Pending = {
  session: LiveSession; turnId?: string; background?: BackgroundScope; backendSessionId: string; bridgeToken: string; id: string; async: boolean;
  params: FormElicitationRequest; form: ReturnType<typeof elicitationForm>;
  validate: ReturnType<typeof validator.compile>;
  answer: ReturnType<typeof deferred<ElicitationResponse>>;
  clients: Map<Client, AbortController>; unable: Set<Client>; signal: AbortSignal; onAbort: () => void;
};

export class Elicitations {
  private hub: Hub;
  private pending = new Set<Pending>();
  constructor(hub: Hub) { this.hub = hub; }

  /** Whether a question that holds work waits for a human: any, or only one of background work or of turns. */
  waitingOn(agentId: string, which: "any" | "turn" | "background" = "any"): boolean {
    return [...this.pending].some((p) => p.session.agentId === agentId && !p.async && (which === "any" || !p.background === (which === "turn")));
  }

  request(session: LiveSession, request: FormElicitationRequest, signal: AbortSignal, scope: RequestScope): Promise<ElicitationResponse> {
    const form = elicitationForm(request);
    const id = newId("elicitation");
    const turnId = "turnId" in scope ? scope.turnId : undefined;
    const background = "turnId" in scope ? undefined : scope;
    const meta = { ...request._meta };
    delete meta[BackgroundRequest.key];
    const pending: Pending = {
      session, id, turnId, background, backendSessionId: request.sessionId, bridgeToken: session.bridgeToken,
      async: (request._meta?.codex as { delivery?: string } | undefined)?.delivery === "async",
      params: { ...request, sessionId: session.id, _meta: { ...meta, [Question.key]: background ? { id, background: true, source: "acp" } : { id, turnId, source: "acp" },
        ...(background ? { [BackgroundRequest.key]: background.toolCallId ? { toolCallId: background.toolCallId } : {} } : {}) } },
      form, validate: validator.compile(elicitationResponseSchema(request)), answer: deferred(), clients: new Map(), unable: new Set(),
      signal, onAbort: () => this.settle(pending, { action: "cancel" }),
    };
    this.pending.add(pending);
    this.record(pending, "open");
    signal.addEventListener("abort", pending.onAbort, { once: true });
    if (signal.aborted) pending.onAbort(); else this.route();
    this.hub.agentChanged(session.agentId);
    return pending.answer.promise;
  }

  route(): void {
    for (const pending of this.pending) {
      const able = (clients: Iterable<Client>) => [...clients].filter((c) => c.forms && !c.conn.isClosed && !pending.unable.has(c));
      const attached = able(pending.session.clients);
      const targets = attached.length ? attached : able(this.hub.clients).filter((c) => c.observer);
      for (const client of targets) {
        if (pending.clients.has(client)) continue;
        const abort = new AbortController();
        pending.clients.set(client, abort);
        client.conn.request<ElicitationResponse>("elicitation/create", pending.params, { signal: abort.signal, notify: "$/cancel_request" }).then(
          (answer) => { if (!abort.signal.aborted) this.settle(pending, answer); },
          () => {
            if (abort.signal.aborted) return;
            pending.clients.delete(client);
            pending.unable.add(client);
            this.route();
          },
        );
      }
      const caller = pending.background ? undefined : pending.session.current?.first.from;
      if (!targets.length && caller && !caller.conn.isClosed) this.settle(pending, { action: "cancel" });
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
      p.clients.get(client)?.abort();
      p.clients.delete(client);
    }
    this.route();
  }

  /** `all`: every open request of the session. `turn`: the turn's. `blocking`: the turn's that hold its work. */
  cancel(session: LiveSession, which: "all" | "turn" | "blocking" = "all"): void {
    for (const p of this.pending) {
      if (p.session !== session || which !== "all" && p.background || which === "blocking" && p.async) continue;
      this.settle(p, { action: "cancel" });
    }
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
      for (const q of session.rec.openForms!) session.emit({ sessionUpdate: "session_info_update", _meta: { [Question.key]: { ...q, state: "cancelled" } } });
    }
  }

  private valid(p: Pending): boolean {
    if (p.signal.aborted) return false;
    if (p.background) return p.session.backgroundAnswerable(p.background);
    return !this.hub.stopping && p.session.bridgeToken === p.bridgeToken &&
      p.session.rec.backendSessionId === p.backendSessionId && p.session.canAnswerForm(p.turnId!, p.async);
  }

  private settle(p: Pending, response: ElicitationResponse): void {
    if (!this.pending.has(p)) return;
    let answer: ElicitationResponse = response?.action === "accept" || response?.action === "decline" ? response : { action: "cancel" };
    if (!this.valid(p) || answer.action === "accept" && !p.validate(answer.content ?? {})) answer = { action: "cancel" };
    // A human's answer protects this exact turn before returning control to the backend.
    if (answer.action !== "cancel" && p.turnId) p.session.protect();
    if (p.turnId && p.async && answer.action === "accept" && elicitationAnswers(p.form, answer.content ?? {}).some(
      value => Array.isArray(value) ? value.length > 0 : typeof value === "string" && value.trim().length > 0,
    )) p.session.expectAsyncReplyRun(p.turnId!);
    this.pending.delete(p);
    p.signal.removeEventListener("abort", p.onAbort);
    for (const abort of p.clients.values()) abort.abort();
    this.record(p, answer.action === "accept" ? "answered" : answer.action === "decline" ? "skipped" : "cancelled", answer);
    p.answer.resolve(answer);
    this.hub.agentChanged(p.session.agentId);
  }

  private record(p: Pending, state: QuestionState, response?: ElicitationResponse): void {
    p.session.emit({ sessionUpdate: "session_info_update", _meta: { [Question.key]: {
      id: p.id, ...(p.background ? { background: true } : { turnId: p.turnId }), source: "acp", state,
      ...((p.async || state === "open") ? { questions: p.form.questions } : {}),
      ...(p.async ? { delivery: "async" } : {}),
      ...(response?.action === "accept" ? { answers: elicitationAnswers(p.form, response.content ?? {}) } : {}),
    } } });
  }
}
