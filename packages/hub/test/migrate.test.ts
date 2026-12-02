// Migration (src/migrate.ts): a project and a machine as older releases left them open with their data made current,
// once; transcripts are read as current records and never rewritten.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Boundaries, OriginExt, Question, text } from "@xsb/protocol";
import { Store } from "@xsb/store";
import { approvedFingerprints, globalConfigPath, globalConfiguration, projectConfig } from "../src/config.ts";
import { historyPage } from "../src/history.ts";
import { Hub } from "../src/hub.ts";
import { Paths } from "../src/paths.ts";
import { handoff } from "../src/prompts.ts";
import { F } from "../src/state.ts";
import { turnsSinceCleared } from "../src/transcript.ts";

function scratch(t: test.TestContext): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "xsb-migrate-")));
  const home = process.env.XSB_HOME;
  process.env.XSB_HOME = path.join(dir, "home");
  t.after(() => { if (home === undefined) delete process.env.XSB_HOME; else process.env.XSB_HOME = home; fs.rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

function open(project: string): Hub {
  const hub = new Hub(project);
  hub.stopping = true;
  return hub;
}

/** Every file of the project's data and the machine's, by content; not the hub's run files, nor the WAL every start empties. */
function files(...roots: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const root of roots) for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
    const file = path.join(entry.parentPath, entry.name);
    if (entry.isFile() && !file.includes(`${path.sep}run${path.sep}`) && !file.endsWith(".lock") && path.basename(file) !== "wal.jsonl") out[file] = fs.readFileSync(file, "utf8");
  }
  return out;
}

const card = (q: Question) => ({ ts: "t", update: { sessionUpdate: "session_info_update", _meta: { [Question.key]: q } } });
const boundary = (kind: string) => ({ ts: "t", update: { sessionUpdate: "session_info_update", _meta: { [Boundaries.key]: { kind, handoff: false } } } });

test("an older project opens with every kind of old data made current, and opening it again changes nothing", async t => {
  const dir = scratch(t), project = path.join(dir, "project");
  const made = open(project);
  const [a, b, c] = [made.createConversation(), made.createConversation(), made.createConversation()];
  await made.hooks.settled(); await made.backends.close();
  const store = made.state.store, user = { kind: "user" } as const;
  const session = (s: typeof a, patch: object, drop: string[]) => {
    const rec: Record<string, unknown> = { ...s.rec, ...patch };
    for (const key of drop) delete rec[key];
    return { file: F.sessions, rec: { op: "put", session: rec } };
  };
  const old = ["conversed", "openForms"];
  const moved = { agentId: "chat_before", sessionId: "ses_before", title: "Before", backend: "codex", ref: "0".repeat(64) };
  const to = (s: typeof a) => ({ agentId: s.agentId, sessionId: s.id });
  const mark = (messageId: string, state: string) => ({ file: F.ledger, rec: { op: "mark", entry: { messageId, ...to(a), from: user, state, ts: "t" } } });
  const enqueue = (id: string, extra: object = {}) => ({ file: F.mailbox, rec: { op: "enqueue", item: { id, to: to(a), from: user, kind: "message", prompt: [text(id)], ts: "t", ...extra } } });
  store.tx([
    session(a, { contextEpoch: 2, renew: "isolated", question: "mcp-question", title: "[xsb] This conversation had grown long", backendSessionId: "kept" }, [...old, "backendWorkspace"]),
    session(b, { contextEpoch: 1, backendFresh: true, migratedFrom: moved }, old),
    session(c, { migratedFrom: moved }, old),
    { file: F.agents, rec: { op: "put", agent: { ...made.agent(a.agentId), id: "node", workflowOwner: a.id, workspace: { base: "project", path: "." } } } },
    { file: F.sessions, rec: { op: "put", session: { ...a.rec, id: "node-session", agentId: "node" } } },
    { file: F.tasks, rec: { op: "put", task: { id: "dispatched", title: "x", instructions: "x", initiator: { kind: "agent", agentId: "peer" }, to: to(a), status: "running", createdAt: "t", updatedAt: "t" } } },
    enqueue("from-peer", { from: { kind: "agent", agentId: "peer", sessionId: "ps" } }),
    enqueue("m-inboxed"), mark("m-inboxed", "inboxed"), mark("m-queued", "queued"), mark("m-seen", "seen"),
  ]);
  const transcriptA = Paths.transcript(a.agentId, a.id);
  const open1 = { id: "form-open", state: "open", source: "acp", questions: [] } as Question;
  const done = { id: "form-done", state: "open", source: "acp", questions: [] } as Question;
  for (const record of [
    { ts: "t1", update: { sessionUpdate: "user_message_chunk", messageId: "m-old", content: text("做一支短片") } },
    { ts: "t1", update: { sessionUpdate: "agent_message_chunk", content: text("好的") } },
    { ts: "t2", update: { sessionUpdate: "user_message_chunk", messageId: "m-task", content: text("Render the trailer\nin 4K"),
      _meta: { [OriginExt.key]: { kind: "agent", agentId: "peer", sessionId: "ps", role: "task" } } } },
    { ts: "t2", update: { sessionUpdate: "agent_message_chunk", content: text("Rendered") } },
    card(open1), card(done), card({ ...done, state: "answered" }),
  ]) store.append(transcriptA, record);
  store.append(Paths.transcript(b.agentId, b.id), boundary("migrated"));
  store.append(Paths.transcript(b.agentId, b.id), boundary("cleared"));
  store.append(Paths.transcript(c.agentId, c.id), boundary("migrated"));
  const transcriptBefore = fs.readFileSync(store.filePath(transcriptA), "utf8");
  const home = process.env.XSB_HOME!;
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(made.paths.config, JSON.stringify({ version: 1, teams: ["film"], language: "zh-CN" }));
  fs.writeFileSync(globalConfigPath(), JSON.stringify({ version: 1, approvedPlugins: ["fp-legacy", "fp-revoked", 7],
    backendLimits: { claude: { toolOutputTokens: 4000, promptTokens: 20000 } } }));
  const revoked = { fingerprint: "fp-revoked", project: "", plugin: "", approvedAt: "", revokedAt: "t" };
  fs.writeFileSync(path.join(home, "trust.json"), JSON.stringify({ version: 1, approvals: [revoked] }));

  const hub = open(project);
  const rec = (s: typeof a) => hub.state.sessions.get(s.id)!;
  // Agents could hand each other work: what that left is gone.
  assert.deepEqual([...hub.state.agents.keys()].sort(), [a.agentId, b.agentId, c.agentId].sort());
  assert.equal(hub.state.sessions.has("node-session"), false);
  assert.equal(hub.state.tasks.has("dispatched"), false);
  assert.deepEqual([...hub.state.mail.keys()], ["m-inboxed"]);
  // The ledger has the states it has now: accepted mail not yet given has no entry.
  assert.equal(hub.state.ledger.has("m-inboxed"), false);
  assert.deepEqual(hub.delivery.status(["m-inboxed", "m-queued", "m-seen"]), { "m-inboxed": "inboxed", "m-queued": "discarded_unseen", "m-seen": "inserted" });
  // Sessions.
  assert.equal(rec(a).conversed, true);
  assert.equal(rec(b).conversed, false);
  assert.equal(rec(a).renew, true);
  assert.equal(rec(a).backendSessionId, "kept");
  assert.equal(rec(a).backendWorkspace, project);
  assert.deepEqual(rec(a).openForms, [open1]);
  assert.deepEqual(rec(c).openForms, []);
  assert.equal(rec(a).title, "做一支短片");
  assert.equal("question" in rec(a), false);
  assert.equal(rec(b).migratedFrom, undefined, "a clear after the migration retired its source");
  assert.deepEqual(rec(c).migratedFrom, { ...moved, pending: true });
  // The transcript is read, not rewritten: the closed MCP card is appended after what was there.
  const transcriptAfter = fs.readFileSync(store.filePath(transcriptA), "utf8");
  assert.ok(transcriptAfter.startsWith(transcriptBefore));
  assert.deepEqual(hub.state.store.read(transcriptA).at(-1)!.update._meta[Question.key], { id: "mcp-question", state: "cancelled" });
  // Old records read as current ones: each opening input stands for its turn; whose an agent's input was is told.
  const page = historyPage(hub.session(a.id).transcript, a.id);
  const inputs = page.updates.filter(u => u.sessionUpdate === "user_message_chunk").map(u => u._meta![OriginExt.key]);
  assert.deepEqual(inputs, [{ kind: "user", turnId: "m-old" }, { kind: "agent", agentId: "peer", sessionId: "ps", role: "task", turnId: "m-task" }]);
  const turns = turnsSinceCleared(hub.session(a.id).transcript);
  assert.deepEqual(turns.map(turn => [turn.inputs, turn.reply]), [[[{ text: "做一支短片" }], "好的"], [[{ from: "task from peer", text: "Render the trailer\nin 4K" }], "Rendered"]]);
  assert.match(handoff("renewed", turns), /the user:\n {2}做一支短片[^]*task from peer:\n {2}Render the trailer/);
  // Configuration.
  assert.deepEqual(projectConfig(hub.paths), { version: 2, teams: ["film"], language: "zh-CN" });
  const machine = JSON.parse(fs.readFileSync(globalConfigPath(), "utf8"));
  assert.equal("approvedPlugins" in machine, false);
  assert.deepEqual(machine.backendLimits, { claude: { promptTokens: 20000 } });
  assert.deepEqual(globalConfiguration().issues, []);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, "trust.json"), "utf8")).approvals,
    [{ fingerprint: "fp-legacy", project: "", plugin: "", approvedAt: "" }, revoked], "a later revocation still wins");
  assert.deepEqual([...approvedFingerprints()], ["fp-legacy"]);
  // It starts as any project does: the open form's card is closed, the mail left over is settled.
  await hub.start();
  await hub.shutdown();
  const cards = hub.state.store.read(transcriptA).flatMap(r => r.update._meta?.[Question.key] ?? []);
  assert.deepEqual(cards.slice(-2), [{ id: "mcp-question", state: "cancelled" }, { ...open1, state: "cancelled" }]);
  assert.deepEqual(hub.state.sessions.get(a.id)!.openForms, []);
  assert.equal(hub.state.mail.size, 0);
  assert.equal(hub.delivery.status(["m-inboxed"])["m-inboxed"], "discarded_unseen");
  await hub.hooks.settled();

  const before = files(made.paths.dir, home);
  const snapshots = t.mock.method(Store.prototype, "compact");
  const again = open(project);
  await again.hooks.settled(); await again.backends.close();
  assert.equal(snapshots.mock.callCount(), 0, "nothing is old any more");
  assert.deepEqual(files(made.paths.dir, home), before);
});

test("a project from before project.json was where its conversations' workspace was, and has moved since", async t => {
  const dir = scratch(t), project = path.join(dir, "project"), earlier = path.join(dir, "earlier");
  const store = new Store(path.join(project, ".xsb2"));
  store.tx([
    { file: F.agents, rec: { op: "put", agent: { id: "chat_old", conversation: true, name: "Old", description: "", backend: "claude", workspace: earlier, createdAt: "t" } } },
    { file: F.sessions, rec: { op: "put", session: { id: "ses_old", agentId: "chat_old", main: true, backendSessionId: "bound-there", createdAt: "t", updatedAt: "t" } } },
  ]);
  const hub = open(project);
  const identity = JSON.parse(fs.readFileSync(path.join(hub.paths.dir, "project.json"), "utf8"));
  assert.equal(identity.version, 2);
  assert.equal(identity.root, project);
  assert.deepEqual(identity.previousRoots, [earlier]);
  assert.equal(hub.paths.moved, true);
  assert.equal(hub.agent("chat_old").workspace, project);
  const rec = hub.session("ses_old").rec;
  assert.equal(rec.backendSessionId, undefined, "a binding made elsewhere is not resumed");
  assert.equal(rec.renew, "project_moved");
  assert.equal(rec.conversed, false);
  assert.deepEqual(rec.openForms, []);
  await hub.hooks.settled(); await hub.backends.close();
  const id = identity.id;
  const reopened = open(project);
  assert.equal(reopened.paths.projectId, id);
  assert.equal(reopened.paths.moved, false);
  await reopened.hooks.settled(); await reopened.backends.close();
});
