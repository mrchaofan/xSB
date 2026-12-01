/**
 * Permission requests of backends.
 *
 * Whether a backend asks at all is the backend's own setting. When it does,
 * the hub decides nothing and passes the question to a human: the clients
 * attached to the session, or failing that any observer. A client that cannot
 * answer (it has no handler for the request: a script, a log) says so by
 * failing it, and is passed over.
 *
 * When nobody connected can answer, the request waits for the next client,
 * with one exception: a turn that a client asked for and still waits on (a
 * script's `xsb send`) is not left hanging, and its request is declined.
 *
 * A request of the running turn is that turn's and ends with it. A request of
 * work outside turns (a listed background item, an unowned run) is marked
 * `BackgroundRequest` and ends with the backend binding that asked or the
 * backend's withdrawal (session.ts, `requestScope`).
 */
import { BackgroundRequest, TurnExt, type PermissionRequest, type PermissionResponse } from "@xsb/protocol";
import type { Client } from "./acp-server.ts";
import type { Hub } from "./hub.ts";
import type { LiveSession, RequestScope } from "./session.ts";
import type { Deferred } from "./util.ts";
import { deferred } from "./util.ts";

type Pending = {
  session: LiveSession;
  scope: RequestScope;
  params: PermissionRequest;
  answer: Deferred<PermissionResponse>;
  clients: AbortController;
  asked: Set<Client>;
  /** Clients that were asked and could not answer, or left. */
  unable: Set<Client>;
};

export class Permissions {
  private hub: Hub;
  private pending: Pending[] = [];

  constructor(hub: Hub) {
    this.hub = hub;
  }

  /** Whether a request of this agent waits for a human: any, or only one of its background work (`background`) or turns. */
  waitingOn(agentId: string, which: "any" | "turn" | "background" = "any"): boolean {
    return this.pending.some((p) => p.session.agentId === agentId && (which === "any" || ("turnId" in p.scope) === (which === "turn")));
  }

  request(session: LiveSession, request: PermissionRequest, signal: AbortSignal | undefined, scope: RequestScope): Promise<PermissionResponse> {
    const turn = session.current, bridgeToken = session.bridgeToken;
    const owner = "turnId" in scope
      ? { [TurnExt.key]: { id: scope.turnId } }
      : { [BackgroundRequest.key]: scope.toolCallId ? { toolCallId: scope.toolCallId } : {} };
    const meta = { ...request._meta };
    delete meta[TurnExt.key];
    delete meta[BackgroundRequest.key];
    const pending: Pending = {
      session,
      scope,
      // The client knows the hub's session id, not the backend's.
      params: { ...request, sessionId: session.id, _meta: { ...meta, ...owner } },
      answer: deferred(),
      clients: new AbortController(),
      asked: new Set(),
      unable: new Set(),
    };
    this.pending.push(pending);
    const cancel = () => this.settle(pending, { outcome: { outcome: "cancelled" } });
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    else this.route();
    this.hub.agentChanged(session.agentId);
    return pending.answer.promise.then(answer => {
      signal?.removeEventListener("abort", cancel);
      if (signal?.aborted) return { outcome: { outcome: "cancelled" } };
      if (!("turnId" in scope)) return session.backgroundAnswerable(scope) ? answer : { outcome: { outcome: "cancelled" } };
      if (this.hub.stopping || session.current !== turn || session.bridgeToken !== bridgeToken ||
          session.rec.backendSessionId !== request.sessionId || !session.acceptsTools) return { outcome: { outcome: "cancelled" } };
      return answer;
    });
  }

  /** Ask whoever can answer and has not been asked. Called when clients come, attach, or turn out unable to answer. */
  route(): void {
    for (const pending of [...this.pending]) {
      const able = (clients: Iterable<Client>): Client[] => [...clients].filter((c) => !pending.unable.has(c));
      const attached = able(pending.session.clients);
      const targets = attached.length ? attached : able(this.hub.clients).filter((c) => c.observer);
      for (const client of targets) {
        if (pending.asked.has(client)) continue;
        pending.asked.add(client);
        client.conn.request<PermissionResponse>("session/request_permission", pending.params, { signal: pending.clients.signal, notify: "$/cancel_request" }).then(
          (answer) => this.settle(pending, answer),
          () => {
            if (pending.clients.signal.aborted) return;
            pending.unable.add(client);
            this.route(); // another one may still answer
          },
        );
      }
      // Background work waits for whoever comes next; it has no caller waiting on a turn.
      const waiting = "turnId" in pending.scope ? pending.session.current?.first.from : undefined;
      if (!targets.length && waiting && !waiting.conn.isClosed) this.settle(pending, { outcome: { outcome: "cancelled" } });
    }
  }

  /** `turn`: the turn that asked is over or interrupted, and its requests are void. `all`: so is the backend binding. */
  cancel(session: LiveSession, which: "turn" | "all"): void {
    for (const pending of this.pending.filter((p) => p.session === session && (which === "all" || "turnId" in p.scope))) {
      this.settle(pending, { outcome: { outcome: "cancelled" } });
    }
  }

  private settle(pending: Pending, answer: PermissionResponse): void {
    const index = this.pending.indexOf(pending);
    if (index < 0) return;
    this.pending.splice(index, 1);
    pending.clients.abort();
    pending.answer.resolve(answer);
    this.hub.agentChanged(pending.session.agentId);
  }
}
