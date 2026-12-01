/**
 * Hub state: a fold over the event logs.
 *
 * `apply` is the only code that changes state. Loading replays every record
 * through it; a live change is `commit(ops)`, which writes the records (under
 * the WAL when there are several) and then applies the same records. What is
 * in memory is therefore always what a restart would rebuild.
 */
import type { Addr, AgentSpec, ContentBlock, McpServer, LedgerEntry, Origin, Plan, Question, Task } from "@xsb/protocol";
import type { Op, Record_, Store } from "@xsb/store";
import { Paths } from "./paths.ts";
import path from "node:path";

export type SessionRec = {
  id: string;
  agentId: string;
  /** The user renamed this conversation; backend-generated titles no longer replace it. */
  titleEdited?: boolean;
  /** The backend's own session id, once one exists. */
  backendSessionId?: string;
  /** Physical cwd of the saved backend binding; a relocation must never resume its old paths. */
  backendWorkspace?: string;
  /**
   * The backend session has been given nothing yet (a new conversation's, opened for its settings, or one just
   * renewed). A backend may keep no such session (codex writes one at its first prompt), so failing to resume it loses
   * nothing to hand over.
   */
  backendFresh?: boolean;
  /**
   * The conversation has records: something was given to its model. Until then its backend changes in place; from
   * then on switching moves it to a new conversation (`Agents.migrate`). Never unset: clearing the context keeps them.
   * New conversations start with `false`; only records written before it existed lack it.
   */
  conversed?: boolean;
  /**
   * The agent's conversation: the one session the user and xsb talk to it in, and the one it does all
   * its work in, one turn at a time. One per agent. Other sessions are a client's own (`session/new`).
   */
  main: boolean;
  /** The backend the backend session belongs to: one of another backend cannot be restored in this one. */
  backend?: string;
  /**
   * The conversation grew past `limits.sessionTokens`: its next turn starts a new backend session, handed the
   * conversation so far (session.ts, `renewed`). The session stays the same.
   */
  renew?: boolean | "stopped" | "isolated" | "project_moved";
  /**
   * The conversation grew past its limit: before its next input the backend compacts it natively in the same backend
   * session (`/compact`); only if that fails does it go on in a new backend session with a handoff (session.ts, `recover`).
   */
  compact?: boolean;
  /** How much of the backend's context window the conversation used at the end of its last turn, in tokens. */
  used?: number;
  /** Backend window and conservative renewal point, scoped to this conversation/backend. */
  contextSize?: number;
  contextRenewAt?: number;
  contextEpoch?: number;
  /** Native completions already applied in this backend context, including across a resume. */
  completedCompactions?: { epoch: number; ids: string[] };
  /** Historical MCP question ID, cleared on startup after upgrade. */
  question?: string;
  /** The plans the backend session shows now (`plan_update`), by planId, in the order they first came. */
  plans?: Record<string, Plan>;
  /** Native ACP forms whose RPCs must be closed in history after a crash. Absent on pre-index sessions. */
  openForms?: Question[];
  /** Written before replacing a refused backend. Unacknowledged mail supplies the durable input. */
  contextRecovery?: { messageId: string; attempts: number };
  /** Successful user-selected ACP options survive a context renewal on the same backend. */
  clientMcp?: McpServer[];
  selectedConfig?: Record<string, string>;
  /** Immutable handoff checkpoint. New checkpoints reference prior epochs instead of reloading all history. */
  contextCheckpoint?: string;
  /** Resend the quoted handoff on resume until the new backend confirms its first input. */
  contextHandoffPending?: string;
  /**
   * The user's messages that failed to get to the model (not stopped): given in front of the user's next message until
   * one is in the conversation (session.ts, `owe`). Their content is in the agent's context folder, `owed-<id>.json`.
   */
  owed?: string[];
  /** The latest owed messages that did get to the model with a later one: a resend of them is refused. */
  redelivered?: string[];
  /**
   * This conversation continues another, moved here when the user switched backends (`Agents.migrate`): its record,
   * frozen at the move, is the workspace snapshot identified by this agent and `ref`.
   * `pending` is false once a prompt carrying the file path is inserted. Older sessions may have received
   * only the original tool-based notice, leaving this flag absent.
   */
  migratedFrom?: { agentId: string; sessionId: string; title: string; backend: string; ref: string; pending?: boolean };
  /** An interrupted input with observed execution must not be blindly replayed after a hub restart. */
  contextExecution?: { messageId: string };
  title?: string;
  /** When the user last sent this conversation a message: the sidebar lists a workspace's conversations by it. */
  promptedAt?: string;
  createdAt: string;
  updatedAt: string;
};

/** Whether the conversation has records. Records written before `conversed` existed: a backend session given input. */
export const conversed = (rec: SessionRec): boolean => rec.conversed ?? (!!rec.contextEpoch && !rec.backendFresh);

export type MailItem = {
  id: string;
  to: Addr;
  from: Origin;
  /** What the user said: the first of a task of theirs (`task`), or more on it (`message`). */
  kind: "message" | "task";
  /** Its task. */
  taskId?: string;
  /** What the user said, as they said it. */
  prompt?: ContentBlock[];
  ts: string;
};


export const F = {
  agents: "conversations/agents.jsonl",
  sessions: "conversations/sessions.jsonl",
  tasks: "conversations/tasks.jsonl",
  mailbox: "conversations/mailbox.jsonl",
  ledger: "conversations/ledger.jsonl",
} as const;

export const ops = {
  putAgent: (agent: AgentSpec): Op => ({ file: F.agents, rec: { op: "put", agent } }),
  removeAgent: (id: string): Op => ({ file: F.agents, rec: { op: "remove", id } }),
  putSession: (session: SessionRec): Op => ({ file: F.sessions, rec: { op: "put", session } }),
  putTask: (task: Task): Op => ({ file: F.tasks, rec: { op: "put", task } }),
  enqueue: (item: MailItem): Op => ({ file: F.mailbox, rec: { op: "enqueue", item } }),
  ack: (id: string): Op => ({ file: F.mailbox, rec: { op: "ack", id } }),
  mark: (entry: LedgerEntry): Op => ({ file: F.ledger, rec: { op: "mark", entry } }),
};

export class State {
  readonly store: Store;
  agents = new Map<string, AgentSpec>();
  sessions = new Map<string, SessionRec>();
  tasks = new Map<string, Task>();
  /** Mail not yet acknowledged, in arrival order: the inboxes of all sessions. */
  mail = new Map<string, MailItem>();
  /** Message id -> what became of it, last word (ext.ts, `LedgerState`). */
  ledger = new Map<string, LedgerEntry>();
  private transaction?: { operations: Op[]; stored: Op[]; effects: (() => void)[]; rollback: (() => void)[] };
  private writtenBytes = 0;
  private paths?: Paths;
  private loading = false;
  onMaintenanceNeeded?: () => void;

  private tables() {
    return { agents: this.agents, sessions: this.sessions, tasks: this.tasks, mail: this.mail, ledger: this.ledger, mainIds: this.mainIds };
  }

  /** Plan against isolated tables, commit once, and run effects only after publishing the committed state. */
  atomic<T>(action: () => T): T {
    if (this.transaction) return action();
    const original = this.tables();
    Object.assign(this, structuredClone(original));
    const transaction = this.transaction = { operations: [] as Op[], stored: [] as Op[], effects: [] as (() => void)[], rollback: [] as (() => void)[] };
    let result: T;
    try {
      result = action();
      this.store.tx(transaction.stored);
    } catch (error) {
      Object.assign(this, original);
      this.transaction = undefined;
      for (const undo of transaction.rollback.reverse()) undo();
      throw error;
    }
    Object.assign(this, original);
    this.transaction = undefined;
    for (const op of transaction.operations) this.apply(op.file, op.rec);
    this.account(transaction.stored);
    for (const effect of transaction.effects) effect();
    return result;
  }

  afterCommit(effect: () => void, rollback?: () => void): void {
    if (this.transaction) {
      this.transaction.effects.push(effect);
      if (rollback) this.transaction.rollback.push(rollback);
    }
    else effect();
  }

  private account(list: Op[]): void {
    this.writtenBytes += list.reduce((sum, op) => sum + Buffer.byteLength(JSON.stringify(op.rec)), 0);
    if (this.writtenBytes > 64 * 1024 * 1024) this.onMaintenanceNeeded?.();
  }

  compact(): void {
    if (this.transaction) throw new Error("Cannot compact an uncommitted state");
    const logs: Record<string, Record_[]> = {
      [F.agents]: [...this.agents.values()].map(agent => ({ op: "put", agent })),
      [F.sessions]: [...this.sessions.values()].map(session => ({ op: "put", session })),
      [F.tasks]: [...this.tasks.values()].map(task => ({ op: "put", task })),
      [F.mailbox]: [...this.mail.values()].map(item => ({ op: "enqueue", item })),
      [F.ledger]: [...this.ledger.values()].map(entry => ({ op: "mark", entry })),
    };
    for (const [file, recs] of Object.entries(logs)) logs[file] = recs.map(rec => this.persisted({ file, rec }).rec);
    this.store.compact(logs);
    this.writtenBytes = 0;
  }

  /** Publish the one-time form index in a single sessions snapshot before the Hub accepts clients. */
  indexOpenForms(forms: Map<string, Question[]>): void {
    if (this.transaction) throw new Error("Cannot migrate sessions during a transaction");
    const records = [...this.sessions.values()].map(session => {
      const openForms = forms.get(session.id);
      return ops.putSession(openForms ? { ...session, openForms } : session).rec;
    });
    this.store.compact({ [F.sessions]: records });
    for (const record of records) this.apply(F.sessions, record);
  }

  constructor(store: Store, paths?: Paths) {
    this.store = store;
    const root = store.filePath("");
    this.paths = paths ?? (path.basename(root) === ".xsb2" ? new Paths(path.dirname(root)) : undefined);
  }

  load(): void {
    this.loading = true;
    try {
      this.store.recover();
      for (const file of [F.agents, F.sessions, F.tasks, F.mailbox, F.ledger]) {
        for (const rec of this.store.read(file)) this.apply(file, rec);
      }
      // Records of what was dropped would be read again on every start: rewrite the logs without them.
      if (this.dropLegacyRecords()) this.compact();
      this.writtenBytes = Object.values(F).reduce((sum, file) => sum + this.store.deltaBytes(file), 0);
    } finally { this.loading = false; }
  }

  /**
   * Projects from before agents could hand work to each other were removed keep the workflow's task agents, the tasks
   * agents dispatched (and the jobs they ran), and the mail between them. They are left out of the state: their records
   * go with the next compaction, their files with the project.
   */
  private dropLegacyRecords(): boolean {
    const before = this.agents.size + this.tasks.size + this.mail.size;
    const legacy = (value: object, ...keys: string[]) => keys.some(key => Object.hasOwn(value, key));
    const agents = new Set([...this.agents.values()].filter(a => legacy(a, "workflowOwner")).map(a => a.id));
    for (const id of agents) this.agents.delete(id);
    for (const [id, session] of this.sessions) if (agents.has(session.agentId)) {
      this.sessions.delete(id);
      this.mainIds.delete(session.agentId);
    }
    for (const [id, task] of this.tasks) if (task.initiator?.kind !== "user" || agents.has(task.to.agentId)) this.tasks.delete(id);
    for (const [id, item] of this.mail)
      if (agents.has(item.to.agentId) || item.from.kind !== "user" || (item.kind !== "message" && item.kind !== "task")) this.mail.delete(id);
    return this.agents.size + this.tasks.size + this.mail.size < before;
  }

  /**
   * Forget agents for good (a deleted conversation, cleaned up): their agents, sessions and notes. Compact the
   * remaining records. Tasks, mail and ledger entries stay.
   */
  forget(agentIds: Set<string>): void {
    const original = this.tables();
    Object.assign(this, structuredClone(original));
    try {
      const sessions = new Set([...this.sessions.values()].filter((s) => agentIds.has(s.agentId)).map((s) => s.id));
      for (const id of agentIds) {
        this.agents.delete(id);
        this.mainIds.delete(id);
      }
      for (const id of sessions) this.sessions.delete(id);
      this.compact();
    } catch (error) { Object.assign(this, original); throw error; }
  }

  commit(list: Op[]): void {
    const stored: Op[] = [];
    if (this.transaction) {
      for (const op of list) {
        this.transaction.operations.push(op);
        this.transaction.stored.push(this.persisted(op));
        this.apply(op.file, op.rec);
      }
    } else {
      stored.push(...list.map(op => this.persisted(op)));
      this.store.tx(stored);
      for (const op of list) this.apply(op.file, op.rec);
    }
    if (!this.transaction) this.account(stored);
  }

  private persisted(op: Op): Op {
    if (!this.paths) return op;
    if (op.file === F.agents && op.rec.agent) return { ...op, rec: { ...op.rec, agent: { ...op.rec.agent, workspace: this.paths.reference(op.rec.agent.workspace) } } };
    return op;
  }

  private apply(file: string, rec: Record_): void {
    switch (file) {
      case F.agents:
        if (rec.op === "put") this.agents.set(rec.agent.id, this.paths && (this.loading || typeof rec.agent.workspace !== "string") ? { ...rec.agent, workspace: this.paths.resolveStored(rec.agent.workspace) } : rec.agent);
        else this.agents.delete(rec.id);
        return;
      case F.sessions:
        this.sessions.set(rec.session.id, rec.session);
        if (rec.session.main) this.mainIds.set(rec.session.agentId, rec.session.id);
        return;
      case F.tasks:
        this.tasks.set(rec.task.id, rec.task);
        return;
      case F.mailbox:
        if (rec.op === "enqueue") this.mail.set(rec.item.id, rec.item);
        else this.mail.delete(rec.id);
        return;
      case F.ledger:
        this.ledger.set(rec.entry.messageId, rec.entry);
        return;
    }
  }

  private mainIds = new Map<string,string>();
  mainSession(agentId: string): SessionRec | undefined {
    const id = this.mainIds.get(agentId);
    return id ? this.sessions.get(id) : undefined;
  }
}
