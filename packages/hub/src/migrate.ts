/**
 * What older releases left, made current. The hub runs it as it starts (`migrateFiles` before it reads the project's
 * identity, `migrateState` once the state is loaded); after that the rest of the hub reads current formats only.
 *
 * Each step tells old data from current by the data itself (a version, a field, a key) and leaves current data alone,
 * so running it again changes nothing. Transcripts are the user's record and are never rewritten: an old record in one
 * is read as a current one (`currentRecord`, which transcript.ts applies to every read).
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { OriginExt, Question, errorMessage } from "@xsb/protocol";
import type { LedgerEntry, OriginMeta } from "@xsb/protocol";
import type { Store } from "@xsb/store";
import { globalConfigPath, updateJsonFile, updateTrust } from "./config.ts";
import { Paths } from "./paths.ts";
import { isXsbText } from "./prompts.ts";
import { F, ops } from "./state.ts";
import type { SessionRec, State } from "./state.ts";
import { Transcript, boundaryOf, turnsSinceCleared } from "./transcript.ts";
import { now } from "./util.ts";

// ---- files: before the project's identity is read ------------------------------------------------------------------

/** The project's identity and the configuration files. A config file that cannot be migrated now is tried next start. */
export function migrateFiles(paths: Paths, store: Store, log: (line: string) => void): void {
  identity(paths, store);
  for (const [name, step] of [["project config", () => projectConfig(paths)], ["machine config", machineConfig]] as const) {
    try { step(); } catch (error) { log(`${name} not migrated: ${errorMessage(error)}`); }
  }
}

/**
 * `project.json` version 2. A project from before it has none: it was where its conversations' workspace was. Version 1
 * was written by releases that took an opened copy for a move: a prior root that still holds the same id makes this a
 * copy, which takes its own id. From version 2 a copy is told when it is opened (`Paths.prepare`).
 */
function identity(paths: Paths, store: Store): void {
  const file = path.join(paths.dir, "project.json");
  if (!fs.existsSync(file)) {
    const root = store.read(F.agents).map(r => r.agent).find(a => a?.conversation && typeof a.workspace === "string")?.workspace;
    if (root) updateJsonFile(file, () => ({ version: 2, id: randomUUID(), root, previousRoots: [] as string[] }), value => value, () => {});
    return;
  }
  rewrite(file, value => value.version !== 1 ? value
    : { ...value, version: 2, id: paths.isCopy(value.id, value.previousRoots, []) ? randomUUID() : value.id });
}

/** Project config version 1 named a team that no longer exists; nothing else in it differs from version 2. */
function projectConfig(paths: Paths): void {
  rewrite(paths.config, config => config.version === 1 ? { ...config, version: 2 } : config);
}

/**
 * The machine's `approvedPlugins`, from before trust.json, become approvals there, in front of its own records so that
 * a later revocation still wins; `toolOutputTokens` limits a budget the hub no longer has.
 */
function machineConfig(): void {
  const file = globalConfigPath();
  if (!fs.existsSync(file)) return;
  const { approvedPlugins } = JSON.parse(fs.readFileSync(file, "utf8"));
  if (approvedPlugins !== undefined) {
    const legacy = new Set<string>(Array.isArray(approvedPlugins) ? approvedPlugins.filter((x: unknown) => typeof x === "string") : []);
    updateTrust(trust => {
      const known = new Set((trust.approvals ?? []).map(a => a.fingerprint));
      const approvals = [...legacy].filter(fingerprint => !known.has(fingerprint)).map(fingerprint => ({ fingerprint, project: "", plugin: "", approvedAt: "" }));
      return approvals.length ? { ...trust, approvals: [...approvals, ...trust.approvals ?? []] } : trust;
    });
  }
  rewrite(file, ({ approvedPlugins: _, ...config }) => {
    for (const limits of Object.values(config.backendLimits ?? {})) if (limits && typeof limits === "object") delete (limits as Record<string, unknown>).toolOutputTokens;
    return config;
  });
}

/** Change a JSON file as it is written, only what `change` changes: checking the rest is its readers' business. */
function rewrite(file: string, change: (value: Record<string, any>) => Record<string, any>): void {
  if (!fs.existsSync(file)) return;
  const read = () => JSON.parse(fs.readFileSync(file, "utf8"));
  if (JSON.stringify(change(read())) !== JSON.stringify(read())) updateJsonFile(file, read, change, () => {});
}

// ---- state: once it is loaded --------------------------------------------------------------------------------------

/** A session record as any release wrote it. */
type StoredSession = Omit<SessionRec, "conversed" | "openForms" | "renew" | "migratedFrom"> & {
  conversed?: boolean;
  openForms?: SessionRec["openForms"];
  renew?: SessionRec["renew"] | "isolated";
  migratedFrom?: Omit<NonNullable<SessionRec["migratedFrom"]>, "pending"> & { pending?: boolean };
  question?: string;
};

/**
 * Make the state current, rewriting its logs once if anything was old. What projects from before agents could hand
 * each other work kept of that (the workflow's task agents, the tasks agents dispatched, the mail between agents)
 * is left out.
 */
export function migrateState(paths: Paths, state: State): void {
  const retired = new Set([...state.agents.values()].filter(a => Object.hasOwn(a, "workflowOwner")).map(a => a.id));
  closeMcpQuestions(state, retired);
  const sessions = [...state.sessions.values()].flatMap(rec => {
    if (retired.has(rec.agentId)) return [];
    const next = currentSession(paths, state, rec as StoredSession);
    return next === rec ? [] : [next];
  });
  const tasks = [...state.tasks.values()].filter(t => t.initiator?.kind !== "user" || retired.has(t.to.agentId)).map(t => t.id);
  const mail = new Set([...state.mail.values()].filter(m => retired.has(m.to.agentId) || m.from.kind !== "user" || (m.kind !== "message" && m.kind !== "task")).map(m => m.id));
  const ledger = [...state.ledger.values()].flatMap((entry): [string, LedgerEntry | undefined][] => {
    const old = entry.state as string;
    if (old === "seen") return [[entry.messageId, { ...entry, state: "inserted" }]];
    // Accepted mail not yet given has no entry now; given or not, mail that is gone was never given.
    if (old === "inboxed" || old === "queued") return [[entry.messageId, state.mail.has(entry.messageId) && !mail.has(entry.messageId) ? undefined : { ...entry, state: "discarded_unseen" }]];
    return [];
  });
  if (!retired.size && !sessions.length && !tasks.length && !mail.size && !ledger.length) return;
  state.rewrite(() => {
    for (const id of retired) state.agents.delete(id);
    for (const [id, rec] of state.sessions) if (retired.has(rec.agentId)) state.sessions.delete(id);
    for (const rec of sessions) state.sessions.set(rec.id, rec);
    for (const id of tasks) state.tasks.delete(id);
    for (const id of mail) state.mail.delete(id);
    for (const [id, entry] of ledger) if (entry) state.ledger.set(id, entry); else state.ledger.delete(id);
  });
}

/** A session's question of the retired MCP question tool: its card is closed in the transcript as the field goes. */
function closeMcpQuestions(state: State, retired: Set<string>): void {
  for (const rec of state.sessions.values() as Iterable<StoredSession>) {
    if (!rec.question || retired.has(rec.agentId)) continue;
    const { question: id, ...current } = rec;
    const update = { sessionUpdate: "session_info_update", _meta: { [Question.key]: { id, state: "cancelled" } } };
    state.commit([{ file: Paths.transcript(rec.agentId, rec.id), rec: { ts: now(), update } }, ops.putSession(current as SessionRec)]);
  }
}

function currentSession(paths: Paths, state: State, rec: StoredSession): SessionRec {
  let next = rec;
  const patch = (change: Partial<StoredSession>) => next = { ...next, ...change };
  const transcript = () => new Transcript(state.store, rec.agentId, rec.id);
  // `isolated`: an input was left unread when its turn ended. Now that turn's work goes on in a renewed session.
  if (rec.renew === "isolated") patch({ renew: true });
  // Before `conversed`: whether a backend session had been given input.
  if (rec.conversed === undefined) patch({ conversed: !!rec.contextEpoch && !rec.backendFresh });
  // Before `backendWorkspace` a binding moved with the project; a project that has moved cannot resume it.
  if (rec.backendSessionId && !rec.backendWorkspace) {
    const workspace = state.agents.get(rec.agentId)?.workspace;
    if (paths.moved || paths.previousRoots.length) patch({ backendSessionId: undefined, backendFresh: undefined, renew: "project_moved", used: undefined });
    else if (workspace) patch({ backendWorkspace: workspace });
  }
  // Before the index, the open native forms are in the transcript. Only a main session is live to close them.
  if (!rec.openForms) patch({ openForms: rec.main ? openForms(transcript()) : [] });
  // Before `pending`, a migration's source outlived a clear or a lost context. Until its first insertion it may still.
  const moved = rec.migratedFrom;
  if (moved && moved.pending !== false) {
    if (clearedSinceMigration(transcript())) patch({ migratedFrom: undefined });
    else if (moved.pending === undefined) patch({ migratedFrom: { ...moved, pending: true } });
  }
  // Earlier releases let a conversation be named after xsb's own words: it is named after the user's first ones.
  if (rec.main && !rec.titleEdited && rec.title && isXsbText(rec.title)) {
    const first = turnsSinceCleared(transcript()).flatMap(turn => turn.inputs).find(input => !input.from && input.text.trim() && !isXsbText(input.text));
    patch({ title: first?.text.trim().slice(0, 64) });
  }
  return next as SessionRec;
}

/** The latest state of each native form, those still open, oldest first. */
function openForms(transcript: Transcript): Question[] {
  const open: Question[] = [], seen = new Set<string>();
  for (const { record } of transcript.backward()) {
    const q = record.update?._meta?.[Question.key] as Question | undefined;
    if (q?.source !== "acp" || seen.has(q.id)) continue;
    seen.add(q.id);
    if (q.state === "open") open.push(q);
  }
  return open.reverse();
}

function clearedSinceMigration(transcript: Transcript): boolean {
  for (const { record } of transcript.backward()) {
    const kind = boundaryOf(record.update)?.kind;
    if (kind === "migrated") return false;
    if (kind === "cleared" || kind === "not_restored") return true;
  }
  return false;
}

// ---- transcripts: as they are read ---------------------------------------------------------------------------------

/**
 * A transcript record as current ones are. An input from before turns were recorded opened a turn of its own unless
 * it was steered into a running one: its message stands for that turn.
 */
export function currentRecord<R extends { update: any }>(record: R): R {
  const { update } = record;
  if (update?.sessionUpdate !== "user_message_chunk") return record;
  const origin = update._meta?.[OriginExt.key] as OriginMeta | undefined;
  if (origin?.turnId || origin?.steered) return record;
  return { ...record, update: { ...update, _meta: { ...update._meta, [OriginExt.key]: { kind: "user", ...origin, turnId: String(update.messageId) } } } };
}

/**
 * Who said an input of a transcript, if not the user: before all input was the user's, agents and xsb wrote into
 * conversations. Clients still show such records as they are; the model is told whose they were.
 */
export function legacySender(origin: OriginMeta): string | undefined {
  if (origin.kind === "user") return;
  const who = origin.kind === "agent" ? origin.agentId : "xsb";
  return origin.role === "task_result" ? `task results for ${who}` : origin.role === "task" ? `task from ${who}` : `message from ${who}`;
}
