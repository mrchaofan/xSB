import { Accepted, ConversationArchive, ConversationEvent, Question, RpcError, failure, isTerminal, userVisibleUpdate } from "@xsb/protocol";
import type { AgentSpec, SessionUpdate } from "@xsb/protocol";
import { loadProjectConfig, updateProjectConfig } from "./config.ts";
import type { Hub } from "./hub.ts";
import { Paths } from "./paths.ts";
import type { LiveSession } from "./session.ts";
import { ops } from "./state.ts";
import { completed } from "./workflow-state.ts";

const WEEK = 7 * 24 * 60 * 60 * 1000;

function isMessage(update: SessionUpdate, session: LiveSession): boolean {
  const visible = userVisibleUpdate(update, session.supplementalInput);
  if (!visible) return false;
  return ["user_message", "user_message_chunk", "agent_message", "agent_message_chunk"].includes(visible.sessionUpdate) ||
    !!visible._meta?.[Accepted.key] || !!visible._meta?.[ConversationEvent.key] || !!visible._meta?.[Question.key];
}

/** The archive is a directory of main conversations. Its mutations only change the root agent's metadata. */
export class Archive {
  private hub: Hub;
  private timer?: NodeJS.Timeout;
  private lastBlocked = new Set<string>();
  private refreshPending = false;
  private messages = new WeakMap<LiveSession, { bytes: number; cutoff: number; latest?: number }>();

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

  root(agent?: AgentSpec): AgentSpec | undefined {
    if (!agent?.workflowOwner) return agent;
    const owner = this.hub.state.sessions.get(agent.workflowOwner);
    return owner && this.hub.state.agents.get(owner.agentId);
  }

  /** Cached for history subscriptions and frequent directory notifications. Mutations always recheck. */
  blockedHint(agentId: string): boolean { return this.lastBlocked.has(agentId); }

  /** One pass for a directory snapshot or sweep. The commit path reads live state anew. */
  blockedRoots(): Set<string> {
    const { state } = this.hub;
    const blocked = new Set<string>();
    const add = (agentId: string) => {
      const root = this.root(state.agents.get(agentId));
      if (root) blocked.add(root.id);
    };
    for (const session of this.hub.live.values()) {
      if (session.hasExecution || session.rec.openForms?.length || this.hub.permissions.waitingOn(session.agentId) ||
          this.hub.elicitations.waitingOn(session.agentId) || this.hub.urlElicitations.waitingOn(session.agentId)) add(session.agentId);
    }
    for (const flow of state.workflows.values()) {
      if (flow.active && !flow.paused && !completed(flow)) {
        const owner = state.sessions.get(flow.owner);
        if (owner) add(owner.agentId);
      }
    }
    for (const task of state.tasks.values()) {
      if (isTerminal(task.status)) continue;
      add(task.to.agentId);
      if (task.from) add(task.from.agentId);
    }
    for (const item of state.mail.values()) {
      // Passive inbox notifications wait for the next conversation by design.
      if (item.from.kind === "user" || item.pref !== "lazy") add(item.to.agentId);
    }
    return blocked;
  }

  /** Send parents' availability when their task, backend or request state changes, coalescing a burst of events. */
  refreshSoon(): void {
    if (this.refreshPending || this.hub.stopping) return;
    this.refreshPending = true;
    queueMicrotask(() => {
      this.refreshPending = false;
      if (this.hub.stopping) return;
      const blocked = this.blockedRoots();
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
    const root = this.root(this.hub.state.agents.get(session.agentId));
    if (root?.archivedAt && !root.deleted) this.write(root, false, Date.now());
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
    if (!agent?.conversation || agent.workflowOwner || agent.deleted) throw RpcError.notFound("main conversation");
    if (!!agent.archivedAt === archived) return agent;
    if (archived && this.blockedRoots().has(agentId)) throw failure("archive_busy");
    return this.write(agent, archived, Date.now());
  }

  private hasRecentMessage(session: LiveSession, cutoff: number): boolean {
    const file = Paths.transcript(session.agentId, session.id);
    const bytes = this.hub.state.store.bytes(file);
    const cached = this.messages.get(session);
    if (cached?.bytes === bytes) {
      if (cached.latest !== undefined) return cached.latest >= cutoff;
      if (cached.cutoff <= cutoff) return false;
    }
    let latest: number | undefined;
    for (const { record: { ts, update } } of this.hub.state.store.readBackwardEntries(file, bytes)) {
      const timestamp = Date.parse(ts);
      if (timestamp < cutoff) break;
      if (update && isMessage(update, session)) { latest = timestamp; break; }
    }
    this.messages.set(session, { bytes, cutoff, latest });
    return latest !== undefined;
  }

  sweep(at = Date.now()): { autoArchive: boolean } {
    const autoArchive = loadProjectConfig(this.hub.paths).autoArchive ?? true;
    if (!autoArchive || this.hub.stopping) return { autoArchive };
    const cutoff = at - WEEK;
    const candidates = new Map<string, AgentSpec>();
    for (const agent of this.hub.state.agents.values()) {
      if (agent.conversation && !agent.workflowOwner && !agent.deleted && !agent.archivedAt &&
          Date.parse(agent.createdAt) < cutoff && (!agent.restoredAt || Date.parse(agent.restoredAt) < cutoff)) {
        candidates.set(agent.id, agent);
      }
    }
    if (!candidates.size) return { autoArchive };
    const blocked = this.blockedRoots();
    for (const id of blocked) candidates.delete(id);
    for (const session of this.hub.live.values()) {
      const root = this.root(this.hub.state.agents.get(session.agentId));
      if (!root || !candidates.has(root.id)) continue;
      // Existing transcripts are the authoritative clock. Opening history, renaming, and changing settings add no time.
      if (Date.parse(session.rec.createdAt) >= cutoff || this.hasRecentMessage(session, cutoff)) candidates.delete(root.id);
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
