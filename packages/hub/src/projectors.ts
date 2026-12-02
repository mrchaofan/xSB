/**
 * The hub's bookkeeping, folded from the streams: the project's agents and sessions, and of each session its record,
 * tasks, inbox and ledger. The event types and their data are listed in docs/STORAGE.md (appendix); a projector
 * reads what it knows of an event and leaves the rest, so later fields and types pass by.
 */
import type { AgentSpec, BackendRun, LedgerEntry, Task } from "@xsb/protocol";
import { isMarkdownPlan } from "@xsb/protocol";
import type { At, Projector } from "@xsb/store";
import type { PathRef } from "./paths.ts";
import type { MailItem, SessionRec } from "./state.ts";
import { sessionOf } from "./state.ts";
import { isMessage, updateOf } from "./transcript.ts";

/** An agent as the project stream has it: its workspace relative to the project, so that the project can move. */
type StoredAgent = Omit<AgentSpec, "workspace"> & { workspace: PathRef };
/** A session as the project knows it; the user's title for it is the project's word. */
type Registered = { agentId: string; main: boolean; title?: string };

const object = (value: unknown): value is Record<string, any> => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;

export const AGENTS: Projector<{ agents: Record<string, StoredAgent> }> = {
  name: "agents",
  version: 1,
  types: ["xsb.agent."],
  init: () => ({ agents: {} }),
  apply({ agents }, { type, data }) {
    if (!object(data)) return;
    if (type === "xsb.agent.created") {
      if (object(data.agent) && text(data.agent.id)) agents[data.agent.id] = data.agent as StoredAgent;
      return;
    }
    const agent = text(data.agentId) ? agents[data.agentId] : undefined;
    if (!agent) return;
    switch (type) {
      case "xsb.agent.changed":
        if (data.avatar === null) delete agent.avatar;
        else if (text(data.avatar)) agent.avatar = data.avatar;
        if (text(data.backend)) agent.backend = data.backend;
        return;
      case "xsb.agent.archived": agent.archivedAt = data.at; return;
      case "xsb.agent.restored": delete agent.archivedAt; agent.restoredAt = data.at; return;
      case "xsb.agent.deleted": agent.deleted = data.at; return;
      case "xsb.agent.purged": delete agents[data.agentId]; return;
    }
  },
};

export const SESSIONS: Projector<{ sessions: Record<string, Registered> }> = {
  name: "sessions",
  version: 1,
  types: ["xsb.session."],
  init: () => ({ sessions: {} }),
  apply({ sessions }, { type, data }) {
    if (!object(data) || !text(data.sessionId)) return;
    switch (type) {
      case "xsb.session.created":
        if (text(data.agentId)) sessions[data.sessionId] = { agentId: data.agentId, main: data.main === true, ...(text(data.title) && { title: data.title }) };
        return;
      case "xsb.session.renamed":
        if (sessions[data.sessionId] && text(data.title)) sessions[data.sessionId].title = data.title;
        return;
      case "xsb.session.deleted": delete sessions[data.sessionId]; return;
    }
  },
};

/** The session's record, without what the project says of it (its user title: `State.session`). */
export type SessionState = { rec?: Omit<SessionRec, "titleEdited"> };

/** Every field of `SessionRec` is set here, by the event that says it, or computed from what the events say. */
export const SESSION: Projector<SessionState> = {
  name: "session",
  version: 3,
  types: [""],
  init: () => ({}),
  apply(state, event, at) {
    const { type, data } = event as { type: string; data: any };
    if (type === "xsb.session.started" && object(data) && text(data.agentId)) {
      state.rec = { id: sessionOf(at.stream)!, agentId: data.agentId, main: data.main === true, conversed: false, openForms: [], createdAt: at.ts, updatedAt: at.ts,
        ...(Array.isArray(data.clientMcp) && { clientMcp: data.clientMcp }), ...(object(data.migratedFrom) && { migratedFrom: data.migratedFrom as SessionRec["migratedFrom"] }) };
      return;
    }
    const rec = state.rec;
    if (!rec || !object(data)) return;
    rec.updatedAt = at.ts;
    const update = updateOf(event);
    if (update && isMessage(update)) rec.lastMessageAt = at.ts;
    switch (type) {
      case "acp.update":
        if (update?.sessionUpdate === "plan_update" && text(update.plan?.planId) && !isMarkdownPlan(update)) rec.plans = { ...rec.plans, [update.plan.planId]: update.plan };
        if (update?.sessionUpdate === "plan_removed" && text(update.planId)) dropPlan(rec, update.planId);
        return;
      case "xsb.plan.dropped": dropPlan(rec, data.planId); return;
      case "xsb.title.set": if (text(data.title)) rec.title = data.title; return;
      case "xsb.input.accepted": rec.promptedAt = at.ts; return;
      case "xsb.ledger.marked":
        if (object(data.entry) && data.entry.offered) { rec.conversed = true; delete rec.backendFresh; }
        return;
      case "xsb.turn.ended": if (!data.failure) delete rec.contextRecovery; return;
      case "xsb.turn.executed": if (text(data.messageId)) rec.contextExecution = { messageId: data.messageId }; return;
      case "xsb.backend.bound":
        rec.backendSessionId = data.backendSessionId;
        rec.backendWorkspace = data.workspace;
        if (data.resumed) return;
        rec.backendFresh = true;
        rec.contextEpoch = (rec.contextEpoch ?? 0) + 1;
        for (const key of ["renew", "compact", "used", "contextSize", "completedCompactions"] as const) delete rec[key];
        return;
      case "xsb.backend.released":
        for (const key of ["backendSessionId", "backendFresh", "used", "contextSize", "compact"] as const) delete rec[key];
        if (data.renew === true || data.renew === "stopped" || data.renew === "project_moved") rec.renew = data.renew;
        return;
      case "xsb.usage.reported":
        if (typeof data.used === "number") rec.used = data.used;
        if (typeof data.size === "number") rec.contextSize = data.size;
        return;
      case "xsb.context.boundary": {
        const kind = data.boundary?.kind;
        if (kind === "compacted") {
          delete rec.used;
          delete rec.compact;
          const epoch = rec.contextEpoch ?? 0;
          const ids = rec.completedCompactions?.epoch === epoch ? rec.completedCompactions.ids : [];
          if (text(data.compactionId)) rec.completedCompactions = { epoch, ids: [...ids, data.compactionId] };
        }
        if (kind === "cleared") for (const key of ["renew", "completedCompactions", "contextRecovery", "contextExecution", "migrationPending"] as const) delete rec[key];
        if (kind === "cleared" || kind === "not_restored") for (const key of ["contextCheckpoint", "contextHandoffPending", "migratedFrom"] as const) delete rec[key];
        return;
      }
      case "xsb.context.handoff":
        if (!text(data.ref)) return;
        if (data.kind === "migration" || (rec.migratedFrom && !rec.contextCheckpoint)) rec.migrationPending = data.ref;
        else rec.contextHandoffPending = data.ref;
        rec.contextCheckpoint = data.ref;
        return;
      case "xsb.context.handoff_given":
        if (!data.ref && !rec.contextHandoffPending) delete rec.migrationPending;
        delete rec.contextHandoffPending;
        return;
      case "xsb.context.handoff_completed":
        if (rec.migrationPending === data.ref) delete rec.migrationPending;
        return;
      case "xsb.context.compact_due": rec.compact = true; return;
      case "xsb.context.recovering":
        if (text(data.messageId)) rec.contextRecovery = { messageId: data.messageId, attempts: Number(data.attempts) || 0 };
        if (typeof data.renewAt === "number") rec.contextRenewAt = data.renewAt;
        return;
      case "xsb.config.selected":
        if (object(data.selected) && Object.keys(data.selected).length) rec.selectedConfig = data.selected;
        else delete rec.selectedConfig;
        if (object(data.model)) {
          delete rec.contextRenewAt;
          if (typeof data.model.used === "number") rec.used = data.model.used; else delete rec.used;
          if (typeof data.model.size === "number") rec.contextSize = data.model.size; else delete rec.contextSize;
        }
        return;
      case "xsb.form.opened":
      case "xsb.form.closed": {
        const question = data.question;
        if (!object(question) || !text(question.id)) return;
        rec.openForms = [...rec.openForms.filter(form => form.id !== question.id), ...(type === "xsb.form.opened" ? [question as SessionRec["openForms"][number]] : [])];
        return;
      }
    }
  },
};

function dropPlan(rec: NonNullable<SessionState["rec"]>, planId: unknown): void {
  if (!text(planId) || !rec.plans || !Object.hasOwn(rec.plans, planId)) return;
  const { [planId]: _, ...plans } = rec.plans;
  if (Object.keys(plans).length) rec.plans = plans;
  else delete rec.plans;
}

export const TASKS: Projector<{ tasks: Record<string, Task> }> = {
  name: "tasks",
  version: 1,
  types: ["xsb.task."],
  init: () => ({ tasks: {} }),
  apply({ tasks }, { type, data }) {
    if (!object(data)) return;
    if (type === "xsb.task.created") {
      if (object(data.task) && text(data.task.id)) tasks[data.task.id] = data.task as Task;
      return;
    }
    const task = text(data.taskId) ? tasks[data.taskId] : undefined;
    if (!task) return;
    if (type === "xsb.task.started") Object.assign(task, { status: "running", updatedAt: data.at });
    if (type === "xsb.task.ended") Object.assign(task, { status: data.status, result: data.result, ended: { reason: data.reason, stopper: data.stopper }, updatedAt: data.at });
  },
};

/** The user's messages not yet used up, in arrival order. */
export const INBOX: Projector<{ items: MailItem[] }> = {
  name: "inbox",
  version: 1,
  types: ["xsb.inbox."],
  init: () => ({ items: [] }),
  apply(state, { type, data }) {
    if (!object(data)) return;
    if (type === "xsb.inbox.added" && object(data.item) && text(data.item.id) && !state.items.some(item => item.id === data.item.id)) state.items.push(data.item as MailItem);
    if (type === "xsb.inbox.removed" && Array.isArray(data.messageIds)) {
      const gone = new Set(data.messageIds);
      state.items = state.items.filter(item => !gone.has(item.id));
    }
  },
};

/** What became of each message, by id: its last mark. */
export const LEDGER: Projector<{ entries: Record<string, LedgerEntry> }> = {
  name: "ledger",
  version: 1,
  types: ["xsb.ledger."],
  init: () => ({ entries: {} }),
  apply({ entries }, { type, data }) {
    if (type === "xsb.ledger.marked" && object(data) && object(data.entry) && text(data.entry.messageId)) entries[data.entry.messageId] = data.entry as LedgerEntry;
  },
};

type Execution = { turnId?: string; run?: BackendRun; pending: LedgerEntry[] };

export const EXECUTION: Projector<Execution> = {
  name: "execution", version: 1, types: ["xsb.turn.", "xsb.run.", "xsb.ledger.marked"],
  init: () => ({ pending: [] }),
  apply(state, { type, data }) {
    if (!object(data)) return;
    if (type === "xsb.ledger.marked" && object(data.entry) && text(data.entry.messageId)) {
      const entry = data.entry as LedgerEntry;
      state.pending = state.pending.filter(prior => prior.messageId !== entry.messageId);
      if (entry.state === "submitted" && entry.offered) state.pending.push(entry);
    }
    if (type === "xsb.turn.started" && text(data.turnId)) state.turnId = data.turnId;
    if ((type === "xsb.turn.ended" || type === "xsb.turn.interrupted") && state.turnId === data.turnId) delete state.turnId;
    const run = data.run;
    if (!object(run) || !text(run.id) || !(run.turnId === null || text(run.turnId))) return;
    if (type === "xsb.run.started" || (type === "xsb.run.claimed" && run.id === state.run?.id)) state.run = { id: run.id, turnId: run.turnId };
    if ((type === "xsb.run.ended" || type === "xsb.run.interrupted") && state.run?.id === run.id) delete state.run;
  },
};

/** Inside a transaction these reflect its own events already: the kernel decides on what it has just done. */
export const BOOKKEEPING: Projector<any>[] = [AGENTS, SESSIONS, SESSION, TASKS, INBOX, LEDGER, EXECUTION];
