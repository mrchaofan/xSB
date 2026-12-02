import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Agents, BackgroundRequest, ConversationArchive, Boundaries, Connection, History, Question, RunExt, SessionControls, TurnExt } from "@xsb/protocol";
import type { ElicitationResponse, PermissionResponse } from "@xsb/protocol";
import { Hub } from "../src/hub.ts";
import { Paths } from "../src/paths.ts";
import { F } from "../src/state.ts";
import { Store } from "@xsb/store";

const form = { message: "Choose storage", requestedSchema: {
  type: "object", properties: { question_0: { type: "string", oneOf: [{ const: "sqlite", title: "SQLite" }, { const: "pg", title: "Postgres" }] } }, required: ["question_0"],
} };
async function until(check: () => unknown) {
  for (let n = 0; n < 500; n++) { if (check()) return; await new Promise(r => setTimeout(r, 10)); }
  throw Error("Timed out");
}
async function setup(t: any, backend = "claude", extraArgs: string[] = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xsb-native-ask-"));
  const previous = process.env.XSB_HOME;
  process.env.XSB_HOME = path.join(dir, "home"); fs.mkdirSync(process.env.XSB_HOME);
  const spec = { command: process.execPath, args: [fileURLToPath(new URL("./mock-agent.ts", import.meta.url)), ...extraArgs] };
  fs.writeFileSync(path.join(process.env.XSB_HOME, "config.json"), JSON.stringify({ version: 1, backends: { claude: spec, codex: spec } }));
  const hub = new Hub(dir); await hub.start();
  const socket = net.connect(hub.paths.socket("acp")); await new Promise(r => socket.once("connect", r));
  const client = new Connection(socket, socket);
  const updates: any[] = [];
  client.onNotification("session/update", p => updates.push(p.update));
  await client.request("initialize", { protocolVersion: 2, info: { name: "forms", version: "0" }, capabilities: { elicitation: { form: {} }, _meta: { [Agents.capability]: {} } } });
  const { sessionId } = await client.request("session/new", { cwd: dir, mcpServers: [], _meta: { [Agents.backendKey]: backend } });
  t.after(async () => { await hub.shutdown(); client.close(); socket.destroy(); fs.rmSync(dir, { recursive: true, force: true }); if (previous === undefined) delete process.env.XSB_HOME; else process.env.XSB_HOME = previous; });
  const session = hub.session(sessionId);
  return { hub, client, session, updates, send: (prompt: string) => client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] }) };
}

test("restart scans legacy form history once and closes only outstanding cards", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xsb-form-index-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const before = new Hub(dir);
  const legacy = before.createConversation(), indexed = before.createConversation();
  before.createConversation();
  const archived = { ...legacy.rec, id: "historical", main: false, openForms: undefined };
  before.state.commit([{ file: F.sessions, rec: { op: "put", session: archived } }]);
  // A native form's card goes into the transcript with the session's index of open forms (Requests); a release from
  // before the index recorded the card alone.
  const card = (session: typeof legacy, q: Question) => session === legacy
    ? session.feed.emit({ sessionUpdate: "session_info_update", _meta: { [Question.key]: q } })
    : (before.requests as any).record(session, q);
  const outstanding: Question = { id: "pending", state: "open", source: "acp", turnId: "t", delivery: "async",
    questions: [{ question: "Which?", kind: "text" }] };
  const answered: Question = { ...outstanding, id: "answered" };
  legacy.save({ openForms: undefined });
  for (const session of [legacy, indexed]) before.state.atomic(() => {
    card(session, outstanding);
    card(session, answered);
    card(session, { ...answered, state: "answered", answers: ["A"] });
    session.save({ title: "A conversation" });
  });
  assert.deepEqual(indexed.rec.openForms, [outstanding]);
  before.state.compact();
  await before.shutdown();

  const fullReads = t.mock.method(Store.prototype, "read");
  const scans = t.mock.method(Store.prototype, "readBackwardEntries");
  const snapshots = t.mock.method(Store.prototype, "compact");
  for (let start = 0; start < 2; start++) {
    for (const mock of [fullReads, scans, snapshots]) mock.mock.resetCalls();
    const hub = new Hub(dir);
    const store = hub.state.store;
    try {
      await hub.start();
      assert.deepEqual(fullReads.mock.calls.filter(call => call.arguments[0].includes("/sessions/")), []);
      assert.deepEqual(scans.mock.calls.map(call => call.arguments[0]), start === 0 ? [Paths.transcript(legacy.agentId, legacy.id)] : []);
      assert.equal(snapshots.mock.callCount(), start === 0 ? 1 : 0);
      assert.equal(hub.state.sessions.get(archived.id)?.createdAt, archived.createdAt);
      for (const session of [legacy, indexed]) {
        assert.deepEqual(hub.session(session.id).rec.openForms, []);
        const history = store.read(Paths.transcript(session.agentId, session.id)).map(row => row.update._meta[Question.key]);
        assert.deepEqual(history, [outstanding, answered, { ...answered, state: "answered", answers: ["A"] }, { ...outstanding, state: "cancelled" }]);
      }
    } finally { await hub.shutdown(); }
  }
});

test("a crash between the form index and its cancellation record settles the card exactly once", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xsb-form-wal-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const hub = new Hub(dir);
  const session = hub.createConversation();
  const q: Question = { id: "original", turnId: "ended", source: "acp", state: "open", questions: [] };
  (hub.requests as any).record(session, q);
  hub.state.store.failpoint = point => { if (point === "after-op-0") throw Error("interrupted cancellation"); };
  assert.throws(() => hub.requests.restart(), /interrupted cancellation/);
  const restarted = new Hub(dir);
  try {
    await restarted.start();
    assert.deepEqual(restarted.session(session.id).rec.openForms, []);
    const questions = restarted.state.store.read(Paths.transcript(session.agentId, session.id)).map(row => row.update._meta[Question.key]);
    assert.deepEqual(questions, [q, { ...q, state: "cancelled" }]);
  } finally { await restarted.shutdown(); }
});

test("an approval settled by another attached client withdraws the original card", async t => {
  const { hub, client, session, updates, send } = await setup(t);
  const socket = net.connect(hub.paths.socket("acp"));
  await new Promise(r => socket.once("connect", r));
  const other = new Connection(socket, socket);
  t.after(() => other.close());
  await other.request("initialize", { protocolVersion: 2, info: { name: "approver", version: "0" } });
  await other.request(History.page, { sessionId: session.id });
  let signal: AbortSignal | undefined;
  client.onRequest("session/request_permission", (request, ctx) => {
    assert.equal(request._meta[TurnExt.key].id, session.current?.id);
    signal = ctx.signal;
    return new Promise(resolve => signal!.addEventListener("abort", () => resolve({ outcome: { outcome: "cancelled" } }), { once: true }));
  });
  let choose: (() => void) | undefined;
  other.onRequest("session/request_permission", p => new Promise<PermissionResponse>(resolve => {
    choose = () => resolve({ outcome: { outcome: "selected", optionId: p.options[0].optionId } });
  }));
  await send("!perm");
  await until(() => signal && choose);
  await assert.rejects(client.request(ConversationArchive.update, { agentId: session.agentId, archived: true }),
    (error: any) => error.data?.reason === "archive_busy");
  choose!();
  await until(() => signal!.aborted && !session.busy);
  // The client can receive the result after the Hub has settled the turn.
  await until(() => updates.some(u => u.content?.text?.includes("perm: selected yes")));
});

test("closing the session withdraws its permission request from that client; another attached client answers", async t => {
  const { hub, client, session, send } = await setup(t);
  const socket = net.connect(hub.paths.socket("acp"));
  await new Promise(r => socket.once("connect", r));
  const other = new Connection(socket, socket);
  t.after(() => other.close());
  const seen: any[] = [];
  other.onNotification("session/update", p => seen.push(p.update));
  await other.request("initialize", { protocolVersion: 2, info: { name: "approver", version: "0" } });
  await other.request(History.page, { sessionId: session.id });
  let signal: AbortSignal | undefined, choose: (() => void) | undefined;
  client.onRequest("session/request_permission", (_, ctx) => { signal = ctx.signal; return new Promise(() => {}); });
  other.onRequest("session/request_permission", p => new Promise<PermissionResponse>(resolve => {
    choose = () => resolve({ outcome: { outcome: "selected", optionId: p.options[0].optionId } });
  }));
  await send("!perm");
  await until(() => signal && choose);
  await client.request("session/close", { sessionId: session.id });
  await until(() => signal!.aborted);
  choose!();
  await until(() => seen.some(u => u.content?.text?.includes("perm: selected yes")));
});

for (const backend of ["claude", "codex"]) test(`${backend} questions return on their ACP request and keep the same turn`, async t => {
  const { hub, client, session, updates, send } = await setup(t, backend);
  let asked: any, resolve!: (r: ElicitationResponse) => void;
  client.onRequest("elicitation/create", (p) => { asked = p; return new Promise(r => resolve = r); });
  await send("!elicit " + JSON.stringify(form));
  await until(() => asked);
  const turn = session.current!;
  const inputCount = turn.inputs.length;
  assert.equal(asked.sessionId, session.id);
  assert.equal(hub.agentInfo(hub.agent(session.agentId)).state, "requires_action");
  assert.equal(hub.agentInfo(hub.agent(session.agentId)).asking, true);
  assert.ok(updates.some(u => u._meta?.[Question.key]?.source === "acp"));
  resolve({ action: "accept", content: { question_0: "pg" } });
  await until(() => updates.some(u => u.sessionUpdate === "state_update" && u.state === "idle"));
  assert.ok(updates.some(u => u.content?.text?.includes('"question_0":"pg"')));
  const answered = updates.find(u => u._meta?.[Question.key]?.state === "answered")._meta[Question.key];
  assert.deepEqual(answered.answers, ["Postgres"]);
  assert.equal(session.toolContext().turns.at(-1)?.id, turn.id);
  assert.equal(turn.inputs.length, inputCount, "the response never became another prompt");
  assert.deepEqual(updates.filter(u => u.sessionUpdate === "state_update").map(u => u.state),
    ["running", "requires_action", "running", "idle"]);
  assert.equal(hub.agentInfo(hub.agent(session.agentId)).asking, undefined);
});

test("stop cancels the native form and fences a late answer from the next turn", async t => {
  const { client, session, updates, send } = await setup(t);
  let signal: AbortSignal | undefined, resolve!: (r: ElicitationResponse) => void;
  client.onRequest("elicitation/create", (_, ctx) => { signal = ctx.signal; return new Promise(r => resolve = r); });
  await send("!elicit " + JSON.stringify(form));
  await until(() => signal);
  client.notify("session/cancel", { sessionId: session.id });
  await until(() => !session.busy && signal!.aborted);
  await send("!sleep 80\n!say NEW WORK");
  const next = session.current!.id;
  resolve({ action: "accept", content: { question_0: "pg" } });
  await until(() => !session.busy);
  assert.ok(updates.some(u => u._meta?.[Question.key]?.state === "cancelled"));
  assert.ok(!updates.some(u => u._meta?.[Question.key]?.state === "answered"));
  assert.equal(session.toolContext().turns.at(-1)?.id, next);
});

test("invalid native answers cannot reach the backend as accepted choices", async t => {
  const { client, session, updates, send } = await setup(t);
  client.onRequest("elicitation/create", () => ({ action: "accept", content: { question_0: "not-an-option" } }));
  await send("!elicit " + JSON.stringify(form)); await until(() => !session.busy && updates.some(u => u.content?.text?.includes('native answer: {"action":"cancel"}')));
  assert.ok(updates.some(u => u.content?.text?.includes('native answer: {"action":"cancel"}')));
});

test("the backend receives no built-in ask server and retired answers expire", async t => {
  const { client, session, updates, send } = await setup(t);
  await send("!servers");
  await until(() => updates.some(u => u.sessionUpdate === "state_update" && u.state === "idle"));
  const names = updates.find(u => u.content?.text?.startsWith("servers: ")).content.text.trim().slice(9).split(", ");
  assert.ok(!names.includes("xsb"));

  const answer = { questionId: "retired", answers: ["Old answer"] };
  await assert.rejects(client.request("_dev.xsb/questions/answer", { sessionId: session.id, answer }), e => (e as { code: number }).code === -32601);
  assert.equal(session.current, undefined);
});

test("ordinary input cancels a blocking form and reaches the conversation as an ordinary prompt", async t => {
  const { client, session, updates, send } = await setup(t);
  let signal: AbortSignal | undefined;
  client.onRequest("elicitation/create", (_, ctx) => { signal = ctx.signal; return new Promise(() => {}); });
  await send("!elicit " + JSON.stringify(form));
  await until(() => signal);
  await send("Do this instead");
  await until(() => !session.busy && signal!.aborted);
  assert.ok(updates.some(u => u._meta?.[Question.key]?.state === "cancelled"));
  assert.ok(updates.some(u => u.content?.text?.includes("echo: Do this instead")));
});

test("an async Codex question leaves the turn running and accepts a reply on its original request", async t => {
  const { hub, client, session, updates, send } = await setup(t, "codex", ["--steering"]);
  let respond: ((answer: ElicitationResponse) => void) | undefined;
  client.onRequest("elicitation/create", (request) => {
    assert.equal(request._meta.codex.delivery, "async");
    return new Promise(r => { respond = r; });
  });
  await send("!elicitAsync " + JSON.stringify(form) + "\n!waitForInput\n!waitForInput\n!say ORIGINAL DONE");
  await until(() => respond);
  const original = session.current!;
  assert.equal(hub.agentInfo(hub.agent(session.agentId)).state, "running");
  assert.equal(hub.agentInfo(hub.agent(session.agentId)).asking, undefined);
  await send("!say independent input");
  assert.equal(session.current?.id, original.id);
  respond!({ action: "accept", content: { question_0: "pg" } });
  await until(() => updates.some(u => u.content?.text?.includes("native answer:")));
  assert.equal(session.current?.id, original.id);
  await send("!say finish this turn");
  await until(() => !session.busy);
  assert.equal(original.inputs.length, 3, "only the three explicit user prompts were submitted");
  assert.ok(!updates.some(u => u.sessionUpdate === "state_update" && u.state === "requires_action"));
  assert.equal(session.toolContext().turns.length, 1);
});

test("async forms stay independently answerable after idle; only the adapter starts the follow-up", async t => {
  const { client, session, updates, send } = await setup(t, "codex");
  const replies: ((answer: ElicitationResponse) => void)[] = [];
  client.onRequest("elicitation/create", () => new Promise(r => replies.push(r)));
  await send(Array(2).fill("!elicitAsync " + JSON.stringify(form)).join("\n"));
  await until(() => replies.length === 2 && !session.busy);
  await assert.rejects(client.request(ConversationArchive.update, { agentId: session.agentId, archived: true }),
    (error: any) => error.data?.reason === "archive_busy", "an async question still needs a person after idle");
  replies[1]({ action: "decline" });
  replies[0]({ action: "accept", content: { question_0: "pg" } });
  await until(() => updates.some(u => u.content?.text?.includes("native answer:")));
  const response = updates.find(u => u.content?.text?.includes("native answer:"));
  assert.equal(response._meta[RunExt.key].turnId, null);
  assert.equal(session.current, undefined);
  assert.equal(session.toolContext().turns.length, 1);
  const history = updates.flatMap(u => u._meta?.[Question.key] ?? []);
  assert.deepEqual(history.map(q => q.state), ["open", "open", "skipped", "answered"]);
  assert.equal(history[0].id, history[3].id);
  assert.equal(history[1].id, history[2].id);
});

test("closing and resuming an idle session on the same connection reopens the original async form", async t => {
  const { client, session, updates, send } = await setup(t, "codex");
  const calls: { id: string; signal: AbortSignal; reply: (r: ElicitationResponse) => void }[] = [];
  client.onRequest("elicitation/create", (p, ctx) => new Promise(reply => {
    calls.push({ id: p._meta[Question.key].id, signal: ctx.signal, reply });
  }));
  await send("!elicitAsync " + JSON.stringify(form));
  await until(() => calls.length === 1 && !session.busy);
  await client.request("session/close", { sessionId: session.id });
  await until(() => calls[0].signal.aborted);
  await client.request("session/resume", { sessionId: session.id });
  await until(() => calls.length === 2);
  assert.equal(calls[0].id, calls[1].id);
  calls[0].reply({ action: "decline" });
  calls[1].reply({ action: "accept", content: { question_0: "pg" } });
  await until(() => updates.some(u => u._meta?.[Question.key]?.state === "answered"));
  assert.ok(!updates.some(u => u._meta?.[Question.key]?.state === "skipped"));
});

for (const action of ["stop", "clear", "next turn"] as const) test(`idle async reply is fenced by ${action}`, async t => {
  const { client, session, updates, send } = await setup(t, "codex");
  let respond: ((answer: ElicitationResponse) => void) | undefined, signal: AbortSignal | undefined;
  client.onRequest("elicitation/create", (_, ctx) => { signal = ctx.signal; return new Promise(r => respond = r); });
  await send("!elicitAsync " + JSON.stringify(form));
  await until(() => respond && !session.busy);
  if (action === "stop") client.notify("session/cancel", { sessionId: session.id });
  if (action === "clear") await client.request(Boundaries.clear, { sessionId: session.id });
  if (action === "next turn") await send("!say NEW WORK");
  await until(() => signal!.aborted && updates.some(u => u._meta?.[Question.key]?.state === "cancelled"));
  respond!({ action: "accept", content: { question_0: "pg" } });
  await send("!say STILL HERE");
  await until(() => !session.busy && updates.some(u => u.content?.text?.includes("STILL HERE")));
  assert.ok(!updates.some(u => u._meta?.[Question.key]?.state === "answered" || u.content?.text?.includes("native answer:")));
});

const toolText = (updates: any[], prefix: string) => updates.flatMap(u => u.sessionUpdate === "tool_call_update" ? u.content ?? [] : [])
  .map((c: any) => c.content?.text).find((t: unknown) => typeof t === "string" && t.startsWith(prefix));

test("background work asks for permission after its turn ended, outside any turn", async t => {
  const { hub, client, session, updates, send } = await setup(t);
  let asked: any, answer!: (r: PermissionResponse) => void;
  client.onRequest("session/request_permission", p => { asked = p; return new Promise(r => answer = r); });
  await send("!bgtool 60 perm\n!say FOREGROUND DONE");
  await until(() => asked);
  assert.equal(session.current, undefined, "the foreground turn is over");
  assert.equal(asked._meta[TurnExt.key], undefined);
  assert.deepEqual(asked._meta[BackgroundRequest.key], { toolCallId: asked.subject.toolCall.toolCallId });
  const info = hub.agentInfo(hub.agent(session.agentId));
  assert.equal(info.backgroundAsking, true, "a background request still needs a person");
  assert.equal(info.background, 1);
  assert.equal(info.state, "idle", "it holds no turn: the composer stays a composer");
  await assert.rejects(client.request(ConversationArchive.update, { agentId: session.agentId, archived: true }),
    (error: any) => error.data?.reason === "archive_busy");
  answer({ outcome: { outcome: "selected", optionId: "yes" } });
  await until(() => toolText(updates, "bg perm:"));
  assert.equal(toolText(updates, "bg perm:"), "bg perm: selected yes");
  await until(() => !session.composer.state().background?.length);
  assert.equal(session.current, undefined, "answering does not start or claim a turn");
  assert.equal(session.toolContext().turns.length, 1);
});

test("a background question survives a later turn and a user stop, and its answer claims no turn", async t => {
  const { client, session, updates, send } = await setup(t);
  let asked: any, signal!: AbortSignal, answer!: (r: ElicitationResponse) => void;
  client.onRequest("elicitation/create", (p, ctx) => { asked = p; signal = ctx.signal; return new Promise(r => answer = r); });
  await send("!bgtool 30 elicit " + JSON.stringify(form));
  await until(() => asked && !session.busy);
  assert.equal(asked._meta[Question.key].background, true);
  assert.equal(asked._meta[Question.key].turnId, undefined);
  await send("!say LATER TURN");
  await until(() => !session.busy);
  await send("!sleep 5000");
  client.notify("session/cancel", { sessionId: session.id });
  await until(() => !session.busy);
  assert.equal(signal.aborted, false, "neither a new turn nor a user stop withdraws it");
  answer({ action: "accept", content: { question_0: "pg" } });
  await until(() => toolText(updates, "bg answer:"));
  assert.equal(toolText(updates, "bg answer:"), 'bg answer: {"action":"accept","content":{"question_0":"pg"}}');
  const cards = updates.flatMap(u => u._meta?.[Question.key] ?? []).filter(q => q.id === asked._meta[Question.key].id);
  assert.deepEqual(cards.map(q => [q.state, q.background, q.turnId]), [["open", true, undefined], ["answered", true, undefined]]);
  assert.equal(session.current, undefined);
});

test("a background request ends with the backend binding that asked", async t => {
  const { hub, client, session, send } = await setup(t);
  let signal: AbortSignal | undefined;
  client.onRequest("session/request_permission", (_, ctx) => { signal = ctx.signal; return new Promise(() => {}); });
  await send("!bgtool 30 perm");
  await until(() => signal && !session.busy);
  hub.rotateBridge(session);
  await until(() => signal!.aborted);
  assert.equal(hub.agentInfo(hub.agent(session.agentId)).backgroundAsking, undefined);
});

test("the user stops one listed background item through the backend's tool_call/cancel", async t => {
  const { client, session, updates, send } = await setup(t);
  await send("!bgtool 100000 none\n!bgtool 100000 none");
  await until(() => !session.busy && session.composer.state().background?.length === 2);
  const [first, second] = session.composer.state().background!;
  assert.equal(first.type, "tool_call");
  assert.equal(first.title, "Background build");
  assert.equal(first.cancellable, true);
  assert.ok(Date.parse(first.since!) <= Date.now());
  await client.request(SessionControls.cancelBackground, { sessionId: session.id, type: first.type, id: first.id });
  await until(() => session.composer.state().background?.length === 1);
  assert.equal(session.composer.state().background![0].id, second.id, "the rest of the list keeps running");
  assert.ok(updates.some(u => u.sessionUpdate === "tool_call_update" && u.toolCallId === first.id && u.status === "cancelled"));
  // Stopping again what has ended is no error: there is nothing left to stop.
  await client.request(SessionControls.cancelBackground, { sessionId: session.id, type: first.type, id: first.id });
  await client.request(SessionControls.cancelBackground, { sessionId: session.id, type: second.type, id: second.id });
  await until(() => !session.composer.state().background?.length);
});

test("background work that ended without the backend saying so leaves the list when the user stops it", async t => {
  const { client, session, send } = await setup(t);
  await send("!bgtool 50 silent");
  await until(() => !session.busy && session.composer.state().background?.length === 1);
  const [item] = session.composer.state().background!;
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(session.composer.state().background?.length, 1, "the backend never reported its end");
  await client.request(SessionControls.cancelBackground, { sessionId: session.id, type: item.type, id: item.id });
  assert.deepEqual(session.composer.state().background, [], "the backend no longer runs it: it is over");
});

test("a user stop leaves the backend's background work running and stoppable", async t => {
  const { client, session, send } = await setup(t);
  await send("!bgtool 100000 none");
  await until(() => !session.busy && session.composer.state().background?.length === 1);
  const backend = session.binding.backend;
  const stopped = send("!sleep 5000");
  await until(() => session.busy);
  client.notify("session/cancel", { sessionId: session.id });
  await stopped;
  await until(() => !session.busy);
  assert.equal(session.binding.backend, backend, "the stop kept the backend process");
  const [item] = session.composer.state().background!;
  assert.equal(item?.cancellable, true, "its background work goes on, and can still be stopped alone");
  await client.request(SessionControls.cancelBackground, { sessionId: session.id, type: item.type, id: item.id });
  await until(() => !session.composer.state().background?.length);
});

test("background work leaves the list when the Hub closes the backend that ran it", async t => {
  const { session, send } = await setup(t);
  await send("!bgtool 100000 none");
  await until(() => !session.busy && session.composer.state().background?.length === 1);
  session.clear();
  assert.equal(session.binding.backend, undefined, "clearing context closed the backend");
  assert.deepEqual(session.composer.state().background, [], "nothing unreachable stays listed as stoppable");
});
