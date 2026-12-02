import { MessageDelivery, ConversationArchive } from "@xsb/protocol";
/**
 * End to end: a real hub, real sockets, and scripted
 * agents in place of models: test/mock-agent.ts speaks ACP itself, and
 * test/third-party-agent.ts does not and is wrapped by test/serve-adapter.ts.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { State, sessionStream } from "../src/state.ts";
import { records } from "./fixtures.ts";
import { Agents, SessionControls, Backends, Boundaries, Connection, Discarded, History, Ledger, RunExt, TurnFailure, LANGUAGES, LanguageExt, OriginExt, PROTOCOL_VERSION, Tasks, conversationEntry, explain, isMarkdownPlan, languageOf } from "@xsb/protocol";
import type { AgentInfo, ConversationEntry, Language, SessionUpdate, Task } from "@xsb/protocol";
import { Hub } from "../src/hub.ts";
import { isVeto } from "../src/hooks.ts";
import { isTerminal as isTerminalStatus } from "@xsb/protocol";
import { USER } from "../src/kernel.ts";
import { randomUUID } from "node:crypto";
import type { LiveSession } from "../src/session.ts";
import { Paths } from "../src/paths.ts";
import { setTimeout as sleep } from "node:timers/promises";

import { ToolContext } from "@xsb/protocol";

const MOCK = fileURLToPath(new URL("./mock-agent.ts", import.meta.url));
const GENERATOR = fileURLToPath(new URL("./mock-generator.ts", import.meta.url));
const THIRD_PARTY = fileURLToPath(new URL("./third-party-agent.ts", import.meta.url));
const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "xsb-e2e-")));
const paths = new Paths(project);
fs.mkdirSync(paths.dir);
// Backends are machine settings: they live in the global directory, here a scratch one.
process.env.XSB_HOME = path.join(project, "home");
fs.mkdirSync(process.env.XSB_HOME);
const node = process.execPath;
fs.writeFileSync(
  path.join(process.env.XSB_HOME, "config.json"),
  JSON.stringify({
    version: 1,
    backends: {
      mock: { command: node, args: [MOCK] },
      legacy: { command: node, args: [MOCK, "--no-native-handoff"] },
      wrapped: { command: node, args: [THIRD_PARTY] },
      steerable: { command: node, args: [MOCK, "--steering", "--legacy-steering-advertisement"] },
      old: { command: node, args: [MOCK, "--protocol", "1"] },
      bare: { command: node, args: [MOCK, "--no-system-prompt"] },
      "signed-out": { command: node, args: [MOCK, "--auth-required"] },
      "from-the-future": { command: node, args: [MOCK, "--protocol", "9"] },
      forgetful: { command: node, args: [MOCK, "--no-resume"] },
      crashing: { command: node, args: ["-e", "console.error('license expired'); process.exit(3)"] },
      missing: { command: "xsb-no-such-command" },
      "context-refusal": { command: node, args: [MOCK, "--context-refusal", "--context-refusal-file", path.join(project, "refused-once")] },
      "context-refusal-always": { command: node, args: [MOCK, "--context-refusal-always"] },
      compacting: { command: node, args: [MOCK, "--compact"] },
      "compact-fails": { command: node, args: [MOCK, "--compact-fails"] },
      "compacting-refusal": { command: node, args: [MOCK, "--compact", "--context-refusal", "--context-refusal-file", path.join(project, "refused-before-compacting")] },
      publisher: { command: node, args: [MOCK, "--plugin", "audit-output"] },
    },
  }),
);

/** What a client saw, per session. */
const said = new Map<string, string>();
const inputs = new Map<string, { text: string; origin: any }[]>();
const publications = new Map<string, ConversationEntry[]>();
let permissionAsked = 0;
/** What the test's client answers to a permission request; the first option when unset. */
let permissionChoice: string | undefined;
const removed: string[] = [];

/**
 * A client of the hub over ACP v2. `turn` sends a prompt and resolves with how the work it went into ended: the
 * answer to `session/prompt` comes once it is inserted, the end with the session's `idle`.
 */
type Client = Connection & { turn(sessionId: string, text: string, meta?: object): Promise<{ stopReason: string; error?: any }>; updates: ((sessionId: string, update: any) => void)[] };
async function client(name: string, capabilities: object = {}): Promise<Client> {
  const socket = net.connect(paths.socket("acp"));
  await new Promise((resolve) => socket.once("connect", resolve));
  const c = new Connection(socket, socket, name) as Client;
  c.updates = [];
  const idle = new Map<string, ((end: any) => void)[]>();
  c.onNotification("session/update", ({ sessionId, update }) => {
    for (const listen of c.updates) listen(sessionId, update);
    if (update.sessionUpdate === "state_update" && update.state === "idle") {
      for (const done of idle.get(sessionId)?.splice(0) ?? []) done({ stopReason: update.stopReason, ...(update.error ? { error: update.error } : {}) });
    }
  });
  c.turn = async (sessionId, text, meta = {}) => {
    const ended = new Promise<any>((resolve) => idle.set(sessionId, [...(idle.get(sessionId) ?? []), resolve]));
    await c.request("session/prompt", { sessionId, prompt: [{ type: "text", text }], _meta: meta });
    const end = await ended;
    if (end.error) throw Object.assign(new Error(end.error.message), end.error);
    return end;
  };
  const init = await c.request("initialize", { protocolVersion: PROTOCOL_VERSION, info: { name, version: "0" }, capabilities });
  assert.equal(init.protocolVersion, PROTOCOL_VERSION);
  return c;
}

async function connect(): Promise<Client> {
  const conn = await client("test", { _meta: { [Agents.capability]: {} } });
  conn.updates.push((sessionId, update) => {
    const publication = conversationEntry(update, sessionId);
    if (publication) {
      const list = publications.get(sessionId) ?? [];
      list.push(publication);
      publications.set(sessionId, list);
    }
    if (update.sessionUpdate === "agent_message_chunk") said.set(sessionId, (said.get(sessionId) ?? "") + update.content.text);
    if (update.sessionUpdate === "user_message_chunk") {
      const list = inputs.get(sessionId) ?? [];
      list.push({ text: update.content.text, origin: update._meta[OriginExt.key] });
      inputs.set(sessionId, list);
    }
  });
  conn.onNotification(Agents.removed, ({ id }) => removed.push(id));
  conn.onRequest("session/request_permission", (p) => {
    permissionAsked++;
    return { outcome: { outcome: "selected", optionId: permissionChoice ?? p.options[0].optionId } };
  });
  return conn;
}

/** What an agent was given, in every session of its own, as its transcripts have it (work goes to work sessions). */
const received = (agentId: string): { text: string; origin: any }[] => {
  const messages = new Map<string, { text: string; origin: any }>();
  for (const session of hub.state.sessions.values()) if (session.agentId === agentId) {
    for (const { update } of records(hub.state, session.id)) {
      if (update?.sessionUpdate !== "user_message_chunk") continue;
      const id = update.messageId, block = update.content.text ?? "";
      const message = messages.get(id);
      if (message) message.text += "\n" + block;
      else messages.set(id, { text: block, origin: update._meta?.[OriginExt.key] });
    }
  }
  return [...messages.values()];
};

/** What an agent said, in every session of its own, as its transcripts have it. */
const answered = (agentId: string): string =>
  [...hub.state.sessions.values()]
    .filter((s) => s.agentId === agentId)
    .flatMap((s) => records(hub.state, s.id))
    .map((r: any) => r.update)
    .filter((u: any) => u?.sessionUpdate === "agent_message_chunk")
    .map((u: any) => u.content.text)
    .join("");

async function until<T>(what: string, probe: () => T | Promise<T>, ms = 8000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  let told = false;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    if (!told && Date.now() > end - ms + 3000) {
      told = true;
      console.log(`(still waiting for: ${what})`);
    }
    await sleep(25);
  }
}

// A test that hangs says where.
setTimeout(() => {
  console.log("TIMEOUT");
  process.exit(1);
}, Number(process.env.E2E_TIMEOUT_MS ?? 600_000)).unref();

let hub = new Hub(project);
await hub.start();
let conn = await connect();

const prompt = (sessionId: string, text: string) => conn.turn(sessionId, text);
const create = async (backend = "mock") => {
  const {sessionId} = await conn.request("session/new",{cwd:project,mcpServers:[],_meta:{[Agents.backendKey]:backend}});
  return hub.session(sessionId);
};
const idle = (agentId: string) => until("agent idle",() => !hub.mainSession(agentId).busy);

/** Read the history file exactly as the backend was told to find it. */
async function readOfferedHistory(session: LiveSession, offer: string): Promise<string> {
  const file = offer.match(/(?<![\w.\/\\-])\.xsb3[/\\]blobs[/\\][\da-f]{64}/);
  assert.ok(file, "the backend receives a workspace-relative path to its historical record");
  const before = said.get(session.id)?.length ?? 0;
  await prompt(session.id, `!readFile ${file[0]}`);
  return said.get(session.id)!.slice(before);
}

/** The conversation a backend switch made, checked again after a restart. */
let migratedId = "";
const root = await create(), a = root.id;
await prompt(a,"hello");
assert.match(said.get(a)!, /echo: hello/);
await assert.rejects(conn.request("_dev.xsb/roles/put",{role:{name:"legacy"}}),/Method not found/);

// Native background notifications have real ACP execution boundaries but no hub turn or task of their own.
{
  const session = await create("steerable"), updates: any[] = [];
  conn.updates.push((id, update) => { if (id === session.id) updates.push(update); });
  await prompt(session.id, "!say FRONT\n!background 100 250");
  const taskCount = hub.state.tasks.size;
  await until("native background execution ended", () => updates.some(u => u.sessionUpdate === "session_info_update" && u._meta?.[RunExt.key]?.turnId === null && u._meta[RunExt.key].state === "idle"));
  const background = updates.filter(u => u._meta?.[RunExt.key]?.turnId === null);
  assert.deepEqual(background.filter(u => u.sessionUpdate === "session_info_update").map(u => u._meta[RunExt.key].state), ["running", "idle"]);
  assert.ok(background.filter(u => u.sessionUpdate === "agent_message_chunk").every(u => u._meta[RunExt.key].id === background[0]._meta[RunExt.key].id));
  assert.deepEqual(background.at(-1)._meta[RunExt.key].origin, { kind: "task-notification" });
  assert.equal(hub.state.tasks.size, taskCount);
  assert.equal(session.busy, false);
  assert.equal(updates.filter(u => u.sessionUpdate === "state_update").length, 2, "only the foreground turn changes agent state");
  const page = await conn.request(History.page, { sessionId: session.id });
  assert.deepEqual(page.updates.filter((u: any) => u.sessionUpdate === "session_info_update" && u._meta?.[RunExt.key]?.turnId === null), background.filter(u => u.sessionUpdate === "session_info_update"));

  // The new prompt is inserted into native work: this run gains an owner at the receipt, keeping its original id.
  const joined = await create("steerable"), joinedUpdates: any[] = [];
  conn.updates.push((id, update) => { if (id === joined.id) joinedUpdates.push(update); });
  await prompt(joined.id, "!say FRONT\n!background 100 waitForInput");
  await until("autonomous output before input", () => joinedUpdates.find(u => u.sessionUpdate === "agent_message_chunk" && u.content.text.includes("BACKGROUND START")));
  const unowned = joinedUpdates.find(u => u.sessionUpdate === "agent_message_chunk" && u.content.text.includes("BACKGROUND START"))._meta[RunExt.key];
  await prompt(joined.id, "!sleep 25\n!say JOINED");
  const claimed = joinedUpdates.find(u => u.sessionUpdate === "agent_message_chunk" && u.content.text.includes("JOINED"))._meta[RunExt.key];
  assert.equal(unowned.turnId, null);
  assert.equal(claimed.id, unowned.id);
  assert.ok(claimed.turnId);
  assert.equal(joined.busy, false);
  console.log("ok native background runs, history boundaries and insertion-based ownership");
}
// Switching a conversation's backend. A new conversation may already have a backend session, opened for its settings;
// one without records simply runs on the other. One with records moves to a new conversation, whose model is told so
// with its first message and reads the old one's frozen workspace file; never while a turn runs.
{
  const empty = await create("mock");
  const controls = await conn.request(SessionControls.get, { sessionId: empty.id, discover: true });
  assert.equal(controls.connected, true, "a new conversation's settings come from its backend session");
  assert.ok(hub.session(empty.id).rec.backendSessionId, "opened before the first message");
  // Settings chosen before the first message are not records.
  await conn.request("session/set_config_option", { sessionId: empty.id, configId: "model", type: "id", value: "studio" });
  await conn.request("session/set_config_option", { sessionId: empty.id, configId: "effort", type: "id", value: "high" });
  assert.ok(!(await conn.request(Agents.list)).agents.find((x: any) => x.id === empty.agentId).conversed, "no records yet");
  await conn.request(Agents.set, { agentId: empty.agentId, backend: "steerable" });
  assert.equal(hub.session(empty.id).rec.backendSessionId, undefined, "the old backend session held nothing and is dropped");
  // Until its first message it switches as often as the user likes, whether or not a backend was opened for its settings.
  for (const [backend, discover] of [["mock", false], ["steerable", true], ["mock", false], ["steerable", false]] as const) {
    if (discover) await conn.request(SessionControls.get, { sessionId: empty.id, discover: true });
    assert.ok(!(await conn.request(Agents.list)).agents.find((x: any) => x.id === empty.agentId).conversed, "still no records");
    await conn.request(Agents.set, { agentId: empty.agentId, backend });
  }
  await prompt(empty.id, "!say ON-STEERABLE");
  assert.match(said.get(empty.id)!, /ON-STEERABLE/);
  const marks = (sid: string, agentId: string) => records(hub.state, sid).map((r: any) => r.update?._meta?.["dev.xsb/boundary"]?.kind).filter(Boolean);
  assert.deepEqual(marks(empty.id, empty.agentId), [], "nothing to hand over: no boundary");

  const talked = await create("mock");
  await prompt(talked.id, "!say OPEN-CONVERSATION");
  await prompt(talked.id, "!say REMEMBER-THE-RED-COAT");
  assert.equal((await conn.request(Agents.list)).agents.find((x: any) => x.id === talked.agentId).conversed, true);
  await assert.rejects(conn.request(Agents.set, { agentId: talked.agentId, backend: "steerable" }), /moves it to a new conversation/);
  // Records outlast the backend session: a cleared context still cannot switch in place.
  const cleared = await create("mock");
  await prompt(cleared.id, "!say SAID");
  await conn.request(Boundaries.clear, { sessionId: cleared.id });
  await assert.rejects(conn.request(Agents.set, { agentId: cleared.agentId, backend: "steerable" }), /moves it to a new conversation/);
  const running = conn.turn(talked.id, "!sleep 400");
  await until("turn running", () => hub.session(talked.id).busy);
  await assert.rejects(conn.request(Agents.migrate, { agentId: talked.agentId, backend: "steerable" }), /current turn has not ended/);
  await running;
  await idle(talked.agentId);
  await assert.rejects(conn.request(Agents.migrate, { agentId: talked.agentId, backend: "no-such-backend" }), /backend/);
  const coat = path.join(project, "coat.txt");
  await prompt(talked.id, `!update ${JSON.stringify({ sessionUpdate: "tool_call", toolCallId: "edit-coat", title: "Write coat.txt", kind: "edit", status: "completed",
    content: [{ type: "diff", changes: [{ operation: "add", path: coat }] }] })}`);
  const { agent: moved } = await conn.request(Agents.migrate, { agentId: talked.agentId, backend: "steerable" });
  assert.equal(moved.backend, "steerable");
  assert.ok(!moved.conversed, "no records yet: its own backend can still change");
  const next = moved.mainSessionId;
  assert.deepEqual(marks(next, moved.id), ["migrated"]);
  const migrated = hub.session(next);
  const record = Paths.blobFile(migrated.rec.migratedFrom!.ref);
  const { agent: legacy } = await conn.request(Agents.migrate, { agentId: talked.agentId, backend: "legacy" });
  await conn.request("session/resume", { sessionId: legacy.mainSessionId });
  await prompt(legacy.mainSessionId, "!echo");
  const plain = said.get(legacy.mainSessionId)!;
  assert.match(plain, /对话交接｜[^]*REMEMBER-THE-RED-COAT/);
  assert.doesNotMatch(plain, /<xsb-|"context_ref"/);
  assert.equal(hub.session(legacy.mainSessionId).rec.migrationPending, undefined);
  await prompt(next, "!echo");
  const offer = said.get(next)!;
  assert.match(offer, /对话交接｜[^]*从 mock 转到 steerable/,
    "handed over with the first message");
  assert.match(offer, /OPEN-CONVERSATION[^]*REMEMBER-THE-RED-COAT/, "the latest turns, as they were");
  assert.ok(offer.includes(`完整对话：${record}`), "and where the whole record is");
  assert.match(offer, /此前改动的文件：[\s|]*coat\.txt/);
  assert.match(await readOfferedHistory(migrated, offer.slice(offer.indexOf(record))), /REMEMBER-THE-RED-COAT/);
  assert.equal(migrated.rec.migrationPending, undefined, "a normally ended turn settles the migration");
  const before = said.get(next)!.length;
  await prompt(next, "!echo");
  assert.doesNotMatch(said.get(next)!.slice(before), /对话交接｜/, "not with the second");

  // A new backend process resumes the backend session, which has it already.
  hub.backends.stop(moved.id);
  const beforeRebind = said.get(next)!.length;
  await prompt(next, "!echo");
  assert.doesNotMatch(said.get(next)!.slice(beforeRebind), /对话交接｜/);
  migratedId = next;
  assert.equal(hub.agent(talked.agentId).backend, "mock", "the old conversation stays as it was");

  // Moved again, the record keeps the earliest conversation in front; a clear before the first message tells nothing.
  await prompt(next, "!say SECOND-HOME");
  await idle(moved.id);
  const { agent: third } = await conn.request(Agents.migrate, { agentId: moved.id, backend: "mock" });
  const again = hub.session(third.mainSessionId);
  const whole = hub.state.blobs.get(again.rec.migratedFrom!.ref)!.toString("utf8");
  assert.ok(whole.indexOf("REMEMBER-THE-RED-COAT") >= 0 && whole.indexOf("REMEMBER-THE-RED-COAT") < whole.indexOf("SECOND-HOME"), "the earliest first");
  await conn.request(Boundaries.clear, { sessionId: again.id });
  assert.equal(again.rec.migrationPending, undefined);
  await prompt(again.id, "!echo");
  assert.doesNotMatch(said.get(again.id)!, /switched from the conversation|xsb-handoff|SECOND-HOME/, "a cleared context is told nothing");
  console.log("ok backend switch: in place without records, a new conversation with them");
}
// The desktop archive and ordinary ACP clients share identity, history and availability.
{
  const session = await create("mock");
  const { agentId, id: sessionId } = session;
  await prompt(sessionId, "!say KEPT-IN-ARCHIVE");
  const membership = (archived: boolean) => conn.request(ConversationArchive.update, { agentId, archived });
  const listed = async (includeArchived = false) => (await conn.request<{ agents: AgentInfo[] }>(Agents.list, { includeArchived })).agents.find(a => a.id === agentId);
  assert.deepEqual(await conn.request(ConversationArchive.get), { autoArchive: true });
  assert.deepEqual(await conn.request(ConversationArchive.set, { autoArchive: false }), { autoArchive: false });
  assert.ok((await membership(true)).agent.archivedAt);
  assert.equal(await listed(), undefined);
  const page = await conn.request(History.page, { sessionId });
  assert.ok(page.updates.some((u: any) => u.content?.text?.includes("KEPT-IN-ARCHIVE")));
  assert.ok((await listed(true))?.archivedAt, "reading records does not restore them");
  await prompt(sessionId, "!say CONTINUED-FROM-CLI");
  assert.equal((await listed())?.mainSessionId, sessionId, "a new caller's input restores the same conversation");
  await conn.request(ConversationArchive.set, { autoArchive: true });
}
// A conversation's icon is the user's to choose, kept with the agent and told to every observer.
{
  const updated: any[] = [];
  conn.onNotification(Agents.update, ({ agent }) => updated.push(agent));
  const { agent } = await conn.request(Agents.set, { agentId: root.agentId, avatar: "animal-fox" });
  assert.equal(agent.avatar, "animal-fox");
  assert.equal(hub.state.agents.get(root.agentId)!.avatar, "animal-fox");
  await until("icon broadcast", () => updated.some((a) => a.id === root.agentId && a.avatar === "animal-fox"));
  await assert.rejects(conn.request(Agents.set, { agentId: root.agentId, avatar: "../x" }), /bundled avatar/);
  assert.equal((await conn.request(Agents.set, { agentId: root.agentId, avatar: "" })).agent.avatar, undefined);
  console.log("ok conversation icon");
}
// User titles persist, are broadcast, and win over backend suggestions even when renamed during a turn.
{
  const session = await create("mock");
  const updates: any[] = [];
  const observer = await client("rename observer", { _meta: { [Agents.capability]: {} } });
  observer.onNotification(Agents.update, ({ agent }) => updates.push(agent));
  const set = (title: unknown, extra = {}) => conn.request(Agents.set, { agentId: session.agentId, title, ...extra });
  await prompt(session.id, "!titlelater 100 First generated title\n!say READY");
  await until("automatic title published after idle", () => !session.busy && updates.some(a => a.id === session.agentId && a.name === "First generated title"));
  assert.equal(session.rec.title, "First generated title");
  await prompt(session.id, "!title Automatic title");
  assert.equal(hub.agentInfo(hub.agent(session.agentId)).name, "Automatic title");
  const running = prompt(session.id, "!sleep 500\n!title Late automatic title\n!say FINISHED");
  await until("rename turn running", () => hub.session(session.id).current?.started);
  const turn = hub.session(session.id).current;
  const { agent } = await set("  用户指定的名称  ");
  assert.equal(agent.name, "用户指定的名称");
  assert.equal(hub.session(session.id).current, turn, "renaming keeps the current turn");
  await until("rename broadcast", () => updates.some(a => a.id === session.agentId && a.name === agent.name));
  assert.equal((await running).stopReason, "end_turn");
  assert.match(said.get(session.id)!, /FINISHED/);
  assert.equal(hub.session(session.id).rec.title, agent.name, "late backend title cannot overwrite the user's title");
  for (const title of ["", "   ", "x".repeat(65), 42, null]) await assert.rejects(set(title), /title must be/);
  await assert.rejects(set("", { avatar: "animal-fox" }), /title must be/);
  assert.equal(hub.agent(session.agentId).avatar, undefined, "invalid rename changes nothing else");
  assert.equal((await conn.request<{ agents: AgentInfo[] }>(Agents.list)).agents.find(a => a.id === session.agentId)?.name, agent.name);
  assert.equal((await conn.request<{ sessions: { sessionId: string; title: string }[] }>("session/list", {})).sessions.find(s => s.sessionId === session.id)?.title, agent.name);
  const replay = new State(hub.paths);
  assert.equal(replay.sessions.get(session.id)?.title, agent.name);
  assert.equal(replay.sessions.get(session.id)?.titleEdited, true);
  const empty = await create("mock");
  await conn.request(Agents.set, { agentId: empty.agentId, title: "Named before chatting" });
  await prompt(empty.id, "!say FIRST MESSAGE");
  assert.equal(hub.session(empty.id).rec.title, "Named before chatting");
  const explicit = await conn.request("session/new", { title: "Title chosen on creation", _meta: { [Agents.backendKey]: "mock" } });
  await prompt(explicit.sessionId, "!title Backend title");
  assert.equal(hub.session(explicit.sessionId).rec.title, "Title chosen on creation");
  observer.close();
  console.log("ok conversation rename: persistence, broadcasts, backend titles and running turn");
}
// The sidebar orders a workspace's conversations by the user's last message; nothing else moves a conversation up.
{
  const older = await create("mock");
  const newer = await create("mock");
  const info = (id: string) => hub.agentInfo(hub.agent(id));
  assert.equal(info(newer.agentId).promptedAt, undefined, "no message yet");
  await prompt(older.id, "!say FIRST");
  await prompt(newer.id, "!say SECOND");
  const first = info(older.agentId).promptedAt!, second = info(newer.agentId).promptedAt!;
  assert.ok(first && second && first <= second);
  await prompt(older.id, "!say AGAIN");
  const again = info(older.agentId).promptedAt!;
  assert.ok(again >= second, "the latest message moves its conversation first");
  await conn.request(Agents.set, { agentId: newer.agentId, title: "Renamed later" });
  assert.equal(info(newer.agentId).promptedAt, second, "renaming is no message");
  const replay = new State(hub.paths);
  assert.equal(replay.sessions.get(older.id)?.promptedAt, again);
  console.log("ok conversations ordered by the user's last message");
}
// 5. The user's word never waits. To a generic backend that holds what comes while it works, it goes in when
// the work it does is done, and the turn goes on with it: one turn, answered when the message is inserted.
{
  const turn = prompt(a, "!sleep 600\n!say FIRST");
  await until("a running", () => hub.session(a).current?.started);
  const second = conn.turn(a, "!say SECOND");
  assert.equal((await turn).stopReason, "end_turn");
  assert.equal((await second).stopReason, "end_turn");
  assert.match(said.get(a)!, /FIRST\n[^]*SECOND/);
  const steered = received(root.agentId).find((i) => i.text === "!say SECOND")!;
  assert.equal(steered.origin.steered, true);
  console.log("ok 5 the user's word into held work");
}

// 6. To a priority-prompt backend (as the pinned Claude/Codex adapters do), it goes in at once, and the work goes on with it.
{
  const c = (await create("steerable")).id;
  const turn = prompt(c, "!waitForInput\n!say END");
  await until("first prompt inserted", () => hub.session(c).current?.first.in);
  const originalTurn = hub.session(c).current;
  await conn.request("session/prompt", { sessionId: c, prompt: [{ type: "text", text: "!say MID" }] });
  assert.ok(originalTurn?.inputs.some(i => i.in && i.content.some(b => b.type === "text" && b.text === "!say MID")), "the standard prompt was inserted under its original Hub turn");
  assert.equal((await turn).stopReason, "end_turn");
  assert.match(said.get(c)!, /MID\nEND/);
  console.log("ok 6 the user's word steered in");
}

// 9. Permission: the hub decides nothing; a backend that asks is answered by a human.
{
  const before = permissionAsked;
  await prompt(a, "!perm");
  assert.equal(permissionAsked, before + 1);
  assert.match(said.get(a)!, /perm: selected yes/);

  // A client that cannot answer (a script: it serves no such request) is passed over for one that can.
  const script = await client("script");
  let heard = "";
  script.updates.push((_, update) => {
    if (update.sessionUpdate === "agent_message_chunk") heard += update.content.text;
  });
  const own = (await script.request("session/new", { cwd: project, mcpServers: [], _meta: { [Agents.backendKey]: "mock" } })).sessionId;
  await script.turn(own, "!perm");
  assert.equal(permissionAsked, before + 2);
  assert.match(heard, /perm: selected yes/);
  // With nobody connected who can, the turn the script waits for is not left hanging: its request is declined.
  conn.close();
  await sleep(50);
  await script.turn(own, "!perm");
  assert.match(heard, /perm: cancelled/);
  script.close();
  conn = await connect();
  console.log("ok 9 permissions go to a human");
}

// Standing instructions also reach ACP backends without a system-prompt capability.
{
  const session = await create("bare");
  await prompt(session.id,"hi");
  assert.match(said.get(session.id)!,/A conversation runs at most one turn at a time/);
  said.set(session.id,"");
  await prompt(session.id,"again");
  assert.equal(said.get(session.id),"echo: again\n");
}
// 14. An agent without ACP, wrapped by test/serve-adapter.ts, goes through the same chain as the others.
{
  const e = (await create("wrapped")).id;
  await prompt(e, "hello");
  assert.match(said.get(e)!, /third party \(instructed\) heard: hello/);

  // It has no steering of its own: the wrapper holds what comes while it works, and gives it after, in the same turn.
  const turn = prompt(e, "wait 600");
  await until("e running", () => hub.session(e).current?.started);
  const more = conn.turn(e, "change of plan");
  assert.equal((await turn).stopReason, "end_turn");
  await more;
  assert.match(said.get(e)!, /heard: wait 600\n[^]*heard: change of plan/);

}
// 20. A client that shows transcripts opts in to its own input: it learns when its message got into the conversation.
{
  const echoing = await client("echoing", { _meta: { [OriginExt.capability]: {} } });
  const seen: string[] = [];
  echoing.updates.push((_, update) => {
    if (update.sessionUpdate === "user_message_chunk") seen.push(`in ${update.messageId}${update._meta[OriginExt.key].steered ? " steered" : ""}`);
    if (update.sessionUpdate === "agent_message_chunk" && /ONE|TWO/.test(update.content.text)) seen.push(`out ${update.content.text.trim()}`);
  });
  const sessionId = (await echoing.request("session/new", { cwd: project, mcpServers: [], _meta: { [Agents.backendKey]: "steerable" } })).sessionId;
  const mine = (messageId: string) => ({ [OriginExt.key]: { messageId } });
  const first = echoing.turn(sessionId, "!sleep 300\n!say ONE", mine("mine-1"));
  await until("first turn running", () => seen.includes("in mine-1"));
  // The user's word never waits behind work: a second prompt while it works goes into it. Each is answered with the
  // id it was given, once it is inserted.
  const second = echoing.turn(sessionId, "!say TWO", mine("mine-2"));
  assert.deepEqual(await echoing.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "!say MID" }], _meta: mine("mine-3") }), { messageId: "mine-3" });
  await Promise.all([first, second]);
  assert.deepEqual(seen.filter((l) => l.startsWith("in")), ["in mine-1", "in mine-2 steered", "in mine-3 steered"]);
  assert.deepEqual(seen.filter((l) => l.startsWith("out")).sort(), ["out ONE", "out TWO"]);
  // None of them was ever queued: the ledger has them seen, and never "queued".
  for (const id of ["mine-1", "mine-2", "mine-3"]) await until(`${id} inserted`, () => hub.state.ledger.get(id)?.state === "inserted");
  const ledger = [...hub.state.sessions.keys()].flatMap((id) => [...hub.state.events(sessionStream(id))])
    .flatMap(({ event }) => event.type === "xsb.ledger.marked" ? [(event.data as any).entry] : []).filter((e: any) => e.messageId.startsWith("mine-"));
  assert.ok(!ledger.some((e: any) => e.state === "queued"), "the user's word is never queued");
  // An agent has one conversation: another client's new session of it is that one. A client that did not opt in is not
  // sent its own input, as in plain ACP.
  const quiet = (await create("steerable")).id;
  assert.notEqual(quiet, sessionId);
  await prompt(quiet, "!say THREE");
  assert.ok(!inputs.get(quiet)?.some((i) => i.text.includes("THREE")));
  echoing.close();
  console.log("ok 20 own input, echoed when it becomes a turn");
}

// 21. Input is content blocks, not only text. An image reaches a backend that reads images as it is; another is told one was there.
{
  const picture = [{ type: "text", text: "look" }, { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }, { type: "resource_link", uri: "file:///tmp/notes.md", name: "notes.md" }];
  const sighted = (await create("steerable")).id;
  await conn.request("session/prompt", { sessionId: sighted, prompt: picture });
  await until("the image read", () => /echo: look \| <image image\/png> \| <resource_link file:\/\/\/tmp\/notes\.md>/.test(said.get(sighted)!));
  const blind = (await create()).id;
  await conn.request("session/prompt", { sessionId: blind, prompt: picture });
  await until("the image named", () => /echo: look \| \[An image \(image\/png\) was attached here; you cannot see images\.\] \| <resource_link/.test(said.get(blind)!));
  // What was sent is what the transcript keeps, whatever the backend could read.
  // b's one conversation has more before: the last input is this one.
  const kept = records(hub.state, blind).map((r: any) => r.update).filter((u: any) => u.sessionUpdate === "user_message_chunk").slice(-3);
  assert.deepEqual(kept.map((u: any) => u.content.type), ["text", "image", "resource_link"]);
  assert.equal(new Set(kept.map((u: any) => u.messageId)).size, 1);
  console.log("ok 21 images and files in input");
}

/** Queues a user task behind whatever the conversation is doing, as a prompt from another client would. */
const queueUser = (to: LiveSession, text: string): { task: Task; messageId: string } => {
  const messageId = randomUUID();
  void hub.delivery.fromUser(to, [{ type: "text", text }], { kind: "user", messageId }).catch(() => {});
  return { task: hub.kernel.openTask(to.id)!, messageId };
};
// 37. User stop withdraws the accepted backlog on every backend; new work is a separate turn.
{
  for (const backend of ["mock", "steerable"]) {
    const session=await create(backend), agentId=session.agentId, sessionId=session.id;
    const work = queueUser(session, "!sleep 3000\n!say OLD-RUN");
    await until("old work inserted", () => session.current?.inserted);
    const queued = queueUser(session, "!say OLD-QUEUE"), later = queueUser(session, "!say OLD-LATER");
    conn.notify("session/cancel", { sessionId });
    // Same connection preserves the boundary: this prompt arrives after stop, while confirmation can still be pending.
    await conn.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "!say FRESH-WORK" }] });
    await until("fresh work completed", () => answered(agentId).includes("FRESH-WORK") && !session.busy);
    await until("all old tasks cancelled", () => [work, queued, later].every(({ task }) => hub.state.tasks.get(task.id)?.status === "cancelled"));
    assert.ok(!received(agentId).some((i) => i.origin?.messageId === queued.messageId || i.origin?.messageId === later.messageId));
    assert.doesNotMatch(answered(agentId), /OLD-RUN|OLD-QUEUE|OLD-LATER/);
    assert.equal([...hub.state.mail.values()].some(m => m.to.sessionId === sessionId), false, "no old input is left to wake it");
    await idle(agentId);
  }
  console.log("ok 37 user stop withdraws the backlog and accepts new work");
}

// 12. Hub failures identify the backend; ACP provider errors preserve their original response.
{
  const fails = async (backend: string, code: number, reason: string | undefined, message: RegExp): Promise<void> => {
    let error: any;
    try {
      const session=await create(backend);
      await prompt(session.id,"hi");
    } catch (e) {
      error = e;
    }
    assert.ok(error, `${backend} should fail`);
    assert.deepEqual([error.code, error.data?.reason], [code, reason], error.message);
    assert.match(error.message, message);
  };
  await fails("nowhere", -33103, "backend_unknown", /no backend named "nowhere".*Known: claude, codex, mock/);
  await fails("missing", -33101, "backend_not_installed", /"xsb-no-such-command".*does not install/);
  await fails("crashing", -33102, "backend_start_failed", /exited \(3\).*license expired/);
  await fails("from-the-future", -33104, "backend_incompatible", /speaks ACP v9/);
  // An agent that speaks only ACP v1 (as Gemini CLI and Grok do) is not one the hub can run.
  await fails("old", -33104, "backend_incompatible", /speaks ACP v1/);
  await fails("signed-out", -32000, undefined, /^Authentication required$/);
  console.log("ok 12 error codes");
}

// 40. Confirmed stops keep the backend conversation, image context and tool bridge.
{
  for (const backend of ["mock", "steerable"]) {
    const session = await create(backend), agentId=session.agentId, sessionId=session.id;
    const image = { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" };
    const boundaries = () => records(hub.state, sessionId)
      .map((r: any) => r.update._meta?.[Boundaries.key]).filter(Boolean);
    const boundaryCount = boundaries().length;
    let backendId: string | undefined, bridgeToken: string | undefined;
    for (let n = 0; n < 3; n++) {
      const blocks = [{ type: "text", text: "!sleep 3000\n!say MUST-NOT-RUN" },
        ...(backend === "steerable" && n === 0 ? [image] : [])];
      await conn.request("session/prompt", { sessionId, prompt: blocks });
      await until("context work inserted", () => session.current?.inserted);
      backendId ??= session.rec.backendSessionId;
      bridgeToken ??= session.bridgeToken;
      conn.notify("session/cancel", { sessionId });
      await until("context work stopped", () => !session.busy);
      assert.equal(session.rec.backendSessionId, backendId);
      assert.equal(session.bridgeToken, bridgeToken);
      assert.notEqual(session.rec.renew, "stopped");
      const before = answered(agentId).length;
      await prompt(sessionId, `!images\n!say CONTEXT-AFTER-${n}`);
      await idle(agentId);
      assert.match(answered(agentId).slice(before), new RegExp(`CONTEXT-AFTER-${n}`));
      assert.doesNotMatch(answered(agentId), /work was stopped|revoked|MUST-NOT-RUN/);
      if (backend === "steerable") assert.ok(answered(agentId).includes(`images: ["${image.data}"]`), "original image bytes remain in backend context");
      assert.equal(session.rec.backendSessionId, backendId);
      assert.equal(session.bridgeToken, bridgeToken);
      assert.equal(boundaries().length, boundaryCount, "normal stop adds no summary handoff boundary");
    }
  }
  console.log("ok 40 repeated stops preserve context, images and the tool bridge");
}

// 41. Tools can observe runtime turns without posting prompts or waking an agent.
{
  const session = await create(), agentId=session.agentId, sessionId=session.id;
  const scoped = hub.withToolContext({ type: 'stdio', name: 'browser', command: 'browser' }, session);
  assert.ok(scoped.type === 'stdio');
  const token = scoped.env!.find(e => e.name === ToolContext.tokenEnv)!.value;
  const socket = net.connect(paths.socket('mcp')); await new Promise(resolve => socket.once('connect', resolve));
  const watcher = new Connection(socket, socket, 'tool-context'), frames: any[] = [];
  watcher.onNotification(ToolContext.changed, frame => frames.push(frame));
  assert.equal((await watcher.request(ToolContext.attach, { token })).turnId, null);
  await conn.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: '!sleep 300\n!say FIRST' }] });
  await until('first runtime turn observed', () => frames.some(f => f.active));
  const first = (await watcher.request(ToolContext.current)).turnId;
  assert.ok(first); await idle(agentId);
  await until('runtime end observed', () => frames.some(f => !f.active && f.turns.some((t: any) => t.id === first && t.endedAt)));
  await conn.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: '!sleep 300\n!say SECOND' }] });
  await until('second runtime turn observed', () => frames.some(f => f.active && f.turnId !== first));
  const second = (await watcher.request(ToolContext.current)).turnId;
  assert.notEqual(second, first); await idle(agentId);
  assert.equal(received(agentId).length, 2, 'runtime notifications never become model input');
  await assert.rejects(watcher.request('_xsb/tool-events/publish', {}), /Method not found/);
  hub.rotateBridge(session);
  await assert.rejects(watcher.request(ToolContext.current), /revoked/);
  watcher.close();
  console.log('ok 41 runtime turn identity is read-only, changes between turns, and never wakes the model');
}

// 41b. An installed stdio plugin publishes its own Markdown into its conversation without starting a turn.
{
  const plugin = path.join(process.env.XSB_HOME!, "plugins", "audit-writer");
  fs.mkdirSync(plugin, { recursive: true });
  const fixture = fileURLToPath(new URL("./publication-plugin.ts", import.meta.url));
  fs.writeFileSync(path.join(plugin, ".mcp.json"), JSON.stringify({ mcpServers: { "audit-output": { command: "node", args: [fixture] } } }));
  try {
    const main = await create("publisher");
    const audit = { id: "inspection-12", project: "Station", checks: ["Lighting", "Signage"] };
    const publish = (probe?: string) => "!plugin inspection " + JSON.stringify({ ...audit, probe });
    await prompt(main.id, [publish(), publish(), ...["role", "tool", "lifecycle", "readOnly"].map(publish)].join("\n"));
    const reports = (publications.get(main.id) ?? []).filter(e => e.source.id === "audit-writer");
    assert.equal(reports.length, 1, "retrying the same plugin report does not duplicate it");
    const [report] = reports;
    assert.deepEqual(report.source, { kind: "plugin", id: "audit-writer", label: "audit-writer" }, "the host attributes the installed plugin");
    assert.equal(report.markdown, "## Station inspection\n\n- Lighting\n- Signage");
    const output = answered(main.agentId);
    assert.equal(output.split("published " + report.id).length - 1, 2, "both attempts got the same host receipt");
    for (const probe of ["role", "tool", "lifecycle"])
      assert.ok(output.includes("rejected " + probe + ": Expected a publication credential"), probe);
    assert.ok(output.includes("rejected readOnly: Unknown or revoked publication credential"));
    assert.equal(received(main.agentId).length, 1, "a publication starts no turn");
    const page = await conn.request(History.page, { sessionId: main.id });
    assert.deepEqual(page.updates.flatMap((u: SessionUpdate) => conversationEntry(u, main.id) ?? []).filter((e: ConversationEntry) =>
      e.source.id === "audit-writer"), reports, "the published entry is the same over ACP history and live updates");
    const other = await create("publisher");
    await prompt(other.id, publish());
    const [standalone] = publications.get(other.id)!;
    assert.equal(standalone.markdown, report.markdown);
    assert.notEqual(standalone.id, report.id, "the same idempotency key in another conversation has its own receipt");
    console.log("ok 41b installed MCP plugin publishes Markdown without starting a turn");
  } finally {
    fs.rmSync(plugin, { recursive: true, force: true });
  }
}

let refusedId: string;
// 42. A real ACP refusal recovers the same task/receipt; persistent refusals stop after a finite attempt.
{
  const session = await create("context-refusal"),sessionId=session.id;
  refusedId=sessionId;
  await conn.request("session/set_config_option", { sessionId, configId: "model", value: "chosen" });
  const end = await prompt(sessionId, "!model\n!say RECOVERED");
  assert.equal(end.stopReason, "end_turn");
  assert.match(answered(session.agentId), /RECOVERED/);
  assert.match(answered(session.agentId), /model: chosen/);
  assert.equal(received(session.agentId).length, 1, "one user-facing insertion receipt despite retry");
  assert.equal(session.rec.contextEpoch, 2);
  const own = [...hub.state.tasks.values()].filter(t => t.to.agentId === session.agentId);
  assert.equal(own.length, 1);
  assert.equal(own[0].status, "completed");
  assert.equal(session.rec.contextRecovery, undefined);

  const permanentId = (await create("context-refusal-always")).id;
  await assert.rejects(prompt(permanentId, "!say NEVER"), /Prompt is too long/);
  await idle(hub.session(permanentId).agentId);
  const permanent = hub.session(permanentId);
  assert.equal(permanent.rec.contextEpoch, 2, "initial attempt and one retry only");
  assert.equal(permanent.rec.contextRecovery?.attempts, 1);
  assert.equal([...hub.state.tasks.values()].filter(t => t.to.agentId === permanent.agentId).length, 1);
  console.log("ok 42 context refusal recovery preserves tasks and limits retries");
}

// 43. A handoff committed before the first prompt survives a hub crash/restart and is consumed exactly once.
{
  const session = hub.session(refusedId);
  await prompt(session.id, "!say KEEP-THIS-DECISION");
  hub.backends.stop(session.agentId);
  session.note("xsb.backend.released", { reason: "renewed", renew: true });
  await session.binding.ensure();
  assert.ok(session.rec.contextHandoffPending);
  const pending = session.rec.contextHandoffPending;
  await hub.shutdown(); conn.close();
  hub = new Hub(project); await hub.start(); conn = await connect();
  const resumed = refusedId; await conn.request("session/resume",{sessionId:resumed});
  assert.equal(hub.session(resumed).rec.contextHandoffPending, pending);
  const before = said.get(resumed)!.length;
  await prompt(resumed, "!echo\n!model");
  const handoff = said.get(resumed)!.slice(before);
  assert.match(handoff, /handoff[^]*KEEP-THIS-DECISION/);
  assert.match(handoff, /model: chosen/);
  assert.doesNotMatch(handoff, /previous_conversation|read_context/);
  const history = JSON.parse(await readOfferedHistory(hub.session(resumed), handoff));
  assert.equal(history.kind, "historical_messages");
  assert.ok(history.turns.some((turn: { reply: string }) => turn.reply.includes("KEEP-THIS-DECISION")));
  assert.equal(hub.session(resumed).rec.contextHandoffPending, undefined);
  console.log("ok 43 pending handoffs and selected model survive restart");
  // A migration handoff given before the restart is not given again after it.
  await conn.request("session/resume", { sessionId: migratedId });
  const beforeMigrated = said.get(migratedId)!.length;
  await prompt(migratedId, "!echo");
  assert.doesNotMatch(said.get(migratedId)!.slice(beforeMigrated), /对话交接｜/, "nor after a restart");
}
// A long conversation is renewed only past 80% of the window its backend reported, and a restart renews nothing:
// the window is kept with the usage, and one a record lacks is learned from the first response, not guessed.
for (const window of [true, false]) {
  const session = await create("mock");
  await prompt(session.id, "!usage 600000\n!say LONG");
  await idle(session.agentId);
  assert.equal(session.rec.renew, undefined, "600K of a 1M window is no renewal");
  assert.equal(session.rec.contextSize, 1_000_000);
  const backendId = session.rec.backendSessionId;
  // A window the backend never reported: what a model change leaves.
  if (!window) session.note("xsb.config.selected", { selected: session.rec.selectedConfig ?? {}, model: { used: session.rec.used } });
  await hub.shutdown(); conn.close();
  hub = new Hub(project); await hub.start(); conn = await connect();
  await conn.request("session/resume", { sessionId: session.id });
  await prompt(session.id, "!say AFTER-RESTART");
  const rec = hub.session(session.id).rec;
  assert.equal(rec.backendSessionId, backendId, "the first turn after a restart goes on in the same backend session");
  assert.equal(rec.renew, undefined);
  const kinds = records(hub.state, session.id).flatMap((r: any) => r.update?._meta?.[Boundaries.key]?.kind ?? []);
  assert.deepEqual(kinds, [], "no boundary");
}
console.log("ok renewal needs a reported window, and a restart renews nothing");
// Past the limit, the backend compacts the conversation in its own session before the next input; a new backend
// session with a handoff only when that fails. A refusal as too long is compacted the same way, then given again.
{
  const kinds = (s: LiveSession) => records(hub.state, s.id).flatMap((r: any) => r.update?._meta?.[Boundaries.key]?.kind ?? []);
  const shown = (s: LiveSession) => records(hub.state, s.id).map((r: any) => JSON.stringify(r.update)).join("\n");
  for (const [backend, compacts] of [["compacting", true], ["compact-fails", false]] as const) {
    const session = await create(backend);
    await prompt(session.id, "!usage 850000\n!say LONG");
    await idle(session.agentId);
    const backendId = session.rec.backendSessionId;
    assert.equal(session.rec.compact, true, "past 80% of the window the next input is compacted first");
    assert.equal(session.rec.renew, undefined);
    assert.equal(backendId !== undefined, true);
    await prompt(session.id, "!say NEXT-AFTER-LIMIT");
    assert.match(said.get(session.id)!, /NEXT-AFTER-LIMIT/);
    const rec = hub.session(session.id).rec;
    assert.equal(rec.compact, undefined);
    if (compacts) {
      assert.equal(rec.backendSessionId, backendId, "compaction keeps the backend session");
      assert.deepEqual(kinds(session), ["compacted"]);
      assert.equal(hub.session(session.id).feed.controls().used !== undefined && hub.session(session.id).feed.controls().used! < 100000, true);
    } else {
      assert.notEqual(rec.backendSessionId, backendId, "a failed compaction goes on in a new backend session");
      assert.deepEqual(kinds(session), ["renewed"]);
    }
    assert.doesNotMatch(shown(session), /\/compact/, "the command itself is not shown");
  }
  const refused = await create("compacting-refusal");
  await prompt(refused.id, "!say AFTER-REFUSAL");
  assert.match(said.get(refused.id)!, /AFTER-REFUSAL/);
  assert.deepEqual(kinds(refused), ["compacted"], "a refusal is compacted, then the input is given again");
  assert.equal(hub.session(refused.id).rec.renew, undefined);
  console.log("ok compaction first: past the limit and on a refusal, a new backend session only when it fails");
}

// 43b. A new conversation's backend session is opened for its settings and given nothing: one that cannot be resumed
// is replaced without a boundary, keeping the settings chosen. One that was given input and cannot be resumed says so.
{
  const { sessionId } = await conn.request("session/new", { cwd: project, mcpServers: [], _meta: { [Agents.backendKey]: "forgetful" } });
  const controls = await conn.request(SessionControls.get, { sessionId, discover: true });
  const agentId = hub.session(sessionId).agentId;
  assert.ok(Array.isArray(controls.configOptions) && controls.configOptions.length, "settings before the first message");
  assert.equal(hub.session(sessionId).rec.backendFresh, true);
  await conn.request("session/set_config_option", { sessionId, configId: "model", type: "id", value: "x" });
  assert.equal(hub.session(sessionId).rec.selectedConfig?.model, "x");
  const boundaries = () => records(hub.state, sessionId)
    .map((r: any) => r.update?._meta?.["dev.xsb/boundary"]?.kind).filter(Boolean);
  hub.backends.stop(agentId);
  await prompt(sessionId, "!say USED\n!model");
  assert.deepEqual(boundaries(), [], "nothing to hand over");
  assert.match(said.get(sessionId)!, /model: x/, "the choice made before the first message holds");
  assert.equal(hub.session(sessionId).rec.backendFresh, undefined);
  assert.equal(hub.session(sessionId).rec.conversed, true);
  hub.backends.stop(agentId);
  await prompt(sessionId, "!say AGAIN");
  assert.deepEqual(boundaries(), ["not_restored"]);
  const restoredInput = received(agentId).at(-1)!.text;
  assert.ok(!restoredInput.includes("USED"), "missing old context is not reconstructed as a handoff");
  console.log("ok 43b a new conversation's backend session, given nothing");
}

// 43c. A setting the backend no longer offers is dropped; it does not undo a resume that worked.
{
  const s = hub.session(a);
  s.note("xsb.config.selected", { selected: { ...s.rec.selectedConfig, effort: "extreme" } });
  const before = s.rec.backendSessionId;
  const boundaries = records(hub.state, a).filter((r: any) => r.update?._meta?.["dev.xsb/boundary"]).length;
  hub.backends.stop(s.agentId);
  await prompt(a, "!say AFTER-UPDATE");
  assert.equal(hub.session(a).rec.backendSessionId, before);
  assert.equal(hub.session(a).rec.selectedConfig?.effort, undefined);
  assert.equal(records(hub.state, a).filter((r: any) => r.update?._meta?.["dev.xsb/boundary"]).length, boundaries);
  console.log("ok 43c a lost setting does not break the resume");
}

// 44. A stop keeps the backend process: tools attached in the stopped turn stay attached, the next turn runs on it.
{
  const session = await create("mock"),sessionId=session.id;
  await session.binding.ensure();
  const originalId = session.rec.backendSessionId, oldToken = session.bridgeToken;
  const scoped = hub.withToolContext({ type: "stdio", name: "browser", command: "browser" }, session);
  assert.ok(scoped.type === "stdio");
  const socket = net.connect(paths.socket("mcp")); await new Promise(resolve => socket.once("connect", resolve));
  const tools = new Connection(socket, socket, "tools");
  await tools.request(ToolContext.attach, { token: scoped.env!.find(e => e.name === ToolContext.tokenEnv)!.value });
  await conn.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "!sleep 5000\n!say MUST-NOT-RESUME" }] });
  conn.notify("session/cancel", { sessionId });
  await idle(session.agentId);
  assert.equal(session.bridgeToken, oldToken);
  assert.equal(session.rec.backendSessionId, originalId);
  await conn.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "!say NEW-TURN\n!sleep 500" }] });
  assert.equal(session.current?.started, true);
  assert.equal((await tools.request(ToolContext.current)).turnId, session.current?.id, "the same tools see the new turn");
  tools.close();
  await idle(session.agentId);
  assert.doesNotMatch(answered(session.agentId), /MUST-NOT-RESUME/);
  assert.match(answered(session.agentId), /NEW-TURN/);
  console.log("ok 44 a stop keeps the backend process for the next turn");
}

// Queue controls cross the real ACP connection: an input that waits behind one being sent can be cancelled until it
// is sent; the one the backend already has cannot.
{
  const session = await create();
  const running = prompt(session.id, "!sleep 2500\n!say USER-WORK");
  await until("running turn for queue controls", () => session.current?.inserted);
  const one = queueUser(session, "!say FIRST-QUEUE");
  const queueView = (id: string) => records(hub.state, session.id)
    .map(r => r.update?._meta?.[MessageDelivery.key]).filter(v => v?.messageId === id).at(-1);
  await until("first input being sent", () => queueView(one.messageId)?.state === "sending");
  const two = queueUser(session, "!say MUST-NOT-SEND");
  await until("second input waiting", () => queueView(two.messageId)?.canCancel);
  assert.equal(queueView(two.messageId)?.state, "waiting");
  assert.equal(queueView(one.messageId)?.canCancel, false);
  await assert.rejects(conn.request(MessageDelivery.cancel, { sessionId: session.id, messageId: one.messageId }), /no longer queued/);
  await conn.request(MessageDelivery.cancel, { sessionId: session.id, messageId: two.messageId });
  await until("queued cancellation committed", () => hub.state.ledger.get(two.messageId)?.state === "discarded_unseen");
  assert.equal(hub.state.tasks.get(two.task.id)?.status, "running", "taking back more of the running task leaves the task alone");
  await running;
  await until("first queued input inserted", () => hub.state.ledger.get(one.messageId)?.state === "inserted");
  await idle(session.agentId);
  assert.match(answered(session.agentId), /FIRST-QUEUE/);
  assert.ok(!received(session.agentId).some(i => i.text.includes("MUST-NOT-SEND")));
  console.log("ok queued input cancellation over ACP v2");
}

// ACP v2 plans: the hub keeps the backend session's current to-dos, shows them live and on attach, and drops them with
// that backend session. A Markdown plan is conversation: its last revision in a run stays in history.
{
  const session = await create(), live: any[] = [];
  conn.updates.push((id, update) => { if (id === session.id && update.sessionUpdate.startsWith("plan_")) live.push(update); });
  const items = (status: string) => ({ type: "items", planId: "plan", entries: [
    { content: "Read", status: "completed", priority: "medium" }, { content: "Write", status, priority: "medium" }] });
  const update = (u: object) => `!update ${JSON.stringify(u)}`;
  await prompt(session.id, [
    update({ sessionUpdate: "plan_update", plan: items("pending") }),
    update({ sessionUpdate: "plan_update", plan: { type: "markdown", planId: "approved", content: "# Plan" } }),
    update({ sessionUpdate: "plan_update", plan: items("in_progress") }),
    update({ sessionUpdate: "plan_update", plan: { type: "markdown", planId: "approved", content: "# Plan\n\nRead, then write." } }),
    update({ sessionUpdate: "plan_removed", planId: "approved" }),
    update({ sessionUpdate: "plan_removed", planId: "unknown" }),
  ].join("\n"));
  assert.deepEqual(Object.values(session.rec.plans ?? {}), [items("in_progress")], "each to-do list is replaced whole and removed by its id; Markdown plans are none");
  assert.equal(live.length, 6, "every plan update is shown live");
  // Claude gives each approved plan the same planId: one in a later run is another plan.
  await prompt(session.id, update({ sessionUpdate: "plan_update", plan: { type: "markdown", planId: "approved", content: "# Next plan" } }));
  const page = await conn.request(History.page, { sessionId: session.id });
  assert.deepEqual(page.plans, [items("in_progress")], "an attaching client is given the current to-dos");
  assert.deepEqual(page.updates.filter((u: any) => u.sessionUpdate.startsWith("plan_")).map((u: any) => [u.sessionUpdate, u.plan?.content]),
    [["plan_update", "# Plan\n\nRead, then write."], ["plan_update", "# Next plan"]], "replaced to-dos are not history; each Markdown plan is, in its last revision");
  // They are saved: after a restart the resumed backend session still shows them.
  const replay = new State(hub.paths);
  assert.deepEqual(replay.sessions.get(session.id)?.plans, session.rec.plans);
  live.length = 0;
  await conn.request(Boundaries.clear, { sessionId: session.id });
  assert.equal(session.rec.plans, undefined, "a cleared context holds none of the old backend session's plans");
  assert.deepEqual(live, [{ sessionUpdate: "plan_removed", planId: "plan" }]);
  assert.equal((await conn.request(History.page, { sessionId: session.id })).plans, undefined);
  assert.equal((await conn.request(History.page, { sessionId: session.id })).updates.filter(isMarkdownPlan).length, 2, "Markdown plans outlive their backend session");
  console.log("ok ACP v2 plans: to-dos kept whole, shown live and on attach, dropped with their backend session; Markdown plans stay in history");
}

await hub.shutdown();
fs.rmSync(project, { recursive: true, force: true });
console.log("e2e: ok");
process.exit(0);
