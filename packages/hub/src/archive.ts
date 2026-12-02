import { ConversationArchive, RpcError, failure, isTerminal } from "@xsb/protocol";
import type { AgentSpec } from "@xsb/protocol";
import { projectConfig, updateProjectConfig } from "./config.ts";
import type { Hub } from "./hub.ts";
import type { LiveSession } from "./session.ts";
import { PROJECT } from "./state.ts";

const WEEK = 7 * 24 * 60 * 60 * 1000;

/** The archive is a directory of main conversations. Its mutations only change the agent's metadata. */
export class Archive {
  private hub: Hub;
  private timer?: NodeJS.Timeout;
  private lastBlocked = new Set<string>();
  private refreshPending = false;

  constructor(hub: Hub) { this.hub = hub; }

  start(): void {
    const check = () => {
      try { this.sweep(); } catch (error) { this.hub.log(`archive check failed: ${error}`); }
    };
    check();
    this.timer = setInterval(check, 60_000).unref();
  }

  close(): void { clearInterval(this.timer); }

  setPreference(autoArchive: boolean): { autoArchive: boolean } {
    updateProjectConfig(this.hub.paths, config => ({ ...config, autoArchive }));
    this.hub.broadcast(ConversationArchive.changed, { autoArchive });
    return this.sweep();
  }

  /** Cached for history subscriptions and frequent directory notifications. Mutations always recheck. */
  blockedHint(agentId: string): boolean { return this.lastBlocked.has(agentId); }

  /** One pass for a directory snapshot or sweep. The commit path reads live state anew. */
  blockedAgents(): Set<string> {
    const { state, live, requests } = this.hub;
    const busy = [
      ...[...live.values()].filter((s) => s.hasExecution || requests.waitingOn(s.agentId)).map((s) => s.agentId),
      ...[...state.tasks.values()].filter((t) => !isTerminal(t.status)).map((t) => t.to.agentId),
      ...[...state.mail.values()].map((m) => m.to.agentId),
    ];
    return new Set(busy.filter((id) => state.agent(id)));
  }

  /** Tell clients of changed archive availability, once per burst of events. */
  refreshSoon(): void {
    if (this.refreshPending || this.hub.stopping) return;
    this.refreshPending = true;
    queueMicrotask(() => {
      this.refreshPending = false;
      if (this.hub.stopping) return;
      const blocked = this.blockedAgents();
      const previous = this.lastBlocked;
      this.lastBlocked = blocked;
      for (const id of new Set([...blocked, ...previous])) {
        const agent = this.hub.state.agent(id);
        if (!agent || agent.deleted) continue;
        if (blocked.has(id) && agent.archivedAt) this.write(agent, false, Date.now());
        else if (blocked.has(id) !== previous.has(id)) this.hub.agentChanged(id, blocked);
      }
    });
  }

  /** A real prompt accepted for an archived conversation makes it visible, even when the turn finishes immediately. */
  newInput(session: LiveSession): void {
    const agent = this.hub.state.agent(session.agentId);
    if (agent?.archivedAt && !agent.deleted) this.write(agent, false, Date.now());
  }

  private write(agent: AgentSpec, archived: boolean, at: number): AgentSpec {
    this.hub.state.commit(PROJECT, [{ type: archived ? "xsb.agent.archived" : "xsb.agent.restored", data: { agentId: agent.id, at: new Date(at).toISOString() } }]);
    this.hub.state.afterCommit(() => this.hub.agentChanged(agent.id));
    return this.hub.state.agent(agent.id)!;
  }

  update(agentId: string, archived: boolean): AgentSpec {
    const agent = this.hub.state.agent(agentId);
    if (!agent?.conversation || agent.deleted) throw RpcError.notFound("main conversation");
    if (!!agent.archivedAt === archived) return agent;
    if (archived && this.blockedAgents().has(agentId)) throw failure("archive_busy");
    return this.write(agent, archived, Date.now());
  }

  sweep(at = Date.now()): { autoArchive: boolean } {
    const autoArchive = projectConfig(this.hub.paths).autoArchive ?? true;
    if (!autoArchive || this.hub.stopping || this.hub.readOnly) return { autoArchive };
    const cutoff = at - WEEK;
    const candidates = new Map([...this.hub.state.agents.values()].filter((agent) => agent.conversation && !agent.deleted && !agent.archivedAt &&
      Date.parse(agent.createdAt) < cutoff && (!agent.restoredAt || Date.parse(agent.restoredAt) < cutoff)).map((agent) => [agent.id, agent]));
    if (!candidates.size) return { autoArchive };
    const blocked = this.blockedAgents();
    for (const id of blocked) candidates.delete(id);
    for (const session of this.hub.live.values()) {
      if (!candidates.has(session.agentId)) continue;
      // The conversation's own messages are the clock.
      const { createdAt, lastMessageAt } = session.rec;
      if (Date.parse(createdAt) >= cutoff || Date.parse(lastMessageAt ?? "") >= cutoff) candidates.delete(session.agentId);
    }
    // No await between the eligibility snapshot and the membership commit.
    if (candidates.size) {
      const archivedAt = new Date(at).toISOString();
      this.hub.state.commit(PROJECT, [...candidates.keys()].map(agentId => ({ type: "xsb.agent.archived", data: { agentId, at: archivedAt } })));
      for (const id of candidates.keys()) this.hub.agentChanged(id, blocked);
    }
    return { autoArchive };
  }
}
