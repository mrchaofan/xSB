/**
 * The hub's durable state: event streams, and the views folded from them (docs/STORAGE.md). Nothing else is written.
 *
 * `project` has the agents and the sessions they have; `sessions/<sid>` everything that happens in one session. A
 * command commits once to one stream: `atomic` gathers what it says and commits it at its end, all or nothing. Inside
 * it the bookkeeping views (`BOOKKEEPING`) already show what it has said, so the kernel decides on what it just did;
 * the conversation's views see commits only.
 *
 * Creating a session writes its own stream before the project's, and deleting one the project's first: a session
 * stream the project does not list is ignored, and removed at the next start (`prune`).
 */
import fs from "node:fs";
import type { AgentSpec, ContentBlock, LedgerEntry, McpServer, Origin, Plan, Question, Task, Addr } from "@xsb/protocol";
import { errorMessage } from "@xsb/protocol";
import { Blobs, Projections, Streams } from "@xsb/store";
import type { At, Event, Projector } from "@xsb/store";
import { FILES } from "./history.ts";
import type { Paths } from "./paths.ts";
import { AGENTS, BOOKKEEPING, INBOX, LEDGER, SESSION, SESSIONS, TASKS } from "./projectors.ts";
import { PUBLICATIONS } from "./publications.ts";
import { TRANSCRIPT, stash } from "./transcript.ts";
import { now } from "./util.ts";

export type SessionRec = {
  id: string;
  agentId: string;
  /** The user named this conversation; backend-generated titles no longer replace it. */
  titleEdited?: boolean;
  /** The backend's own session id, once one exists. */
  backendSessionId?: string;
  /** Physical cwd of the saved backend binding; a relocation must never resume its old paths. */
  backendWorkspace?: string;
  /** The backend session has been given nothing yet, so failing to resume it loses nothing (codex writes one at its first prompt). */
  backendFresh?: boolean;
  /** Something was given to its model: switching backends now moves it (`Agents.migrate`). Never unset, even by a clear. */
  conversed: boolean;
  /** The agent's one conversation, where it does all its work; other sessions are history. */
  main: boolean;
  /** The backend the backend session belongs to: it cannot be restored in another. */
  backend?: string;
  /** Its next turn starts a new backend session with a handoff (past `limits.sessionTokens`, a stop, a move). */
  renew?: boolean | "stopped" | "project_moved";
  /** Before its next input the backend compacts natively (`/compact`); only if that fails does it renew with a handoff. */
  compact?: boolean;
  /** Tokens of the backend's context window used at the end of the last turn. */
  used?: number;
  /** Backend window and conservative renewal point, scoped to this conversation/backend. */
  contextSize?: number;
  contextRenewAt?: number;
  contextEpoch?: number;
  /** Native completions already applied in this backend context, including across a resume. */
  completedCompactions?: { epoch: number; ids: string[] };
  /** The plans the backend session shows now (`plan_update`), by planId, in the order they first came. */
  plans?: Record<string, Plan>;
  /** Native ACP forms whose RPCs must be closed in history after a crash. */
  openForms: Question[];
  /** Written before replacing a refused backend. Unacknowledged mail supplies the durable input. */
  contextRecovery?: { messageId: string; attempts: number };
  /** Successful user-selected ACP options survive a context renewal on the same backend. */
  clientMcp?: McpServer[];
  selectedConfig?: Record<string, string>;
  /** Immutable handoff checkpoint (a blob). New checkpoints reference prior ones instead of reloading all history. */
  contextCheckpoint?: string;
  /** Resend the quoted handoff on resume until the new backend confirms its first input. */
  contextHandoffPending?: string;
  /** The conversation this one continues (`Agents.migrate`), whose frozen record is the blob `ref`; `pending` until a prompt naming it is inserted. */
  migratedFrom?: { agentId: string; sessionId: string; title: string; backend: string; ref: string; pending: boolean };
  /** An interrupted input with observed execution must not be blindly replayed after a hub restart. */
  contextExecution?: { messageId: string };
  title?: string;
  /** When the user last sent this conversation a message: the sidebar lists a workspace's conversations by it. */
  promptedAt?: string;
  /** When the conversation last had a message: the archive's clock. */
  lastMessageAt?: string;
  createdAt: string;
  updatedAt: string;
};

export type MailItem = {
  id: string;
  to: Addr;
  from: Origin;
  /** The first input of a user task (`task`), or more on it (`message`). */
  kind: "message" | "task";
  taskId?: string;
  prompt?: ContentBlock[];
  ts: string;
};

/** Where an event landed: `seq` is its commit's, known once committed. */
export type Mark = { seq: number; index: number };

export const PROJECT = "project";
export const sessionStream = (id: string): string => `sessions/${id}`;
/** The session a stream is of; none for the project's. */
export const sessionOf = (stream: string): string | undefined => stream.startsWith("sessions/") ? stream.slice("sessions/".length) : undefined;

/** An event as an observer gets it: committed at `seq` of `stream`, or, of type `live.*`, not stored (`seq` 0). */
export type Observed = { event: Event; stream: string; seq: number; ts: string };
export type Observer = (observed: Observed) => void | Promise<void>;

/** Commits made of these alone are not flushed at once: a crash may lose them, the next synced commit keeps them. */
const LAZY = new Set(["acp.update", "xsb.run.started", "xsb.run.ended", "xsb.input.observed", "xsb.usage.reported"]);

type Pending = { events: Map<string, Event[]>; marks: Map<string, Mark[]>; views: Map<string, Map<string, unknown>>; effects: (() => void)[] };

/** One table across every session the project lists, read in place. */
class Across<T> implements ReadonlyMap<string, T> {
  private sessions: () => string[];
  private table: (sessionId: string) => Iterable<[string, T]>;
  private find: (sessionId: string, key: string) => T | undefined;
  constructor(sessions: () => string[], table: (sessionId: string) => Iterable<[string, T]>, find: (sessionId: string, key: string) => T | undefined) {
    this.sessions = sessions;
    this.table = table;
    this.find = find;
  }
  get(key: string): T | undefined {
    for (const id of this.sessions()) {
      const found = this.find(id, key);
      if (found !== undefined) return found;
    }
  }
  has(key: string): boolean { return this.get(key) !== undefined; }
  *entries(): MapIterator<[string, T]> { for (const id of this.sessions()) yield* this.table(id); }
  *keys(): MapIterator<string> { for (const [key] of this.entries()) yield key; }
  *values(): MapIterator<T> { for (const [, value] of this.entries()) yield value; }
  [Symbol.iterator](): MapIterator<[string, T]> { return this.entries(); }
  get size(): number { let n = 0; for (const _ of this.entries()) n++; return n; }
  forEach(fn: (value: T, key: string, map: ReadonlyMap<string, T>) => void): void { for (const [key, value] of this.entries()) fn(value, key, this); }
}

export class State {
  readonly readOnly: boolean;
  readonly streams: Streams;
  readonly blobs: Blobs;
  /** Every session's tasks, inbox and ledger, as one table each. */
  readonly tasks: ReadonlyMap<string, Task>;
  readonly mail: ReadonlyMap<string, MailItem>;
  readonly ledger: ReadonlyMap<string, LedgerEntry>;
  /** A commit failed: what is in memory may be ahead of the disk, so nothing more is written (`Hub.storageFailed`). */
  onFailure?: (error: unknown) => void;
  private projections: Projections;
  private paths: Paths;
  private pending?: Pending;
  private failed = false;
  private log: (line: string) => void;

  constructor(paths: Paths, log: (line: string) => void = () => {}) {
    this.paths = paths;
    this.log = log;
    this.readOnly = paths.readOnly;
    this.streams = new Streams(paths.streams, { readOnly: this.readOnly,
      onCorrupt: ({ stream, file, offset }) => log(`stream ${stream}: unreadable commit skipped at ${file}:${offset}`) });
    this.projections = new Projections(this.streams, paths.projections, {
      onError: (error, where) => log(`${where.consumer} failed on ${where.stream}#${where.seq}: ${errorMessage(error)}`) });
    for (const projector of [...BOOKKEEPING, TRANSCRIPT, FILES, PUBLICATIONS]) this.projections.register(projector);
    this.blobs = new Blobs(paths.blobs);
    const ids = () => this.sessionIds();
    this.tasks = new Across(ids, id => Object.entries(this.view(sessionStream(id), TASKS).tasks), (id, key) => this.view(sessionStream(id), TASKS).tasks[key]);
    this.mail = new Across(ids, id => this.view(sessionStream(id), INBOX).items.map(item => [item.id, item] as [string, MailItem]),
      (id, key) => this.view(sessionStream(id), INBOX).items.find(item => item.id === key));
    this.ledger = new Across(ids, id => Object.entries(this.view(sessionStream(id), LEDGER).entries), (id, key) => this.view(sessionStream(id), LEDGER).entries[key]);
  }

  get healthy(): boolean { return !this.failed; }

  /** A view of a stream; inside `atomic`, a bookkeeping view shows what the transaction has said. */
  view<S>(stream: string, projector: Projector<S>): S {
    return (this.pending?.views.get(stream)?.get(projector.name) ?? this.projections.view(stream, projector)) as S;
  }

  // ---- reading -------------------------------------------------------------------------------

  /** The agents, each with its workspace where the project is now. */
  get agents(): ReadonlyMap<string, AgentSpec> {
    return new Map(Object.keys(this.view(PROJECT, AGENTS).agents).map(id => [id, this.agent(id)!]));
  }

  agent(id: string): AgentSpec | undefined {
    const stored = this.view(PROJECT, AGENTS).agents[id];
    return stored && { ...stored, workspace: this.paths.resolveStored(stored.workspace) };
  }

  /** The sessions the project lists. */
  get sessions(): ReadonlyMap<string, SessionRec> {
    return new Map(this.sessionIds().flatMap(id => {
      const rec = this.session(id);
      return rec ? [[id, rec] as const] : [];
    }));
  }

  session(id: string): SessionRec | undefined {
    const registered = this.view(PROJECT, SESSIONS).sessions[id];
    const rec = registered && this.view(sessionStream(id), SESSION).rec;
    if (!rec) return;
    return registered.title ? { ...rec, title: registered.title, titleEdited: true } : rec as SessionRec;
  }

  mainSession(agentId: string): SessionRec | undefined {
    const { sessions } = this.view(PROJECT, SESSIONS);
    for (const [id, s] of Object.entries(sessions)) if (s.agentId === agentId && s.main) return this.session(id);
  }

  private sessionIds(): string[] {
    return Object.keys(this.view(PROJECT, SESSIONS).sessions);
  }

  /** A stream's events from the oldest, in their current structure. */
  *events(stream: string): Generator<{ event: Event; at: At; index: number }> {
    for (const commit of this.streams.read(stream)) yield* this.unpack(stream, commit.seq, commit.ts, commit.events);
  }

  /** A stream's events from the newest, of commits before `beforeSeq`. */
  *eventsBackward(stream: string, beforeSeq = Infinity): Generator<{ event: Event; at: At; index: number }> {
    for (const commit of this.streams.readBackward(stream, beforeSeq)) yield* [...this.unpack(stream, commit.seq, commit.ts, commit.events)].reverse();
  }

  event(stream: string, seq: number, index: number): Event | undefined {
    const commit = this.streams.get(stream, seq);
    const event = commit?.events[index];
    return event && this.projections.current(event, { stream, seq, ts: commit.ts });
  }

  private *unpack(stream: string, seq: number, ts: string, events: Event[]): Generator<{ event: Event; at: At; index: number }> {
    const at = { stream, seq, ts };
    for (const [index, event] of events.entries()) yield { event: this.projections.current(event, at), at, index };
  }

  /** A projector of an extension's (Extension.projectors), before any stream is read. */
  register<S>(projector: Projector<S>): void {
    this.projections.register(projector);
  }

  // ---- observing -----------------------------------------------------------------------------

  /**
   * Observe the events whose type starts with `prefix`, as each commit is appended, before `append` returns. The
   * views already hold the commit. An observer that throws or rejects is logged; the commit stands, and the others
   * get the event. Work that takes time is the observer's to put off.
   */
  on(prefix: string, observer: Observer): () => void {
    return this.projections.on(prefix, (event, at) => {
      const done = observer({ event, ...at });
      if (done && typeof done.then === "function") done.then(undefined, error => this.log(`observer ${prefix} failed on ${at.stream}#${at.seq}: ${errorMessage(error)}`));
    });
  }

  /**
   * Tell the observers a fact of the running process that the stream does not keep (a `live.*` type): after the
   * commit under way, if any, so that they see it after what caused it.
   */
  publish(stream: string, event: Event): void {
    this.afterCommit(() => this.projections.publish(stream, [event]));
  }

  // ---- writing -------------------------------------------------------------------------------

  /** Gather the commits of `action`, then write them, session streams before the project's; a throw writes nothing. */
  atomic<T>(action: () => T): T {
    if (this.pending) return action();
    const pending: Pending = this.pending = { events: new Map(), marks: new Map(), views: new Map(), effects: [] };
    let result: T;
    try { result = action(); } finally { this.pending = undefined; }
    for (const stream of [...pending.events.keys()].sort((a, b) => Number(a === PROJECT) - Number(b === PROJECT))) {
      this.write(stream, pending.events.get(stream)!, pending.marks.get(stream)!);
    }
    for (const effect of pending.effects) effect();
    return result;
  }

  afterCommit(effect: () => void): void {
    if (this.pending) this.pending.effects.push(effect);
    else effect();
  }

  /**
   * Append `events` to `stream`, or inside `atomic`, to its commit. Inline media go to blobs first. Views fold the
   * events as JSON has them, as a replay will, and no later change to the caller's objects reaches them.
   */
  commit(stream: string, events: Event[]): Mark[] {
    if (this.readOnly) throw new Error("This project is open read-only");
    if (this.failed) throw new Error("Storage failed; restart required");
    events = events.map(event => JSON.parse(JSON.stringify(stash(event, this.blobs))));
    const pending = this.pending;
    if (!pending) {
      const marks = events.map((_, index) => ({ seq: 0, index }));
      this.write(stream, events, marks);
      return marks;
    }
    const gathered = pending.events.get(stream) ?? [];
    const marks = pending.marks.get(stream) ?? [];
    pending.events.set(stream, gathered);
    pending.marks.set(stream, marks);
    const at = { stream, seq: this.streams.seq(stream) + 1, ts: now() };
    const views = pending.views.get(stream) ?? new Map<string, unknown>();
    pending.views.set(stream, views);
    const added = events.map(event => {
      gathered.push(event);
      const mark = { seq: 0, index: gathered.length - 1 };
      marks.push(mark);
      for (const projector of BOOKKEEPING) {
        if (!projector.types.some(prefix => event.type.startsWith(prefix))) continue;
        if (!views.has(projector.name)) views.set(projector.name, structuredClone(this.projections.view(stream, projector)));
        projector.apply(views.get(projector.name), event, at);
      }
      return mark;
    });
    return added;
  }

  private write(stream: string, events: Event[], marks: Mark[]): void {
    try {
      const commit = this.projections.append(stream, events, { sync: events.some(event => !LAZY.has(event.type)) });
      for (const mark of marks) mark.seq = commit.seq;
    } catch (error) {
      this.failed = true;
      this.onFailure?.(error);
      throw error;
    }
  }

  /** A session's stream and views go for good; the project no longer lists it. */
  remove(sessionId: string): void {
    this.projections.remove(sessionStream(sessionId));
  }

  /** What an interrupted creation or deletion left: session streams and agent folders the project does not list. */
  prune(): void {
    const listed = new Set(this.sessionIds().map(sessionStream));
    for (const stream of this.streams.list("sessions")) if (!listed.has(stream)) this.projections.remove(stream);
    const agents = this.view(PROJECT, AGENTS).agents;
    const dir = this.paths.agentDir("");
    for (const id of fs.existsSync(dir) ? fs.readdirSync(dir) : []) if (!Object.hasOwn(agents, id)) fs.rmSync(this.paths.agentDir(id), { recursive: true, force: true });
  }

  /** Write the snapshots of every view, for a quick next start. */
  close(): void {
    this.projections.close();
  }
}
