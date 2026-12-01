import assert from "node:assert/strict";
import { test } from "node:test";
import { PassThrough } from "node:stream";
import { Paths } from "@xsb/hub";
import { BackgroundRequest, Workflow, Agents, Connection, ConversationArchive, ConversationEvent, History, Question, RunExt, SessionControls, Tasks } from "@xsb/protocol";
import { address } from "../src/address.ts";
import { Driven } from "../src/browser.ts";
import { holdDebugger, injectedCommand, installInputGuard } from "../src/page-input.ts";
import { Workspace } from "../src/workspace.ts";
import type { Notice } from "../src/workspace.ts";

const agent = (id: string) => ({ id, name: id, workspace: "/tmp", backend: "mock", description: "old", state: "idle" });
class Peer {
  notifications = new Map();
  requests = new Map();
  isClosed = false;
  closed = new Promise(() => {});
  onNotification(name: string, fn: Function) {
    this.notifications.set(name, fn);
  }
  onRequest(name: string, fn: Function) {
    this.requests.set(name, fn);
  }
  emit(name: string, params: object) {
    this.notifications.get(name)?.(params);
  }
  async request(name: string, params?: any) {
    return this.requests.get(name)?.(params) ?? {};
  }
  close() {
    this.isClosed = true;
  }
}
function workspace(peer: Peer, notify: (notice: Notice) => void = () => {}) {
  return new Workspace(
    new Paths("/tmp/xsb-desktop-review"),
    peer,
    (e) => e.message,
    () => {},
    notify,
  );
}
function snapshot(peer: Peer, agents = []) {
  peer.requests.set(ConversationArchive.get, () => ({ autoArchive: true }));
  peer.requests.set(Workflow.list, () => ({ workflows: [] }));
  peer.requests.set(Agents.list, () => ({ agents }));
  peer.requests.set(Tasks.list, () => ({ tasks: [] }));
}

test("a browser connection belongs to the Hub that launched it even with nested or shared working directories", t => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "xsb-browser-projects-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const parent = path.join(dir, "parent"), child = path.join(parent, "child"), shared = path.join(dir, "external");
  fs.mkdirSync(shared);
  const projects = [parent, child].map(root => {
    const paths = new Paths(root), peer = new Peer();
    fs.mkdirSync(paths.dir, { recursive: true });
    const ws = new Workspace(paths, peer, String, () => {}, () => {});
    peer.emit(Agents.update, { agent: { ...agent("a"), workspace: shared } });
    t.after(() => ws.close());
    return ws;
  });
  assert.equal(Workspace.forBrowser(projects, shared, projects[1].paths.socket("mcp")), projects[1]);
  assert.equal(Workspace.forBrowser(projects, child, projects[0].paths.socket("mcp")), projects[0]);
  assert.equal(Workspace.forBrowser(projects, child, "unknown.sock"), undefined);
  assert.equal(Workspace.forBrowser(projects, path.join(child, "src")), projects[1]);
  assert.equal(Workspace.forBrowser([projects[0]], child), undefined);
  assert.equal(Workspace.forBrowser([projects[0]], shared), projects[0]);
  assert.throws(() => Workspace.forBrowser(projects, shared), /several xsb workspaces/i);
});

test("desktop stop targets the displayed workflow version and optional selected node", async () => {
  const peer = new Peer(), ws = workspace(peer);
  const calls = [];
  peer.requests.set(Workflow.stop, params => calls.push(params));
  await ws.stopWorkflow("main", "plan-1", "A");
  await ws.stopWorkflow("main", "plan-2");
  assert.deepEqual(calls, [{ sessionId: "main", version: "plan-1", node: "A" }, { sessionId: "main", version: "plan-2", node: undefined }]);
  ws.close();
});

test("tool status patches retain input/output and the original tool description", async () => {
  const peer = new Peer(); snapshot(peer, [agent("a")]);
  const ws = workspace(peer); await ws.load(); ws["sessionAgent"].set("s", "a");
  const emit = (update: object) => peer.emit("session/update", { sessionId: "s", update: { sessionUpdate: "tool_call_update", toolCallId: "c", ...update } });
  emit({ title: "Read files\nFull command", name: "read", status: "in_progress", rawInput: { paths: ["a.ts"] } });
  emit({ status: "completed", rawOutput: { count: 1 } });
  const tool = ws["transcripts"].get("a").find(e => e.kind === "tool");
  assert.equal(tool.title, "Read files\nFull command");
  assert.equal(tool.name, "read");
  assert.equal(tool.status, "done");
  assert.deepEqual(tool.input, { paths: ["a.ts"] });
  assert.deepEqual(tool.output, { count: 1 });
  ws.close();
});

test("a pending tool can return before any execution update and late result patches leave the reply streaming", async t => {
  const peer = new Peer(); snapshot(peer, [agent("a")]);
  const ws = workspace(peer); t.after(() => ws.close());
  await ws.load(); ws["sessionAgent"].set("s", "a");
  t.mock.timers.enable({ apis: ["Date"] });
  const emit = update => peer.emit("session/update", { sessionId: "s", update });
  const finish = fields => emit({ sessionUpdate: "tool_call_update", toolCallId: "finish", ...fields });
  const reply = text => emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  const activity = () => ws["activities"].get("a");
  const tool = () => ws["transcripts"].get("a").find(entry => entry.kind === "tool");

  finish({ title: "workflow: finish", status: "pending", rawInput: {} });
  assert.equal(tool().status, "pending");
  assert.equal(activity()?.kind, "preparing");
  const since = activity().since;
  t.mock.timers.tick(79_000);
  finish({ rawInput: { output: "Itinerary" } });
  assert.equal(tool().status, "pending");
  assert.equal(activity().kind, "preparing");
  assert.equal(activity().since, since);

  finish({ status: "completed", rawOutput: { accepted: true } });
  assert.equal(tool().status, "done");
  assert.equal(activity().kind, "waiting");
  reply("");
  assert.equal(activity().kind, "waiting");
  reply("Trip ");
  const writing = activity();
  assert.equal(writing.kind, "writing");
  t.mock.timers.tick(1000);
  finish({ rawOutput: { accepted: true, id: "plan" } });
  finish({ status: "completed" });
  assert.deepEqual(tool().output, { accepted: true, id: "plan" });
  assert.deepEqual(activity(), writing);
  reply("ready.");
  const outputs = ws["transcripts"].get("a").filter(entry => entry.kind === "output");
  assert.equal(outputs.length, 1);
  assert.deepEqual(outputs[0].content, [{ type: "text", text: "Trip ready." }]);
  assert.equal(outputs[0].streaming, true);
});

test("finishing one parallel tool displays the other until the model starts replying", async t => {
  const peer = new Peer(); snapshot(peer, [agent("a")]);
  const ws = workspace(peer); t.after(() => ws.close());
  await ws.load(); ws["sessionAgent"].set("s", "a");
  t.mock.timers.enable({ apis: ["Date"] });
  const emit = update => peer.emit("session/update", { sessionId: "s", update });
  const tool = (toolCallId, fields) => emit({ sessionUpdate: "tool_call_update", toolCallId, ...fields });
  const activity = () => ws["activities"].get("a");
  const timetable = () => ws["transcripts"].get("a").find(entry => entry.id === "s:a");

  tool("a", { title: "Read timetable" });
  assert.equal(timetable().status, "pending");
  assert.equal(activity().kind, "preparing");
  tool("a", { status: "in_progress" });
  tool("a", { status: "paused" });
  assert.equal(timetable().status, "paused");
  assert.equal(activity().kind, "toolPaused");
  t.mock.timers.tick(1000);
  tool("a", { status: "in_progress" });
  assert.equal(timetable().status, "running");
  assert.equal(activity().kind, "tool");
  const resumed = activity().since;
  t.mock.timers.tick(2000);
  tool("b", { title: "Read map", status: "in_progress" });
  assert.equal(activity().detail, "Read map");
  t.mock.timers.tick(3000);
  tool("b", { status: "completed" });
  assert.equal(activity().kind, "tool");
  assert.equal(activity().detail, "Read timetable");
  assert.equal(activity().since, resumed);

  emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Found it." } });
  tool("a", { status: "completed" });
  assert.equal(activity().kind, "writing");
  assert.equal(ws["transcripts"].get("a").find(entry => entry.kind === "output").streaming, true);
});

test("opening history recovers the active run's parallel tools and preserves live activity", async t => {
  t.mock.timers.enable({ apis: ["Date"] });
  const worker = { ...agent("a"), mainSessionId: "s", state: "running", currentTurnId: "turn" };
  const run = { id: "run", turnId: "turn", state: "running" };
  const tool = (toolCallId, status, owner = run) => ({ sessionUpdate: "tool_call_update", toolCallId,
    title: toolCallId, status, _meta: { [RunExt.key]: owner } });
  const older = { ...run, id: "ended" };
  const updates = [
    tool("Previous turn", "pending", { ...run, turnId: "previous" }),
    tool("Ended run", "in_progress", older),
    { sessionUpdate: "session_info_update", _meta: { [RunExt.key]: { ...older, state: "idle" } } },
    tool("Timetable", "in_progress"),
    tool("Autonomous", "in_progress", { ...run, id: "autonomous", turnId: null }),
    tool("Ended run", "completed", { ...older, state: "idle" }),
  ];
  for (const live of ["initial", "tool", "writing", "waiting", "sparse"]) {
    const peer = new Peer(), events = [];
    snapshot(peer, [worker]);
    peer.requests.set(History.page, ({ before }) => before === undefined
      ? { agent: worker, updates: [], cursor: 10, deferred: true }
      : { agent: worker, updates, cursor: null });
    const ws = new Workspace(new Paths("/tmp/xsb-open-tools"), peer, String, event => events.push(event), () => {});
    t.after(() => ws.close());
    await ws.load();
    const emit = update => peer.emit("session/update", { sessionId: "s", update });
    const activity = () => ws["activities"].get("a");
    if (live === "tool") emit(tool("Map", "in_progress"));
    if (live === "writing") emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Found a route." }, _meta: { [RunExt.key]: run } });
    if (live === "waiting") emit(tool("Previous result", "completed"));
    if (live === "sparse") emit({ ...tool("Timetable", undefined), title: "Updated timetable", rawInput: { day: "Monday" } });
    const before = activity();
    t.mock.timers.tick(1000);
    await ws.history("a", true);
    if (live === "initial") {
      assert.equal(activity().detail, "Timetable");
      assert.equal(events.filter(event => event.activity).at(-1).activity, activity());
    } else if (live === "sparse") {
      assert.equal(before.kind, "preparing");
      assert.equal(activity().kind, "tool");
      assert.equal(activity().detail, "Updated timetable");
      assert.notEqual(activity().since, before.since);
    } else {
      assert.equal(activity(), before, live);
    }
    if (live !== "tool") emit(tool("Map", "in_progress"));
    emit(tool("Map", "completed"));
    assert.equal(activity().detail, live === "sparse" ? "Updated timetable" : "Timetable");
    emit(tool("Timetable", "completed"));
    assert.equal(activity().kind, "waiting", "only the current run has foreground tools");
  }
});

test("successful backend file operations and saved images are linked by call ID without treating reads as edits", async () => {
  const peer = new Peer();
  snapshot(peer, [{ ...agent("a"), mainSessionId: "main" }]);
  peer.requests.set(History.page, () => ({ updates: [], cursor: null, agent: { ...agent("a"), mainSessionId: "main" } }));
  const events = [];
  const ws = new Workspace(new Paths("/tmp/xsb-file-events"), peer, String, event => events.push(event), () => {});
  await ws.load();
  const emit = (toolCallId, fields) => peer.emit("session/update", { sessionId: "main", update: { sessionUpdate: "tool_call_update", toolCallId, ...fields } });
  const refreshes = () => events.filter(event => event.filesChanged === "main").length;
  const file = "/tmp/海报 #1.png", next = "/tmp/final.png";
  emit("r", { title: "Read", kind: "read", status: "completed", locations: [{ path: file }] });
  emit("edit", { title: "Edit", status: "in_progress", content: [{ type: "diff", changes: [
    { operation: "add", path: file }, { operation: "move", oldPath: file, path: next }, { operation: "delete", path: "/tmp/old.txt" },
  ] }] });
  emit("no", { status: "failed", content: [{ type: "diff", changes: [{ operation: "modify", path: next }] }] });
  assert.equal(refreshes(), 0);
  emit("edit", { status: "completed" });
  const edit = ws["transcripts"].get("a").find(entry => entry.id === "main:edit");
  assert.equal(edit.status, "done");
  assert.deepEqual(edit.changes.map(change => change.operation), ["add", "move", "delete"]);
  assert.ok(edit.changes[0].uri.includes("%231.png"));
  assert.equal(edit.changes[1].oldPath, file);
  assert.equal(refreshes(), 1);
  emit("edit", { status: "completed" });
  assert.equal(refreshes(), 1);
  emit("image", { status: "in_progress", rawOutput: { savedPath: next } });
  emit("image", { status: "completed" });
  assert.equal(ws["transcripts"].get("a").find(entry => entry.id === "main:image").savedFile.path, next);
  assert.equal(refreshes(), 2);
  emit("empty", { status: "completed", rawOutput: { result: "aW1hZ2U=" } });
  assert.equal(refreshes(), 2);
  emit("edit", { content: null });
  assert.equal(refreshes(), 3);
  emit("notebook", { name: "NotebookEdit", kind: "other", rawInput: { notebook_path: file } });
  emit("notebook", { status: "completed" });
  assert.equal(refreshes(), 4);
  assert.equal(ws["transcripts"].get("a").find(entry => entry.id === "main:notebook").savedFile.path, file);
  emit("notebook", { status: "completed" });
  assert.equal(refreshes(), 4);
  ws["rebuildHistory"]("a");
  assert.equal(refreshes(), 4);
  ws.close();
});

test("Files refreshes for edits completed before a task attached or started before its first history page", async () => {
  const peer = new Peer(), main = { ...agent("main"), mainSessionId: "owner" };
  const worker = { ...agent("worker"), mainSessionId: "task-session", workflowOwner: "owner", state: "running" };
  snapshot(peer, [main]);
  const taskPage = Promise.withResolvers();
  const start = (id, path) => ({ sessionUpdate: "tool_call_update", toolCallId: id, kind: "edit", status: "in_progress",
    content: [{ type: "diff", changes: [{ operation: "add", path }] }] });
  const done = id => ({ sessionUpdate: "tool_call_update", toolCallId: id, status: "completed" });
  peer.requests.set(History.page, ({ sessionId, before }) => {
    if (sessionId === "owner") return { updates: [], cursor: null, agent: main };
    if (before === undefined) return taskPage.promise;
    return { updates: [start("earlier", "/tmp/earlier.md")], cursor: null, agent: worker };
  });
  const events = [];
  const ws = new Workspace(new Paths("/tmp/xsb-file-events"), peer, String, event => events.push(event), () => {});
  await ws.load();
  const refreshes = () => events.filter(event => event.filesChanged === "owner").length;
  peer.emit(Agents.update, { agent: worker });
  taskPage.resolve({ updates: [start("attached", "/tmp/one.md"), done("attached")], cursor: 10, agent: worker });
  await ws["mains"].get("worker");
  assert.equal(refreshes(), 1, "one owner refresh covers the whole initial replay");
  const emit = update => peer.emit("session/update", { sessionId: worker.mainSessionId, update });
  emit({ sessionUpdate: "tool_call_update", toolCallId: "read", kind: "read", status: "in_progress" });
  emit(done("read"));
  assert.equal(refreshes(), 1, "a known read has no file operation");
  emit(done("earlier"));
  emit(done("earlier"));
  assert.equal(refreshes(), 2, "a completion without its older diff refreshes once");
  const entry = () => ws["transcripts"].get(worker.id).find(entry => entry.id === "task-session:earlier");
  assert.equal(entry().changes, undefined, "the transcript does not invent a file change");
  await ws.history(worker.id);
  assert.equal(entry().changes[0].path, "/tmp/earlier.md");
  assert.equal(refreshes(), 2, "pagination replays the diff without another file-list refresh");
  ws.close();
});

test("a permission received while attaching a workflow node survives history loading", async () => {
  const peer = new Peer();
  const worker = { ...agent("worker"), mainSessionId: "node-session", workflowOwner: "owner", state: "running" };
  snapshot(peer);
  const page = Promise.withResolvers();
  peer.requests.set(History.page, () => page.promise);
  const events = [];
  const ws = new Workspace(new Paths("/tmp/xsb-node-approval"), peer, String, event => events.push(event), () => {});
  await ws.load();

  peer.emit(Agents.update, { agent: worker });
  const response = peer.requests.get("session/request_permission")({
    sessionId: worker.mainSessionId, title: "Write output", options: [{ kind: "allow_once", optionId: "yes" }],
  }, { signal: new AbortController().signal });
  page.resolve({ updates: [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Preparing output" } }], cursor: null, agent: worker });
  await ws["mains"].get(worker.id);

  const permissions = (await ws.history(worker.id)).entries.filter(e => e.kind === "permission");
  assert.equal(permissions.length, 1);
  const transcript = events.find(event => event.agentId === worker.id && event.transcript).transcript;
  assert.deepEqual(transcript.entries.map(entry => entry.kind), ["output", "permission"]);
  assert.equal(transcript.entries[1].id, permissions[0].id);
  ws.permit(permissions[0].id, true);
  assert.deepEqual(await response, { outcome: { outcome: "selected", optionId: "yes" } });
  ws.close();
});

test("a native form arriving before the first snapshot waits for session mapping and answers via its request", async () => {
  const peer = new Peer(); snapshot(peer, [{ ...agent("a"), mainSessionId: "s" }]);
  const ws = workspace(peer), abort = new AbortController();
  const request = { sessionId: "s", mode: "form", message: "Choose", requestedSchema: { type: "object", properties: { choice: { type: "string", enum: ["A", "B"] } } }, _meta: { [Question.key]: { id: "native" } } };
  const response = peer.requests.get("elicitation/create")(request, { signal: abort.signal });
  await ws.load();
  peer.emit("session/update", { sessionId: "s", update: { sessionUpdate: "session_info_update", _meta: { [Question.key]: { id: "native", source: "acp", state: "open", questions: [{ question: "Choose", kind: "single", options: ["A", "B"] }] } } } });
  ws.answerQuestion("a", { questionId: "native", answers: ["B"] });
  assert.deepEqual(await response, { action: "accept", content: { choice: "B" } });
  ws.close();
});

test("parallel native forms retain independent callbacks across idle and ordinary chat; stale replies cannot enter the outbox", async t => {
  const { peer, open } = sending(t);
  const ws = open(), sent: string[] = [];
  await ws.load();
  peer.requests.set("session/prompt", p => { sent.push(p.prompt[0].text); return { messageId: "u" }; });
  const request = (id: string, abort: AbortController) => peer.requests.get("elicitation/create")({
    sessionId: "s", mode: "form", message: id, _meta: { [Question.key]: { id }, codex: { delivery: "async" } },
    requestedSchema: { type: "object", properties: { answer: { type: "string" } } },
  }, { signal: abort.signal });
  const first = new AbortController();
  const a = request("q1", first), b = request("q2", new AbortController());
  await ws.send("a", [{ type: "text", text: "Independent input" }]);
  peer.emit("session/update", { sessionId: "s", update: { sessionUpdate: "state_update", state: "idle" } });
  ws["rebuildHistory"]("a");
  assert.equal(ws["transcripts"].get("a")!.filter(e => e.kind === "question" && e.answerable).length, 2);
  assert.throws(() => ws.answerQuestion("wrong", { questionId: "q2", skipped: true }), /expired/);
  ws.answerQuestion("a", { questionId: "q2", answers: ["B"] });
  assert.deepEqual(await b, { action: "accept", content: { answer: "B" } });
  first.abort();
  assert.deepEqual(await a, { action: "cancel" });
  assert.throws(() => ws.answerQuestion("a", { questionId: "q1", skipped: true }), /expired/);
  assert.deepEqual(sent, ["Independent input"]);
  assert.equal(Object.keys(ws["readOutbox"]()).length, 1, "only the ordinary input went to the outbox");
  ws.close();
});

test("terminal async records and historical ask cards replay without creating answer callbacks", async t => {
  const { peer, open } = sending(t);
  const questions = [{ question: "Which database?", kind: "single", options: ["SQLite"] }];
  const update = (record: object) => ({ sessionUpdate: "session_info_update", _meta: { [Question.key]: record } });
  peer.requests.set(History.page, () => ({ agent: { ...agent("a"), mainSessionId: "s" }, updates: [
    update({ id: "legacy", state: "open", questions }),
    update({ id: "legacy", state: "answered", answers: ["SQLite"] }),
    update({ id: "async", source: "acp", delivery: "async", state: "answered", answers: ["SQLite"], questions }),
  ] }));
  const ws = open();
  const entries = (await ws.load()).transcripts.a.filter(e => e.kind === "question");
  assert.deepEqual(entries.map(e => [e.questionId, e.questions[0].question, e.answers, e.answerable]), [
    ["legacy", "Which database?", ["SQLite"], false], ["async", "Which database?", ["SQLite"], false],
  ]);
  for (const entry of entries) assert.throws(() => ws.answerQuestion("a", { questionId: entry.questionId, skipped: true }), /expired/);
  ws.close();
});

test("both address entry points share web and local-file normalization", () => {
  assert.equal(address(" example.com "), "https://example.com/");
  assert.equal(address("localhost:3000/a"), "http://localhost:3000/a");
  assert.equal(address("example.com:8080/a"), "https://example.com:8080/a");
  assert.equal(address("localhost:3000?q=a"), "http://localhost:3000/?q=a");
  assert.equal(address("[::1]:8080"), "http://[::1]:8080/");
  assert.equal(address("file:///tmp/a%20b.html"), "file:///tmp/a%20b.html");
  assert.equal(address("/tmp/a b.html"), "file:///tmp/a%20b.html");
  for (const url of ["", "javascript:alert(1)", "data:text/plain,a", "ftp://example.com", "https://", "a b"]) assert.throws(() => address(url));
});

test("agent idle and removal events during loading win over the earlier list", async () => {
  const peer = new Peer();
  snapshot(peer, [{ ...agent("a"), state: "running" }, agent("b")]);
  peer.requests.set(Workflow.list, async () => {
    await new Promise((resolve) => setTimeout(resolve));
    peer.emit(Agents.update, { agent: agent("a") });
    peer.emit(Agents.removed, { id: "b" });
    return { workflows: [] };
  });
  const ws = workspace(peer);
  const loaded = await ws.load();
  assert.deepEqual(loaded.agents.map(a => [a.id, a.state]), [["a", "idle"]]);
  assert.deepEqual(ws.working(), []);
  ws.close();
});

test("reloading replaces missing agents and tasks instead of retaining phantom work", async () => {
  const peer = new Peer();
  snapshot(peer, [agent("a"), { ...agent("b"), state: "running" }]);
  peer.requests.set(Tasks.list, () => ({ tasks: [{ id: "job", status: "running", tool: { name: "render" }, to: { agentId: "a" } }] }));
  const ws = workspace(peer);
  await ws.load();
  assert.deepEqual(ws.working().sort(), ["a", "b"]);
  snapshot(peer, [agent("a")]);
  const loaded = await ws.load();
  assert.deepEqual(loaded.agents.map(a => a.id), ["a"]);
  assert.deepEqual(loaded.tasks, []);
  assert.deepEqual(ws.working(), []);
  ws.close();
});

test("coalesced RPC responses and later notifications cannot restore busy snapshots", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const conn = new Connection(input, output);
  const responses = [];
  const task = { id: "t", status: "running", to: { agentId: "a" } };
  const lists = {
    [ConversationArchive.get]: { autoArchive: true },
    [Workflow.list]: { workflows: [] },
    [Agents.list]: { agents: [{ ...agent("a"), state: "running" }, agent("b")] },
    [Tasks.list]: { tasks: [task] },
  };
  output.on("data", chunk => {
    const request = JSON.parse(chunk.toString());
    responses.push({ jsonrpc: "2.0", id: request.id, result: lists[request.method] });
  });
  const ws = workspace(conn);
  const loaded = ws.load();
  input.write([...responses,
    { jsonrpc: "2.0", method: ConversationArchive.changed, params: { autoArchive: false } },
    { jsonrpc: "2.0", method: Agents.update, params: { agent: agent("a") } },
    { jsonrpc: "2.0", method: Agents.removed, params: { id: "b" } },
    { jsonrpc: "2.0", method: Tasks.update, params: { task: { ...task, status: "completed" } } },
  ].map(message => JSON.stringify(message) + "\n").join(""));
  const snapshot = await loaded;
  assert.equal(snapshot.autoArchive, false, "the latest workspace preference wins over the snapshot");
  assert.deepEqual(snapshot.agents.map(a => [a.id, a.state]), [["a", "idle"]]);
  assert.equal(snapshot.tasks[0].status, "completed");
  assert.deepEqual(ws.working(), []);
  ws.close();
});

test("history failures are visible in the agent transcript", async () => {
  const peer = new Peer();
  snapshot(peer, [{ ...agent("a"), mainSessionId: "main-a" }]);
  peer.requests.set(History.page, () => {
    throw new Error("history unavailable");
  });
  const ws = workspace(peer);
  assert.equal((await ws.load()).transcripts.a[0].text, "history unavailable");
  ws.close();
});

test("a deferred page arriving after deletion cannot restore a conversation", async () => {
  const peer = new Peer(), a = { ...agent("a"), mainSessionId: "s" };
  snapshot(peer, [a]);
  const page = Promise.withResolvers();
  peer.requests.set(History.page, ({ attachOnly }) => attachOnly ? { agent: a, updates: [], cursor: 120, deferred: true } : page.promise);
  const ws = workspace(peer);
  await ws.load();
  const loading = ws.history(a.id, true);
  peer.emit(Agents.removed, { id: a.id });
  page.resolve({ agent: a, updates: [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old" } }], cursor: null });
  assert.deepEqual((await loading).entries, []);
  snapshot(peer);
  assert.deepEqual((await ws.load()).transcripts, {});
  ws.close();
});

test("idle after an abnormal end clears waiting, streaming output and unfinished tools", async () => {
  const peer = new Peer();
  snapshot(peer, [agent("a")]);
  const ws = workspace(peer);
  await ws.load();
  ws["sessionAgent"].set("s", "a");
  peer.emit("session/update", { sessionId: "s", update: { sessionUpdate: "state_update", state: "running" } });
  peer.emit("session/update", { sessionId: "s", update: { sessionUpdate: "tool_call_update", toolCallId: "c", status: "in_progress" } });
  peer.emit("session/update", { sessionId: "s", update: { sessionUpdate: "tool_call_update", toolCallId: "pending", status: "pending" } });
  peer.emit("session/update", { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial" } } });
  peer.emit("session/update", { sessionId: "s", update: { sessionUpdate: "state_update", state: "idle", stopReason: "error" } });
  assert.deepEqual(ws.working(), []);
  assert.equal(ws["activities"].has("a"), false);
  assert.equal(ws["agents"].get("a").state, "idle");
  assert.equal(ws["transcripts"].get("a").find(e => e.kind === "output").streaming, false);
  assert.deepEqual(ws["transcripts"].get("a").filter(e => e.kind === "tool").map(e => e.status), ["failed", "failed"]);
  ws.close();
});

test("execution outside a turn streams and settles without changing activity, agent state or notifications", async () => {
  const peer = new Peer(), notices: Notice[] = [];
  snapshot(peer, [agent("a")]);
  const ws = workspace(peer, notice => notices.push(notice));
  await ws.load();
  ws["sessionAgent"].set("s", "a");
  const run = { id: "background", turnId: null, state: "running" };
  const update = (sessionUpdate: string, data = {}, meta = run) => peer.emit("session/update", { sessionId: "s", update: { sessionUpdate, ...data, _meta: { [RunExt.key]: meta } } });
  update("session_info_update");
  update("agent_thought_chunk");
  update("tool_call_update", { toolCallId: "bg", status: "completed" });
  update("agent_message_chunk", { content: { type: "text", text: "background " } });
  update("agent_message_chunk", { content: { type: "text", text: "result" } });
  assert.deepEqual(ws.working(), []);
  assert.equal(ws["activities"].has("a"), false);
  assert.equal(ws["transcripts"].get("a").find(e => e.kind === "output").streaming, true);
  const end = { ...run, state: "idle", stopReason: "end_turn", origin: { kind: "task-notification" } };
  update("session_info_update", {}, end);
  const output = ws["transcripts"].get("a").find(e => e.kind === "output");
  assert.equal(output.streaming, false);
  assert.equal(output.content[0].text, "background result");
  assert.equal(output.stopReason, "end_turn");
  assert.deepEqual(output.runOrigin, end.origin);
  // A final chunk flushed after idle is settled immediately, too.
  update("agent_message_chunk", { content: { type: "text", text: "tail" } }, end);
  assert.ok(ws["transcripts"].get("a").filter(e => e.kind === "output").every(e => !e.streaming));
  assert.deepEqual(notices, []);
  assert.equal(ws["agents"].get("a").state, "idle");
  ws.close();
});

test("claiming a backend run keeps earlier output separate and its end settles all owner segments", async () => {
  const peer = new Peer();
  snapshot(peer, [agent("a")]);
  const ws = workspace(peer);
  await ws.load();
  ws["sessionAgent"].set("s", "a");
  const update = (run, text?: string) => peer.emit("session/update", { sessionId: "s", update: {
    sessionUpdate: text ? "agent_message_chunk" : "session_info_update", ...(text ? { content: { type: "text", text } } : {}), _meta: { [RunExt.key]: run },
  } });
  const unowned = { id: "run", turnId: null, state: "running" }, owned = { ...unowned, turnId: "turn" };
  update(unowned); update(unowned, "earlier output");
  update(owned); update(owned, "owned answer");
  assert.equal(ws["activities"].get("a").kind, "writing");
  const entries = ws["transcripts"].get("a").filter(e => e.kind === "output");
  assert.equal(entries.length, 2);
  assert.deepEqual(entries.map(e => e.run.turnId), [null, "turn"]);
  assert.equal(entries[0].streaming, false);
  update({ ...owned, state: "idle", stopReason: "end_turn" });
  assert.ok(ws["transcripts"].get("a").filter(e => e.kind === "output").every(e => !e.streaming));
  ws.close();
});

test("history replays autonomous run ownership and endings identically to live output", async () => {
  const peer = new Peer(), a = { ...agent("a"), mainSessionId: "s" };
  snapshot(peer, [a]);
  const run = { id: "historic-run", turnId: null, state: "running" };
  peer.requests.set(History.page, () => ({ updates: [
    { sessionUpdate: "session_info_update", _meta: { [RunExt.key]: run } },
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "background history" }, _meta: { [RunExt.key]: run } },
    { sessionUpdate: "session_info_update", _meta: { [RunExt.key]: { ...run, state: "idle", stopReason: "end_turn" } } },
  ], cursor: null, state: "idle", agent: a }));
  const ws = workspace(peer), loaded = await ws.load();
  assert.deepEqual(loaded.transcripts.a[0].run, { id: "historic-run", turnId: null });
  assert.equal(loaded.transcripts.a[0].streaming, false);
  assert.equal(loaded.transcripts.a[0].stopReason, "end_turn");
  assert.deepEqual(loaded.activities, {});
  ws.close();
});

test("older pages preserve live updates and do not restore historical waiting", async () => {
  const peer = new Peer();
  const a = { ...agent("a"), mainSessionId: "s" };
  snapshot(peer, [a]);
  let resolvePage;
  const input = (id, text) => ({ sessionUpdate: "user_message_chunk", messageId: id, content: { type: "text", text } });
  peer.requests.set(History.page, ({ before }) => before === undefined
    ? { updates: [input("new", "new")], cursor: 10, state: "idle", agent: a }
    : new Promise(resolve => resolvePage = resolve));
  const ws = workspace(peer);
  const loaded = await ws.load();
  assert.equal(loaded.history.a, 10);
  assert.deepEqual(loaded.activities, {});
  const older = ws.history("a");
  assert.equal(ws.history("a"), older);
  peer.emit("session/update", { sessionId: "s", update: { sessionUpdate: "state_update", state: "running" } });
  peer.emit("session/update", { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "live" } } });
  resolvePage({ updates: [input("old", "old"), { sessionUpdate: "state_update", state: "idle" }], cursor: null, agent: a, state: "idle" });
  const page = await older;
  assert.deepEqual(page.entries.filter(e => e.kind === "input").map(e => e.content[0].text), ["old", "new"]);
  assert.equal(page.entries.find(e => e.kind === "output").content[0].text, "live");
  assert.equal(ws["agents"].get("a").state, "running");
  assert.equal(ws["activities"].get("a").kind, "writing");
  peer.emit("session/update", { sessionId: "s", update: { sessionUpdate: "state_update", state: "idle" } });
  assert.deepEqual(ws.working(), []);
  ws.close();
});

test("published entries project by source and stable ID in ledger order without waking the agent", async () => {
  const peer = new Peer(), a = { ...agent("a"), mainSessionId: "s" };
  snapshot(peer, [a]);
  const event = { schemaVersion: 1, source: { kind: "plugin", id: "example", label: "Example" }, id: "posted", sessionId: "s",
    markdown: "complete".repeat(3000) };
  const info = (value: unknown) => ({ sessionUpdate: "session_info_update", _meta: { [ConversationEvent.key]: value } });
  const output = (text: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  const legacy = { sessionUpdate: "user_message_chunk", messageId: "earlier", _meta: { [OriginExt.key]: { kind: "system" } },
    content: { type: "text", text: JSON.stringify({ completed: "End", version: "plan-1", predecessors: [] }) } };
  peer.requests.set(History.page, ({ before }) => before === undefined ? { updates: [], cursor: 50, agent: a }
    : { updates: [legacy, output("historical answer")], cursor: null, agent: a });
  const ws = workspace(peer);
  await ws.load();
  const emit = update => peer.emit("session/update", { sessionId: "s", update });
  for (const change of [{ schemaVersion: 2 }, { source: "agent" }, { sessionId: "other" }]) emit(info({ ...event, ...change }));
  emit(info(event));
  assert.deepEqual(ws["transcripts"].get("a").map(e => e.kind), ["publication"]);
  assert.deepEqual(ws.working(), []);
  assert.equal(ws["activities"].size, 0);

  // A result arriving during an unrelated reply occupies its own position without affecting the run.
  emit(output("before"));
  const second = { ...event, source: { ...event.source, id: "other", label: "Other" } };
  emit(info(second));
  emit(output("after"));
  emit(info(second));
  const withdrawal = { ...event, withdrawn: true, markdown: "Result withdrawn\n\n" + event.markdown };
  emit(info(withdrawal));
  emit(info(event));
  emit(output("!"));
  const page = await ws.history("a");
  assert.deepEqual(page.entries.map(e => e.kind === "publication" ? e.source.id : e.content[0].text),
    ["historical answer", event.source.id, "before", second.source.id, "after!"]);
  assert.equal(page.entries[1].markdown, withdrawal.markdown, "withdrawal replaces the original in place and survives replay");
  assert.equal(page.entries[1].withdrawn, true);
  assert.deepEqual(page.entries[1].source, event.source);
  ws.close();
});

test("live work arriving with the first page wins over that page's idle snapshot", async () => {
  const peer = new Peer();
  const a = { ...agent("a"), mainSessionId: "s" };
  snapshot(peer, [a]);
  peer.requests.set(History.page, () => {
    peer.emit("session/update", { sessionId: "s", update: { sessionUpdate: "state_update", state: "running" } });
    peer.emit("session/update", { sessionId: "s", update: { sessionUpdate: "user_message_chunk", messageId: "live", content: { type: "text", text: "live input" } } });
    return { updates: [], cursor: null, agent: a, state: "idle" };
  });
  const ws = workspace(peer);
  const loaded = await ws.load();
  assert.equal(loaded.agents[0].state, "running");
  assert.equal(loaded.transcripts.a[0].content[0].text, "live input");
  ws.close();
});

test("browser debugger rejects application views and embedded previews before accessing their debugger", async () => {
  const contents = { on() {}, get debugger() { throw new Error("application debugger was touched"); } };
  assert.throws(() => holdDebugger(contents), /registered web tab/);
  installInputGuard(contents, false);
  assert.throws(() => holdDebugger(contents), /registered web tab/);
  await assert.rejects(injectedCommand(contents, "Page.navigate", { url: "about:blank" }), /registered web tab/);
});

test("long snapshot parts retain their content and all element refs despite page changes", async () => {
  let captures = 0;
  const clicked = [];
  let attached = false;
  const contents = {
    on() {},
    isDestroyed: () => false,
    debugger: {
      attach() { attached = true; },
      detach() { attached = false; },
      isAttached: () => attached,
      async sendCommand(method, params) {
        if (method === "Accessibility.getFullAXTree") {
          captures++;
          return {
            nodes: [
              { nodeId: "root", childIds: ["first", "text", "last"] },
              { nodeId: "first", role: { value: "button" }, name: { value: captures === 1 ? "First" : "Changed" }, backendDOMNodeId: captures === 1 ? 10 : 30 },
              { nodeId: "text", role: { value: "StaticText" }, name: { value: "x".repeat(21000) } },
              { nodeId: "last", role: { value: "button" }, name: { value: "Last" }, backendDOMNodeId: 20 },
            ],
          };
        }
        if (method === "DOM.scrollIntoViewIfNeeded") clicked.push(params.backendNodeId);
        if (method === "DOM.getContentQuads") return { quads: [[0, 0, 10, 0, 10, 10, 0, 10]] };
        return {};
      },
    },
    getTitle: () => "Long page",
    getURL: () => "https://example.com/",
    isLoading: () => false,
  };
  installInputGuard(contents, true);
  const driven = new Driven(contents, () => {});
  const signal = new AbortController().signal;
  assert.match(await driven.snapshot(signal), /"from": 20000/);
  assert.match(await driven.snapshot(signal, 20000), /\[2\] button "Last"/);
  assert.equal(captures, 1);
  await driven.click(1);
  await driven.click(2);
  assert.deepEqual(clicked, [10, 20]);
  assert.match(await driven.snapshot(signal), /Changed/);
  assert.equal(captures, 2);
  await assert.rejects(driven.snapshot(signal, -1), /non-negative/);
  await driven.release();
});

test("awaited jobs count as work even between idle agent turns", async () => {
  const peer = new Peer();
  snapshot(peer, [agent("a")]);
  peer.requests.set(Tasks.list, () => ({ tasks: [{ id: "job", status: "running", tool: { name: "render" }, from: { agentId: "a" }, to: { agentId: "a" } }] }));
  const ws = workspace(peer);
  await ws.load();
  ws.setShown(false);
  assert.deepEqual(ws.working(), ["a"]);
  peer.isClosed = true;
  assert.deepEqual(ws.working(), []);
  ws.close();
});

test("task history of a removed agent does not count as current work", async () => {
  const peer = new Peer();
  snapshot(peer, [agent("a")]);
  peer.requests.set(Tasks.list, () => ({ tasks: [{ id: "task", status: "running", to: { agentId: "a" } }] }));
  const ws = workspace(peer);
  await ws.load();
  assert.deepEqual(ws.working(), ["a"]);
  peer.emit(Agents.removed, { id: "a" });
  assert.deepEqual(ws.working(), []);
  assert.equal(ws["tasks"].has("task"), true);
  ws.close();
});

test("each terminal task notifies once while other conversations are still working", async () => {
  const peer = new Peer();
  snapshot(peer, [agent("a"), agent("b")]);
  const notices: Notice[] = [];
  const ws = workspace(peer, n => notices.push(n));
  await ws.load();
  peer.emit(Agents.update, { agent: { ...agent("a"), state: "running" } });
  const task = { id: "t1", title: "draw", to: { agentId: "b", sessionId: "sb" }, status: "running" };
  const change = (fields: object) => peer.emit(Tasks.update, { task: { ...task, ...fields } });
  for (const status of ["completed", "failed", "cancelled", "interrupted"]) {
    change({ id: status });
    change({ id: status, status });
    change({ id: status, status, result: "more detail" });
  }
  // A turn going idle is not a task settlement, and an unrelated request must not suppress completion.
  peer.emit(Agents.asks, { agentId: "a", question: "Which cast?" });
  peer.emit(Agents.update, { agent: agent("a") });
  await ws.load();
  assert.deepEqual(notices.map(n => [n.kind, n.name, n.detail]), [
    ["done", "b", "draw"], ["failed", "b", "draw"], ["cancelled", "b", "draw"], ["interrupted", "b", "draw"],
    ["confirm", "a", "Which cast?"],
  ]);
  ws.close();
});

test("workflow task deliveries notify independently of the ledger and snapshot replay", async () => {
  const peer = new Peer();
  const root = { ...agent("main"), mainSessionId: "owner" };
  const worker = { ...agent("worker"), mainSessionId: "node-session", workflowOwner: "owner" };
  snapshot(peer, [root, worker]);
  peer.requests.set(History.page, ({ sessionId }) => ({ updates: [], cursor: null, agent: sessionId === "owner" ? root : worker }));
  const node = { name: "Draft", kind: "task", agentId: "worker", target: "work", status: "running" };
  const flow = { sessionId: "owner", version: "1", state: "running", nodes: [node], edges: [], paused: false };
  peer.requests.set(Workflow.list, () => ({ workflows: [flow] }));
  const notices: Notice[] = [];
  const ws = workspace(peer, n => notices.push(n));
  await ws.load();
  const update = workflow => peer.emit(Workflow.update, { workflow });
  const choosing = { ...flow, nodes: [{ ...node, status: "choosing", target: "delivery", deliveryId: "delivery" }] };
  update(choosing);
  const done = { ...flow, nodes: [{ ...choosing.nodes[0], status: "completed" }] };
  update(done);
  update(done);
  // A new graph result can be accepted with an additional assignment already running on that agent.
  const extra = { ...done, nodes: [{ ...node, status: "running", deliveryId: "second-delivery" }] };
  update(extra);
  const end = { ...done, state: "completed", nodes: [{ ...extra.nodes[0], status: "completed", target: "second-delivery", additionalResults: [{ id: "extra", summary: "Review" }] }] };
  update(end);
  update(end);
  assert.deepEqual(notices.map(n => [n.kind, n.name, n.detail]), [
    ["done", "worker", "Draft"], ["done", "worker", "Draft"], ["done", "worker", "Review"], ["workflow", "main", ""],
  ]);
  ws.close();
});

test("live ask and approval requests carry their exact entry and close on withdrawal", async () => {
  const peer = new Peer();
  const worker = { ...agent("worker"), mainSessionId: "node-session", workflowOwner: "owner" };
  snapshot(peer, [worker]);
  const id = "q";
  const record = { sessionUpdate: "session_info_update", _meta: { [Question.key]: { id, state: "open", source: "acp",
    questions: [{ kind: "text", question: "How many?" }] } } };
  peer.requests.set(History.page, () => ({ updates: [record], cursor: null, agent: worker }));
  const notices: Notice[] = [];
  const ws = workspace(peer, n => notices.push(n));
  const question = new AbortController(), permission = new AbortController();
  const approval = peer.requests.get("session/request_permission")({ sessionId: worker.mainSessionId, title: "Read notes", options: [] }, { signal: permission.signal });
  const form = peer.requests.get("elicitation/create")({ sessionId: worker.mainSessionId, mode: "form", message: "How many?",
    requestedSchema: { type: "object", properties: { count: { type: "string", title: "How many?" } } }, _meta: { [Question.key]: { id } } }, { signal: question.signal });
  await ws.load();
  ws["rebuildHistory"]("worker");
  peer.emit("session/update", { sessionId: worker.mainSessionId, update: record });
  assert.deepEqual(notices.map(n => [n.kind, n.name]), [["permission", "worker"], ["question", "worker"]]);
  assert.equal(notices[1].entryId, "node-session:question:q");
  const pending = ws["transcripts"].get("worker");
  assert.ok(pending.find(e => e.id === notices[1].entryId)?.answerable);
  permission.abort();
  question.abort();
  assert.deepEqual(await approval, { outcome: { outcome: "cancelled" } });
  assert.deepEqual(await form, { action: "cancel" });
  assert.equal(pending.find(e => e.id === notices[0].entryId)?.outcome, "cancelled");
  assert.equal(pending.find(e => e.id === notices[1].entryId)?.answerable, false);
  ws.close();
});

// ---- what the user sees of a message is what became of it ---------------------------------------------------------

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Accepted, Discarded, Ledger, MessageDelivery, OriginExt, Redelivered } from "@xsb/protocol";

function sending(t: any) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xsb-outbox-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const peer = new Peer();
  snapshot(peer, [{ ...agent("a"), mainSessionId: "s" }] as any);
  peer.requests.set(History.page, () => ({ updates: [], cursor: null, state: "idle", agent: { ...agent("a"), mainSessionId: "s" } }));
  const open = () => new Workspace(new Paths(dir), peer as any, (e) => e.message, () => {}, () => {});
  return { dir, peer, open };
}
const inputs = (snap: any) => snap.transcripts.a.filter((e: any) => e.kind === "input");

test("opening deferred history preserves unsent inputs and settles those with saved receipts", async t => {
  const { dir, peer, open } = sending(t);
  const outbox = path.join(dir, ".xsb2", "desktop");
  fs.mkdirSync(outbox, { recursive: true });
  const item = { agentId: "a", content: [{ type: "text", text: "outbox" }] };
  fs.writeFileSync(path.join(outbox, "outbox.json"), JSON.stringify({ local: item, received: item }));
  // The outbox status is unknown until a saved receipt for one of the inputs is read.
  const a = { ...agent("a"), mainSessionId: "s" };
  peer.requests.set(History.page, ({ attachOnly }) => attachOnly
    ? { agent: a, updates: [], cursor: 100, deferred: true }
    : { agent: a, updates: [{ sessionUpdate: "user_message_chunk", messageId: "received", content: item.content[0] }], cursor: null });
  peer.requests.set(Ledger.status, () => ({ states: { local: "unknown", received: "unknown" } }));
  const ws = open();
  assert.equal(inputs(await ws.load()).filter(entry => entry.unsent).length, 2);
  const page = await ws.history("a", true);
  assert.deepEqual(page.entries.map(entry => [entry.id, !!entry.unsent]), [["s:received", false], ["s:local", true]]);
  assert.deepEqual(Object.keys(ws["readOutbox"]()), ["local"]);
  ws.close();
});

test("assistant-only input stays out of the task chat while queued, inserted, or discarded", async (t) => {
  const { peer, open } = sending(t);
  const ws = open();
  await ws.load();
  const update = (change: object) => peer.emit("session/update", { sessionId: "s", update: change });
  const info = (key: string, value: object) => update({ sessionUpdate: "session_info_update", _meta: { [key]: value } });
  const internal = { type: "text", text: "resume the saved assignment", annotations: { audience: ["assistant"] } };
  const visible = { type: "text", text: "Use the earlier date." };
  const system = { kind: "system" }, user = { kind: "user" };
  const chunk = (messageId: string, origin: object, content: object) =>
    update({ sessionUpdate: "user_message_chunk", messageId, content, _meta: { [OriginExt.key]: origin } });
  info(Accepted.key, { messageId: "task", origin: system, content: [internal] });
  info(MessageDelivery.key, { messageId: "task", state: "queued", isHead: true, canSendNow: true });
  chunk("task", system, internal);
  info(Discarded.key, { messageId: "cancelled", origin: system, content: [internal], reason: "expired" });
  assert.deepEqual(inputs(await ws.load()), []);

  info(Accepted.key, { messageId: "correction", origin: user, content: [internal, visible] });
  assert.deepEqual(inputs(await ws.load()).map(entry => entry.content), [[visible]]);
  chunk("correction", user, internal);
  chunk("correction", user, visible);
  const [received] = inputs(await ws.load());
  assert.deepEqual(received.content, [visible]);
  assert.ok(!received.pending);
  ws.close();
});

test("a message xsb did not take stays in the transcript, marked, and after a restart is still there to send again under its id", async (t) => {
  const { peer, open } = sending(t);
  const ws = open();
  await ws.load();
  const sent: any[] = [];
  peer.requests.set("session/prompt", (p: any) => { sent.push(p._meta[OriginExt.key]); throw new Error("connection lost"); });
  await ws.send("a", [{ type: "text", text: "hello" }]);
  let [entry] = inputs(await ws.load());
  assert.equal(entry.unsent, true, "not deleted: marked as not delivered");
  assert.equal(entry.detail, "connection lost");
  ws.close();
  // After a restart the hub is asked: it never got it, so it is shown again, and sent again under the same id.
  peer.requests.set(Ledger.status, (p: any) => ({ states: Object.fromEntries(p.messageIds.map((id: string) => [id, "unknown"])) }));
  const again = open();
  [entry] = inputs(await again.load());
  assert.equal(entry.unsent, true);
  peer.requests.set("session/prompt", (p: any) => { sent.push(p._meta[OriginExt.key]); return { messageId: p._meta[OriginExt.key].messageId }; });
  await again.resend("a", entry.id);
  assert.equal(sent.length, 2);
  assert.notEqual(sent[1].messageId, sent[0].messageId, "explicit resend is a new input");
  again.close();
});

test("a message xsb recorded follows its records: waiting, owed, given later, and never appended to itself", async (t) => {
  const { peer, open } = sending(t);
  const ws = open();
  await ws.load();
  const update = (u: any) => peer.emit("session/update", { sessionId: "s", update: u });
  const info = (key: string, value: any) => update({ sessionUpdate: "session_info_update", _meta: { [key]: value } });
  const said = [{ type: "text", text: "first" }];
  info(Accepted.key, { messageId: "m1", origin: { kind: "user", messageId: "m1" }, content: said });
  let [entry] = inputs(await ws.load());
  assert.equal(entry.pending, true, "waiting");
  info(Discarded.key, { messageId: "m1", origin: { kind: "user" }, content: [], reason: "failed", detail: "rate limited", owed: true });
  [entry] = inputs(await ws.load());
  assert.deepEqual([entry.discarded, entry.owed, entry.reason, entry.content], [true, true, "failed", said], "kept, with its content, and why");
  info(Redelivered.key, { messageIds: ["m1"], with: "m2" });
  [entry] = inputs(await ws.load());
  assert.equal(entry.redelivered, true);
  info(Accepted.key, { messageId: "m3", origin: { kind: "user", messageId: "m3" }, content: [{ type: "text", text: "third" }] });
  update({ sessionUpdate: "user_message_chunk", messageId: "m3", content: { type: "text", text: "third" }, _meta: { [OriginExt.key]: { kind: "user" } } });
  const third = inputs(await ws.load()).find((e: any) => e.id === "s:m3");
  assert.deepEqual(third.content, [{ type: "text", text: "third" }], "the waiting entry became the one in the conversation");
  assert.ok(!third.pending);
  ws.close();
});

test("standard tool starts and split UTF-8 terminal bytes update a tool without changing foreground activity", async () => {
  const peer = new Peer(); snapshot(peer, [agent("a")]);
  const ws = workspace(peer); await ws.load(); ws["sessionAgent"].set("s", "a");
  const emit = update => peer.emit("session/update", { sessionId: "s", update });
  emit({ sessionUpdate: "tool_call", toolCallId: "c", title: "Run command", status: "in_progress", content: [{ type: "terminal", terminalId: "terminal" }] });
  const activity = ws["activities"].get("a");
  assert.equal(activity?.detail, "Run command");
  emit({ sessionUpdate: "user_message_chunk", messageId: "assignment", content: { type: "text", text: "Run the check" } });
  assert.equal(ws["activities"].get("a"), activity, "a late insertion receipt preserves the running tool and its start time");
  const bytes = Buffer.from("输出");
  emit({ sessionUpdate: "terminal_output_chunk", terminalId: "terminal", data: bytes.subarray(0, 2).toString("base64") });
  emit({ sessionUpdate: "terminal_output_chunk", terminalId: "terminal", data: bytes.subarray(2).toString("base64") });
  let tool = ws["transcripts"].get("a").find(e => e.kind === "tool");
  assert.equal(tool.title, "Run command"); assert.equal(tool.terminalOutput, "输出");
  emit({ sessionUpdate: "terminal_update", terminalId: "terminal", output: { data: Buffer.from("snapshot").toString("base64") }, exitStatus: { exitCode: 0 } });
  tool = ws["transcripts"].get("a").find(e => e.kind === "tool");
  assert.equal(tool.terminalOutput, "snapshot", "snapshot replaces rather than duplicates prior chunks");
  ws.close();
});

test("idle does not fail background tool cards, including opaque terminal IDs distinct from tool IDs", async () => {
  const peer = new Peer(); snapshot(peer, [{ ...agent("a"), mainSessionId: "s" }]);
  const ws = workspace(peer); await ws.load(); ws["sessionAgent"].set("s", "a");
  const emit = update => peer.emit("session/update", { sessionId: "s", update });
  emit({ sessionUpdate: "tool_call", toolCallId: "call:opaque", title: "Independent work", status: "in_progress", content: [{ type: "terminal", terminalId: "terminal:opaque" }] });
  emit({ sessionUpdate: "state_update", state: "idle", background: [{ type: "terminal", terminalId: "terminal:opaque" }] });
  const tool = ws["transcripts"].get("a").find(e => e.kind === "tool");
  assert.equal(tool.status, "running");
  assert.equal(ws["activities"].get("a"), undefined);
  ws.close();
});

test("a tool moved to the background leaves foreground activity while its card still receives updates", async t => {
  const peer = new Peer(), a = { ...agent("a"), state: "running", mainSessionId: "s" };
  snapshot(peer, [a]);
  peer.requests.set(History.page, () => ({ agent: a, updates: [], cursor: null }));
  const ws = workspace(peer); t.after(() => ws.close());
  await ws.load();
  const emit = update => peer.emit("session/update", { sessionId: "s", update });
  const tool = (toolCallId, fields) => emit({ sessionUpdate: "tool_call_update", toolCallId, ...fields });
  const activity = () => ws["activities"].get("a");
  tool("build", { title: "Build", status: "in_progress", content: [{ type: "terminal", terminalId: "shell" }] });
  peer.emit(SessionControls.update, { agentId: "a", controls: { background: [{ type: "terminal", terminalId: "shell" }] } });
  assert.equal(activity().kind, "waiting");
  tool("finish", { title: "Finish", status: "pending" });
  tool("build", { status: "paused" });
  assert.equal(activity().detail, "Finish");
  tool("finish", { status: "completed" });
  assert.equal(activity().kind, "waiting");
  emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Ready" } });
  tool("build", { status: "completed" });
  assert.equal(activity().kind, "writing");
  assert.equal(ws["transcripts"].get("a").find(e => e.id === "s:build").status, "done");
});

test("queued input projects user controls and in-flight input cannot be cancelled as queued", async t => {
  const { peer, open } = sending(t);
  const ws = open(); await ws.load();
  const info = (key: string, value: any) => peer.emit("session/update", { sessionId: "s", update: { sessionUpdate: "session_info_update", _meta: { [key]: value } } });
  for (const id of ["q1", "q2"]) info(Accepted.key, { messageId: id, origin: { kind: "agent", agentId: "b", sessionId: "sb" }, content: [{ type: "text", text: id }] });
  info(MessageDelivery.key, { messageId: "q1", state: "queued", isHead: true, canCancel: true, canSendNow: true, targetTurnId: "turn" });
  info(MessageDelivery.key, { messageId: "q2", state: "queued", isHead: false, canCancel: true, canSendNow: false, targetTurnId: "turn" });
  const calls: any[] = [];
  peer.requests.set(MessageDelivery.sendNow, p => { calls.push(p); return {}; });
  peer.requests.set(MessageDelivery.cancel, p => { calls.push(p); return {}; });
  await assert.rejects(ws.sendMessageNow("a", "s:q2"), /queue head/);
  await ws.sendMessageNow("a", "s:q1");
  assert.deepEqual(calls[0], { sessionId: "s", messageId: "q1", targetTurnId: "turn" });
  info(MessageDelivery.key, { messageId: "q1", state: "sending", isHead: false, canCancel: false, canSendNow: false });
  await assert.rejects(ws.cancelMessage("a", "s:q1"), /no longer queued/);
  await ws.cancelMessage("a", "s:q2");
  assert.equal(calls[1].messageId, "q2");
  info(Discarded.key, { messageId: "q2", origin: { kind: "agent", agentId: "b", sessionId: "sb" }, content: [], reason: "interrupted" });
  const interrupted = inputs(await ws.load()).find((e: any) => e.id === "s:q2");
  assert.equal(interrupted.discarded, true);
  assert.equal(interrupted.content[0].text, "q2");
  ws.close();
});

test("background work: its approval outlives the turn, it counts as work at quit, its card says so and its end notifies once", async () => {
  const peer = new Peer();
  const a = { ...agent("a"), mainSessionId: "sa" };
  snapshot(peer, [a]);
  peer.requests.set(History.page, () => ({ updates: [], cursor: null, agent: a }));
  const notices: Notice[] = [];
  const ws = workspace(peer, n => notices.push(n));
  await ws.load();
  await ws.history("a");
  const update = (u: object) => peer.emit("session/update", { sessionId: "sa", update: u });
  update({ sessionUpdate: "tool_call", toolCallId: "bg", title: "Build", status: "in_progress" });
  // The Hub's order: the controls with the list, then the agent, then the backend's state_update.
  peer.emit(SessionControls.update, { agentId: "a", controls: { connected: true, configOptions: [], selected: {},
    background: [{ type: "tool_call", id: "bg", title: "Build", cancellable: true }] } });
  peer.emit(Agents.update, { agent: { ...a, background: 1 } });
  update({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn", background: [{ type: "tool_call", toolCallId: "bg" }] });
  const card = () => ws["transcripts"].get("a").find((e: any) => e.id === "sa:bg");
  assert.equal(card().background, true);
  assert.equal(card().status, "running", "a background tool is not failed when its turn ends");
  assert.deepEqual(ws.working(), ["a"], "quitting asks while background work runs");

  const signal = new AbortController().signal;
  const approval = peer.requests.get("session/request_permission")({ sessionId: "sa", title: "Publish",
    subject: { type: "tool_call", toolCall: { toolCallId: "bg" } }, _meta: { [BackgroundRequest.key]: { toolCallId: "bg" } },
    options: [{ optionId: "yes", kind: "allow_once", name: "Allow" }] }, { signal });
  await Promise.resolve();
  const entry = ws["transcripts"].get("a").find((e: any) => e.kind === "permission");
  assert.equal(entry.background, true);
  assert.equal(entry.turnId, null);
  // Neither another idle nor the user's stop of the turn withdraws it.
  update({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn", background: [{ type: "tool_call", toolCallId: "bg" }] });
  (peer as any).notify = () => {};
  await ws.cancel("a");
  ws.permit(entry.id, true);
  assert.deepEqual(await approval, { outcome: { outcome: "selected", optionId: "yes" } });

  update({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn", background: [] });
  assert.equal(card().background, undefined);
  assert.equal(card().backgroundEnded, true, "it left the list with no final status");
  assert.equal(card().status, "unknown");
  peer.emit(Agents.update, { agent: a });
  peer.emit(Agents.update, { agent: a });
  assert.deepEqual(notices.filter(n => n.kind === "background").map(n => n.name), ["a"]);
  assert.deepEqual(ws.working(), []);

  let asked: any;
  peer.requests.set(SessionControls.cancelBackground, (p: any) => { asked = p; return {}; });
  await ws.cancelBackground("a", "terminal", "t1");
  assert.deepEqual(asked, { sessionId: "sa", type: "terminal", id: "t1" });
  ws.close();
});
