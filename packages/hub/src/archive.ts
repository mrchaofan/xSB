import { Accepted, ConversationArchive, ConversationEvent, Question, RpcError, failure, isTerminal, userVisibleUpdate } from "@xsb/protocol";
import type { AgentSpec, SessionUpdate } from "@xsb/protocol";
import { projectConfig, updateProjectConfig } from "./config.ts";
import type { Hub } from "./hub.ts";
import type { LiveSession } from "./session.ts";
import type { Fold } from "./transcript.ts";
import { ops } from "./state.ts";

const WEEK = 7 * 24 * 60 * 60 * 1000;

/** When the conversation last had a message. Opening history, renaming, and changing settings add no time. */
const LAST_MESSAGE: Fold<{ at?: number }> = {
  init: () => ({}),
  step(last, { ts, update }) { if (update && isMessage(update)) last.at = Date.parse(ts); },
};

function isMessage(update: SessionUpdate): boolean {
  const visible = userVisibleUpdate(update);
  if (!visible) return false;
  return ["user_message", "user_message_chunk", "agent_message", "agent_message_chunk"].includes(visible.sessionUpdate) ||
    !!visible._meta?.[Accepted.key] || !!visible._meta?.[ConversationEvent.key] || !!visible._meta?.[Question.key];
}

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
    this.timer = setInterval(check, 60_000);
    this.timer.unref();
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
    const { state } = this.hub;
    const blocked = new Set<string>();
    const add = (agentId: string) => { if (state.agents.has(agentId)) blocked.add(agentId); };
    for (const session of this.hub.live.values()) {
      if (session.hasExecution || this.hub.requests.waitingOn(session.agentId)) add(session.agentId);
    }
    for (const task of state.tasks.values()) {
      if (isTerminal(task.status)) continue;
      add(task.to.agentId);
    }
    for (const item of state.mail.values()) add(item.to.agentId);
    return blocked;
  }

  /** Send conversations' archive availability when their task, backend or request state changes, coalescing a burst of events. */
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
        const agent = this.hub.state.agents.get(id);
        if (!agent || agent.deleted) continue;
        if (blocked.has(id) && agent.archivedAt) this.write(agent, false, Date.now());
        else if (blocked.has(id) !== previous.has(id)) this.hub.agentChanged(id, blocked);
      }
    });
  }

  /** A real prompt accepted for an archived conversation makes it visible, even when the turn finishes immediately. */
  newInput(session: LiveSession): void {
    const agent = this.hub.state.agents.get(session.agentId);
    if (agent?.archivedAt && !agent.deleted) this.write(agent, false, Date.now());
  }

  private write(agent: AgentSpec, archived: boolean, at: number): AgentSpec {
    const date = new Date(at).toISOString();
    const next = archived ? { ...agent, archivedAt: date } : { ...agent, archivedAt: undefined, restoredAt: date };
    this.hub.state.commit([ops.putAgent(next)]);
    this.hub.state.afterCommit(() => this.hub.agentChanged(agent.id));
    return next;
  }

  update(agentId: string, archived: boolean): AgentSpec {
    const agent = this.hub.state.agents.get(agentId);
    if (!agent?.conversation || agent.deleted) throw RpcError.notFound("main conversation");
    if (!!agent.archivedAt === archived) return agent;
    if (archived && this.blockedAgents().has(agentId)) throw failure("archive_busy");
    return this.write(agent, archived, Date.now());
  }

  sweep(at = Date.now()): { autoArchive: boolean } {
    const autoArchive = projectConfig(this.hub.paths).autoArchive ?? true;
    if (!autoArchive || this.hub.stopping) return { autoArchive };
    const cutoff = at - WEEK;
    const candidates = new Map<string, AgentSpec>();
    for (const agent of this.hub.state.agents.values()) {
      if (agent.conversation && !agent.deleted && !agent.archivedAt &&
          Date.parse(agent.createdAt) < cutoff && (!agent.restoredAt || Date.parse(agent.restoredAt) < cutoff)) {
        candidates.set(agent.id, agent);
      }
    }
    if (!candidates.size) return { autoArchive };
    const blocked = this.blockedAgents();
    for (const id of blocked) candidates.delete(id);
    for (const session of this.hub.live.values()) {
      if (!candidates.has(session.agentId)) continue;
      // Existing transcripts are the authoritative clock.
      if (Date.parse(session.rec.createdAt) >= cutoff || (session.transcript.fold(LAST_MESSAGE).at ?? -Infinity) >= cutoff) candidates.delete(session.agentId);
    }
    // No await between the eligibility snapshot and the membership commit.
    if (candidates.size) {
      const archivedAt = new Date(at).toISOString();
      this.hub.state.commit([...candidates.values()].map(agent => ops.putAgent({ ...agent, archivedAt })));
      for (const id of candidates.keys()) this.hub.agentChanged(id, blocked);
    }
    return { autoArchive };
  }
}
