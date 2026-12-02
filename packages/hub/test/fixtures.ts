/** What tests set up in a hub's streams by hand, and read back from them. */
import fs from "node:fs";
import path from "node:path";
import type { Addr } from "@xsb/protocol";
import { replay } from "../src/history.ts";
import type { LiveSession } from "../src/session.ts";
import { PROJECT, State, sessionStream } from "../src/state.ts";

/** An agent with one main session, as the hub would have made it. */
export function register(state: State, to: Addr, workspace: string, backend = "mock"): void {
  state.atomic(() => {
    state.commit(sessionStream(to.sessionId), [{ type: "xsb.session.started", data: { agentId: to.agentId, main: true } }]);
    state.commit(PROJECT, [
      { type: "xsb.agent.created", data: { agent: { id: to.agentId, name: to.agentId, description: "", backend, workspace, createdAt: "" } } },
      { type: "xsb.session.created", data: { sessionId: to.sessionId, agentId: to.agentId, main: true } },
    ]);
  });
}

/** A session's conversation as clients are shown it, oldest first. */
export const records = (state: State, sessionId: string): { update: any }[] => [...replay(state, sessionId)].map(update => ({ update }));

/** The session is bound to the backend session `backendSessionId`; `fresh`: a new one, given nothing yet. */
export function bind(session: LiveSession, backendSessionId: string, fresh = false): void {
  const agent = session.hub.agent(session.agentId);
  session.note("xsb.backend.bound", { backendSessionId, backend: agent.backend, workspace: agent.workspace, resumed: !fresh });
}

/** From now on the power fails mid-write: half of the commit's line reaches the disk, and the write throws. */
export function tear(state: State, message: string): void {
  const streams = state.streams as any;
  streams.append = (stream: string, events: unknown[]) => {
    const line = JSON.stringify({ seq: streams.seq(stream) + 1, ts: new Date().toISOString(), events });
    fs.appendFileSync(path.join(streams.root, `${stream}.jsonl`), line.slice(0, line.length >> 1));
    throw new Error(message);
  };
}
