import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { text, isAssistantOnly, Boundaries, ConversationEvent, RunExt, TurnExt, TurnFailure, RpcError, OriginExt, CONNECTION_CLOSED } from "@xsb/protocol";
import type { Addr, ContentBlock, Task } from "@xsb/protocol";
import { Store } from "@xsb/store";
import { Delivery } from "../src/delivery.ts";
import { Requests } from "../src/requests.ts";
import { Hooks, isVeto } from "../src/hooks.ts";
import { Kernel, USER } from "../src/kernel.ts";
import { Paths } from "../src/paths.ts";
import { LiveSession } from "../src/session.ts";
import { State, ops } from "../src/state.ts";
import type { MailItem } from "../src/state.ts";
import { deferred, newId } from "../src/util.ts";
import { backendLimits } from "../src/config.ts";
import { contextRef, textTokens } from "../src/context.ts";

/** A hub over a fresh directory, or, given `reopen`, over one a previous hub left (a restart). */
function setup(t: test.TestContext, reopen?: string) {
  const dir = reopen ?? fs.mkdtempSync(path.join(os.tmpdir(), "xsb-turns-"));
  const paths = new Paths(dir), state = new State(new Store(paths.dir));
  state.load();
  const A = { agentId: "a", sessionId: "sa" }, B = { agentId: "b", sessionId: "sb" }, C = { agentId: "c", sessionId: "sc" };
  if (!reopen) for (const to of [A, B, C]) state.commit([
    ops.putAgent({ id: to.agentId, name: to.agentId, description: "", backend: "mock", workspace: dir, createdAt: "" }),
    ops.putSession({ id: to.sessionId, agentId: to.agentId, main: true, createdAt: "", updatedAt: "" }),
  ]);
  const hooks = new Hooks<any, any>({ log() {}, vetoed() {}, deadLetter(_point, _event, error) { throw error; } });
  const effects: string[] = [], prompts: string[] = [];
  const promptBlocks: ContentBlock[][] = [];
  const hub: any = {
    state, paths, live: new Map(), stopping: false,
    agentChanged() {}, archive: { newInput() {}, refreshSoon() {} }, log() {},
    requests: { asked: [] as any[], cancel() {}, permission(_s: unknown, _r: unknown, _signal: unknown, scope: any) { this.asked.push(scope); return Promise.resolve({ outcome: { outcome: "cancelled" } }); } }, limits: () => backendLimits("mock"),
    agent: (id: string) => state.agents.get(id), role: () => ({ grants: ["dispatch", "message"], skills: [] }),
    toolServers: () => [{ from: "role", server: { name: "render" } }],
    rotateBridge() { effects.push("revoke"); }, revokePublications() {}, backends: { stop() { effects.push("stop process"); } },
  };
  const kernel = new Kernel(state, hooks);
  hub.kernel = kernel;
  hub.hooks = hooks;
  hub.delivery = new Delivery(hub);
  const heldMessageIds = new Set<string>();
  const heldReplies = new Map<string, { session: LiveSession; resolve(id: string): void }>();
  let holdSteered = false;
  for (const to of [A, B, C]) {
    const session = new LiveSession(hub, state.sessions.get(to.sessionId)!);
    hub.live.set(to.sessionId, session);
    let generation = 0;
    const pending = new Set<(error: unknown) => void>();
    const backend = {
      caps: {},
      async prompt(_id: string, blocks: any[], origin?: any) {
        prompts.push(blocks.map((b) => b.text).join("\n"));
        promptBlocks.push(blocks);
        if (heldMessageIds.delete(origin?.messageId) || holdSteered && origin?.steered) return new Promise<string>((resolve, reject) => { pending.add(reject); heldReplies.set(origin.messageId, { session, resolve }); });
        session.onBackendUpdate({ sessionUpdate: "state_update", state: "running" });
        return "receipt";
      },
      cancel() { effects.push("cancel"); for (const reject of pending) reject(RpcError.cancelled()); pending.clear(); }, close(id: string) { effects.push(`close ${id}`); }, stop() { effects.push("close transport"); },
    };
    (session.binding as any).ensure = async () => {
      if (!(session.binding as any).backend) {
        (session.binding as any).backend = backend;
        (session.binding as any).setup = { availableCommands: [] };
        session.save({ backendSessionId: `backend-${to.agentId}-${++generation}`, renew: undefined, contextEpoch: (session.rec.contextEpoch ?? 0) + 1 });
      }
      return backend;
    };
  }
  const session = hub.live.get(B.sessionId) as LiveSession;
  /** The user says `said` in `to`, as a client would; it is answered once inserted. Returns the message id. */
  const say = (to: Addr, said: string): string => {
    const messageId = newId("m");
    void hub.delivery.fromUser(hub.live.get(to.sessionId), [text(said)], { kind: "user", messageId }).catch(() => {});
    return messageId;
  };
  /** The user gives `to` a task: their message `said` opens it, or is more of the one open there. */
  const give = (to: Addr, said: string): Task => state.tasks.get(state.ledger.get(say(to, said))!.taskId!)!;
  const settle = async () => { for (let i = 0; i < 5; i++) { await hooks.settled(); await Promise.resolve(); } };
  const stop = (task: Task) => {
    const answer = hub.delivery.cancelTask(state.tasks.get(task.id) ?? task);
    assert.ok(!isVeto(answer));
    return answer;
  };
  const idle = (reason = "end_turn") => {
    session.onBackendUpdate({ sessionUpdate: "state_update", state: "running" });
    session.onBackendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: reason });
  };
  const holdPrompts = () => { holdSteered = true; };
  const acceptHeld = (id: string) => {
    const reply = heldReplies.get(id); assert.ok(reply, `pending standard prompt ${id}`);
    reply.session.onBackendUpdate({ sessionUpdate: "state_update", state: "running" });
    heldReplies.delete(id); reply.resolve(`receipt:${id}`);
  };
  const unread = (id: string) => {
    if (!(session as any).offered) heldMessageIds.add(id);
    const item: MailItem = { id, to: B, from: { kind: "user" }, kind: "message", prompt: [text(id)], ts: "" };
    state.commit([ops.enqueue(item)]);
    kernel.mark(id, "submitted");
    return session.steer({ item, origin: { ...item.from, messageId: id }, prompt: [text(id)] })!;
  };
  // Clear bounded stop timers even when an assertion fails before confirmation.
  t.after(async () => {
    await hooks.settled();
    for (const live of hub.live.values()) clearTimeout((live as any).stopTimer);
    if (!reopen) fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, paths, state, hooks, kernel, hub, effects, prompts, promptBlocks, A, B, C, session, say, give, settle, stop, idle, unread, holdPrompts, acceptHeld };
}

test("ACP audiences of the user's words reach the model as the user gave them", async t => {
  const { session, promptBlocks, idle, settle } = setup(t);
  const user = { ...text("Change my dates"), annotations: { audience: ["user", "assistant"] } };
  const accepted = session.enqueue({ origin: { kind: "user" }, prompt: [user] });
  await accepted.inserted.promise;
  assert.deepEqual(promptBlocks[0].filter(b => !isAssistantOnly(b)), [user]);
  idle(); await settle();
});

test("a Codex context refusal, shown as text before its error, recovers like Claude's", async (t) => {
  const { session, state, A, B, give, settle } = setup(t);
  const task = give(B, "too much context for codex"); await settle();
  const prior = session.rec.backendSessionId!;
  const said = "Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying.";
  session.onBackendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: said + "\n\n" } });
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "error", error: { code: -32603, message: "Internal error", data: { message: said, codexErrorInfo: "contextWindowExceeded" } } });
  await settle();
  assert.equal(session.busy, true, "the input is given again in a new backend session");
  assert.notEqual(session.rec.backendSessionId, prior);
  assert.equal(session.rec.contextRecovery?.attempts, 1);
  assert.equal(state.tasks.get(task.id)!.status, "running");
});

test("context refusal recovers the same task without publishing a terminal result, and records the attempt", async (t) => {
  const { session, state, hub, A, B, give, settle, effects } = setup(t);
  const task = give(B, "too much context"); await settle();
  const prior = session.rec.backendSessionId!;
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "error", error: { code: -32603, message: "Internal error: Prompt is too long", data: { errorKind: "invalid_request" } } });
  await settle();
  assert.equal(session.busy, true);
  assert.notEqual(session.rec.backendSessionId, prior);
  assert.equal(state.tasks.get(task.id)!.status, "running");
  assert.equal(session.rec.contextRecovery?.attempts, 1);
  assert.ok(effects.includes(`close ${prior}`));
  const reloaded = new State(state.store); reloaded.load();
  assert.equal(reloaded.sessions.get(B.sessionId)!.contextRecovery?.attempts, 1);
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
  await settle();
  assert.equal(state.tasks.get(task.id)!.status, "completed");
  assert.equal(session.rec.contextRecovery, undefined);
});

test("a prompt rejection for overflow retires the backend before another turn", async (t) => {
  const { session, A, B, give, settle } = setup(t);
  await (session.binding as any).ensure();
  const backend = (session.binding as any).backend;
  backend.prompt = async () => { throw new RpcError(-32603, "Internal error: Prompt is too long"); };
  give(B, "rejected prompt"); await settle();
  assert.equal(session.busy, false);
  assert.equal(session.rec.backendSessionId, undefined);
  assert.equal(session.rec.renew, true);
});

test("reported context windows reserve headroom below the configured token limit", async (t) => {
  const { session, A, B, give, settle, idle } = setup(t);
  give(B, "small window"); await settle();
  session.onBackendUpdate({ sessionUpdate: "usage_update", used: 8000, size: 10000 });
  idle(); await settle();
  assert.equal(session.rec.backendSessionId, undefined);
  assert.equal(session.rec.renew, true);
  assert.equal(session.rec.used, undefined);
});

test("renewal waits for a reported window and then renews at 80% of it, or at a lower sessionTokens", async (t) => {
  const { session, hub, A, B, give, settle, idle } = setup(t);
  const turn = async (used: number, size?: number) => {
    give(B, `uses ${used}`); await settle();
    session.onBackendUpdate({ sessionUpdate: "usage_update", used, ...(size ? { size } : {}) });
    idle(); await settle();
  };
  const limits = backendLimits("mock");
  await turn(500_000);
  assert.equal(session.rec.renew, undefined, "no window reported: no renewal on a guess");
  await turn(376_843, 1_000_000);
  assert.equal(session.rec.renew, undefined, "a 1M window is not renewed at 376K");
  await turn(820_000, 1_000_000);
  assert.equal(session.rec.renew, true, "80% of the reported window renews");

  hub.limits = () => ({ ...limits, sessionTokens: 200_000 });
  await turn(210_000, 1_000_000);
  assert.equal(session.rec.renew, true, "a sessionTokens the user lowered caps a larger window");
});

test("unrelated backend failures retain the conversation", async (t) => {
  const { session, A, B, give, settle } = setup(t);
  give(B, "rate limited"); await settle();
  const prior = session.rec.backendSessionId;
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "error", error: { code: -32603, message: "Rate limit exceeded" } });
  await settle();
  assert.equal(session.rec.backendSessionId, prior);
  assert.equal(session.rec.renew, undefined);
});

test("observed execution prevents prompt replay and only publishes the terminal failure", async (t) => {
  const { session, state, A, B, give, settle, prompts } = setup(t);
  const task = give(B, "external write"); await settle();
  const count = prompts.length;
  session.onBackendUpdate({ sessionUpdate: "tool_call_update", toolCallId: "write", title: "Send request", status: "completed" });
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "error", error: { code: -32603, message: "Internal error: Prompt is too long" } });
  await settle();
  assert.equal(prompts.length, count);
  assert.equal(state.tasks.get(task.id)!.status, "failed");
  assert.equal(session.rec.renew, true);
});

test("a fresh oversized task is given as an excerpt and its file, neither failed nor silently cut", async (t) => {
  const { session, state, B, give, settle, prompts } = setup(t);
  const task = give(B, "x".repeat(100000));
  await settle();
  assert.equal(session.busy, true);
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0].length < 10_000 && /saved whole at \S+;/.test(prompts[0]));
  assert.equal(state.tasks.get(task.id)!.status, "running");
  assert.equal(state.tasks.get(task.id)!.instructions.length, 100000);
  assert.equal(session.rec.contextRecovery, undefined);
});

test("a task stopped before deferred delivery never opens a turn", async (t) => {
  const { state, B, give, settle, stop, prompts, session } = setup(t);
  const task = give(B, "stopped before delivery");
  stop(task);
  await settle();
  assert.equal(session.busy, false);
  assert.equal(prompts.length, 0);
  assert.equal(state.tasks.get(task.id)!.status, "cancelled");
});

test("user cancellation during binding recovery cannot resume the old task", async (t) => {
  const { session, kernel, state, A, B, give, settle, hub } = setup(t);
  const task = give(B, "cancel recovery"); await settle();
  let finish!: () => void;
  (session.binding as any).ensure = () => new Promise<void>((resolve) => { finish = resolve; });
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "error", error: { code: -32603, message: "Internal error: Prompt is too long" } });
  assert.equal(session.current!.recovering, true);
  hub.delivery.userStop(session);
  await settle();
  finish(); await settle();
  assert.equal(state.tasks.get(task.id)!.status, "cancelled");
  assert.equal(session.busy, false);
});

test("a refusal is compacted in the same backend session first; a user stop during compaction cancels the turn", async (t) => {
  for (const stopping of [false, true]) {
    const { session, state, A, B, give, settle, hub, prompts } = setup(t);
    const task = give(B, "compact first"); await settle();
    const backendId = session.rec.backendSessionId;
    const asked: string[] = [];
    const backend = (session.binding as any).backend;
    backend.conn = { request: async (_method: string, p: any) => { asked.push(p.prompt[0].text); return {}; } };
    (session.binding as any).setup = { availableCommands: [{ name: "compact" }] };
    const before = prompts.length;
    session.onBackendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "error", error: { code: -32603, message: "Internal error: Prompt is too long" } });
    await settle();
    assert.deepEqual(asked, ["/compact"]);
    assert.ok(session.current!.compacting, "compacting before the input is given again");
    if (stopping) {
      hub.delivery.userStop(session);
      session.onBackendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "cancelled" });
      await settle();
      assert.equal(state.tasks.get(task.id)!.status, "cancelled");
      assert.equal(prompts.length, before, "a stopped turn's input is not given again");
      continue;
    }
    session.onBackendUpdate({ sessionUpdate: "state_update", state: "running" });
    session.onBackendUpdate({ sessionUpdate: "agent_message_chunk", content: text("Compacted.") });
    session.onBackendUpdate({ sessionUpdate: "compaction_update", compactionId: "c1", status: "completed" });
    session.onBackendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
    await settle(); await settle();
    assert.equal(session.rec.backendSessionId, backendId, "the same backend session");
    assert.equal(prompts.length, before + 1, "the input is given again after compaction");
    assert.equal(state.tasks.get(task.id)!.status, "running");
    const updates = state.store.read(Paths.transcript(B.agentId, B.sessionId)).map((r: any) => r.update);
    assert.deepEqual(updates.flatMap((u: any) => u._meta?.[Boundaries.key]?.kind ?? []), ["compacted"]);
    assert.ok(!updates.some((u: any) => u.content?.text === "Compacted."), "the command's own output is not shown");
  }
});

test("user input during context recovery joins that turn before backend insertion", async (t) => {
  const { session, say, B, give, settle, prompts } = setup(t);
  const task = give(B, "recovering work"); await settle();
  const bind = (session.binding as any).ensure;
  let finish!: () => void;
  (session.binding as any).ensure = async () => { await new Promise<void>(resolve => { finish = resolve; }); return bind(); };
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "error", error: { code: -32603, message: "Internal error: Prompt is too long" } });
  assert.equal(session.current!.recovering, true);
  const turn = session.current!;
  say(B, "new user constraint");
  await settle();
  assert.equal(session.current, turn);
  assert.ok(session.current!.inputs.some(i => i.content.some(b => b.type === "text" && b.text === "new user constraint")));
  finish(); await settle();
  assert.equal(session.current!.first.item!.taskId, task.id);
  assert.match(prompts.at(-1)!, /new user constraint/, "accepted corrections are in the first recovered model request");
});

test("handoff content yields budget to the new instructions without losing its retrieval reference", async (t) => {
  const { session, hub, B, give, settle, prompts } = setup(t);
  const body = "historical decision\n".repeat(2000);
  const { ref, relativeFile } = contextRef(hub.paths, session.agentId, body);
  session.save({ contextCheckpoint: ref });
  (session.context as any).handoffPreface = body;
  session.context.preface(body);
  const task = give(B, "x".repeat(20000)); await settle();
  assert.equal(session.current?.inserted, true);
  assert.ok(prompts[0].includes(relativeFile));
  assert.ok(textTokens(prompts[0]) + 8192 <= 32000);
  assert.ok(prompts[0].includes(task.instructions), "new instructions are intact");
});

test("a migrated conversation that saw the old tool learns its file on resume, once inserted", async t => {
  const { session, hub, idle, prompts, settle } = setup(t);
  const { ref, relativeFile } = contextRef(hub.paths, session.agentId, "older decision");
  const backend = await session.binding.ensure();
  const moved = { ref, agentId: "a", sessionId: "sa", title: "Previous", backend: "old" };
  session.save({ migratedFrom: moved });
  hub.systemPromptFor = () => "agent instructions";
  hub.toolsKeyFor = () => "";
  hub.backendToolServers = () => [];
  let rejectResume = false;
  Object.assign(backend, { open() {}, conn: { request(method: string) {
    if (rejectResume && method === "session/resume") throw Error("unknown backend session");
    return { sessionId: "next" };
  } } });
  await (session.binding as any).bind(backend);
  const receipt = deferred<string>();
  const offer = backend.prompt.bind(backend);
  backend.prompt = async (...args) => { await offer(...args); return receipt.promise; };
  const first = session.enqueue({ origin: { kind: "user" }, prompt: [text("Look up that decision")] });
  await settle();
  assert.ok(prompts[0].includes(relativeFile));
  assert.ok(prompts[0].includes(path.posix.dirname(relativeFile) + "/<hash>.txt"), "old bare references resolve inside this agent's directory");
  assert.ok(!prompts[0].includes("older decision"));
  assert.equal(session.rec.migratedFrom?.pending, undefined);
  receipt.resolve("received");
  await first.inserted.promise;
  assert.equal(session.rec.migratedFrom?.pending, false);
  idle(); await settle();

  await session.enqueue({ origin: { kind: "user" }, prompt: [text("Continue")] }).inserted.promise;
  assert.ok(!prompts.at(-1)!.includes(relativeFile), "the file notice is not sent on each turn");
  idle(); await settle();

  await (session.binding as any).bind(backend);
  await session.enqueue({ origin: { kind: "user" }, prompt: [text("Continue after reconnecting")] }).inserted.promise;
  assert.ok(prompts.at(-1)!.includes(relativeFile), "a new binding can rediscover the file");
  idle(); await settle();

  rejectResume = true;
  await (session.binding as any).bind(backend);
  assert.equal(session.rec.migratedFrom, undefined);
  await session.enqueue({ origin: { kind: "user" }, prompt: [text("Start fresh")] }).inserted.promise;
  assert.ok(!prompts.at(-1)!.includes(relativeFile), "failed resume never reintroduces the old history");
});

test("a clear retires the migrated snapshot, including clears recorded by older Hubs", t => {
  const { session, hub, state } = setup(t);
  const { ref } = contextRef(hub.paths, session.agentId, "before the clear");
  const moved = { ref, agentId: "a", sessionId: "sa", title: "Previous", backend: "old" };
  session.save({ migratedFrom: { ...moved, pending: true } });
  session.clear();
  assert.equal(session.rec.migratedFrom, undefined);
  // Old releases kept the source in the session record even after the transcript boundary.
  for (const kind of ["cleared", "not_restored"]) {
    const file = Paths.transcript(session.agentId, session.id);
    session.save({ migratedFrom: moved }, { file, rec: { update: { sessionUpdate: "session_info_update", _meta: { [Boundaries.key]: { kind } } } } });
    const reopened = new LiveSession(hub, state.sessions.get(session.id)!);
    assert.equal(reopened.migrationSource(), undefined);
    assert.equal(state.sessions.get(session.id)!.migratedFrom, undefined);
  }
});

test("a late receipt from the refused binding cannot land the replacement's input", async (t) => {
  const { session, A, B, give, settle } = setup(t);
  await (session.binding as any).ensure();
  const replies: (() => void)[] = [];
  (session.binding as any).backend.prompt = () => {
    session.onBackendUpdate({ sessionUpdate: "state_update", state: "running" });
    return new Promise<void>((resolve) => replies.push(resolve));
  };
  give(B, "late receipt"); await settle();
  session.onBackendUpdate({ sessionUpdate: "user_message", messageId: "first", content: [text("late receipt")], _meta: { [OriginExt.key]: { messageId: session.current!.first.messageId } } });
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "error", error: { code: -32603, message: "Internal error: Prompt is too long" } });
  await settle();
  assert.equal(replies.length, 2);
  replies[0](); await settle();
  assert.equal(session.current!.inserted, false);
  replies[1](); await settle();
  assert.equal(session.current!.inserted, true);
});

test("execution evidence survives restart and prevents an interrupted input being replayed", async (t) => {
  const { session, state, hub, A, B, give, settle, prompts } = setup(t);
  const task = give(B, "observed write"); await settle();
  session.onBackendUpdate({ sessionUpdate: "tool_call_update", toolCallId: "write", title: "External write", status: "completed" });
  const item = [...state.mail.values()].find(m => m.taskId === task.id)!;
  const reloaded = new State(state.store); reloaded.load();
  assert.equal(reloaded.sessions.get(B.sessionId)!.contextExecution!.messageId, item.id);
  const restarted = new LiveSession(hub, reloaded.sessions.get(B.sessionId)!);
  (restarted.binding as any).ensure = () => { throw new Error("must not replay"); };
  hub.live.set(B.sessionId, restarted);
  const count = prompts.length;
  restarted.enqueue({ item, origin: { ...item.from, messageId: item.id, taskId: task.id, role: "task" }, prompt: [text(task.instructions)] });
  await settle();
  assert.equal(prompts.length, count);
  assert.equal(state.tasks.get(task.id)!.status, "failed");
  assert.match(state.tasks.get(task.id)!.result!, /did not replay/);
});

test("confirmed stop preserves the backend while rejecting old turn-tagged updates", async (t) => {
  const { state, A, B, session, give, settle, stop, idle, effects } = setup(t);
  const old = give(B, "old"); await settle();
  const oldTurn = session.current!.id, oldBackend = session.rec.backendSessionId!;
  stop(old); await settle(); idle("cancelled"); await settle();
  give(B, "new"); await settle();
  const current = session.current!;
  assert.notEqual(current.id, oldTurn);
  assert.equal(session.rec.backendSessionId, oldBackend);
  assert.deepEqual(effects, ["cancel"]);
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "cancelled", _meta: { [TurnExt.key]: { id: oldTurn } } });
  const before = state.store.read(Paths.transcript(B.agentId, B.sessionId)).length;
  session.onBackendUpdate({ sessionUpdate: "agent_message_chunk", content: text("old output"), _meta: { [TurnExt.key]: { id: oldTurn } } }, oldBackend);
  assert.equal(session.current, current);
  assert.equal(state.store.read(Paths.transcript(B.agentId, B.sessionId)).length, before);
});

test("a stop keeps the backend process and session; a late request of the stopped turn is not the new turn's", async (t) => {
  const { session, give, settle, stop, idle, effects, A, B } = setup(t);
  const task = give(B, "old work"); await settle();
  const backend = (session.binding as any).backend, backendSessionId = session.rec.backendSessionId!, token = session.bridgeToken;
  session.onBackendUpdate({ sessionUpdate: "tool_call", toolCallId: "old-tool", title: "old tool", status: "in_progress" } as any);
  stop(task); await settle(); idle("cancelled"); await settle();
  assert.ok(!effects.includes("stop process") && !effects.includes("revoke"), "nothing is fenced off by replacing the process");
  assert.equal((session.binding as any).backend, backend);
  assert.equal(session.rec.backendSessionId, backendSessionId);
  assert.equal(session.bridgeToken, token);
  give(B, "new work"); await settle();
  assert.ok(session.current?.started, "the next turn runs on the same process");
  const late = await session.onBackendPermission({ sessionId: backendSessionId, subject: { toolCall: { toolCallId: "old-tool" } }, options: [] } as any);
  assert.deepEqual(late, { outcome: { outcome: "cancelled" } }, "its tool call ran in the stopped turn");
});

test("a task stop that never receives idle expires and retires the old tools before queueing new work", async (t) => {
  const { effects, state, A, B, session, give, settle, stop } = setup(t);
  const old = give(B, "old"); await settle();
  const oldBackend = session.rec.backendSessionId!;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  stop(old); await settle();
  assert.equal(session.acceptsTools, false);
  t.mock.timers.tick(10_000); await settle();
  assert.equal(session.current, undefined);
  assert.ok(effects.includes("revoke"));
  assert.ok(effects.includes("close transport"));
  assert.equal(session.rec.renew, "stopped");
  give(B, "new"); await settle();
  assert.notEqual(session.rec.backendSessionId, oldBackend);
  const current = session.current;
  const before = state.store.read(Paths.transcript(B.agentId, B.sessionId)).length;
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "idle" }, oldBackend);
  session.onBackendUpdate({ sessionUpdate: "agent_message_chunk", content: text("old output") }, oldBackend);
  assert.equal(session.current, current);
  assert.equal(state.store.read(Paths.transcript(B.agentId, B.sessionId)).length, before);
});

test("a turn that ends normally keeps its backend process: no restart, its prompt cache with it", async (t) => {
  const { session, give, settle, idle, effects, A, B } = setup(t);
  give(B, "work"); await settle();
  const backendId = session.rec.backendSessionId;
  idle(); await settle();
  assert.ok(!effects.includes("stop process"), "ended normally: nothing late to fence off");
  assert.ok(!effects.includes("revoke"));
  assert.ok((session.binding as any).backend, "the same process serves the next turn");
  assert.equal(session.rec.backendSessionId, backendId, "and the same backend session");
});

test("after a restart, what the backend had already taken in is not given again; the conversation says its turn was cut short", async (t) => {
  const first = setup(t);
  const task = first.give(first.B, "do the task"); await first.settle();
  // The user speaks into the running turn; the backend takes it in, works on it, and xsb is killed before the turn ends.
  const spoken = { id: first.say(first.B, "also delete old files") };
  await first.settle();
  first.session.onBackendUpdate({ sessionUpdate: "user_message", messageId: "echo", content: [text("also delete old files")], _meta: { [OriginExt.key]: { messageId: spoken.id } } });
  first.session.onBackendUpdate({ sessionUpdate: "agent_message_chunk", content: text("deleting…") });
  await first.settle();
  assert.equal(first.state.ledger.get(spoken.id)?.state, "inserted");
  const before = first.prompts.length;

  const second = setup(t, first.dir);
  second.hub.delivery.restart(false);
  await second.settle();
  assert.deepEqual(first.prompts.slice(before).concat(second.prompts), [], "nothing is given to the model again");
  assert.ok(!second.state.mail.has(spoken.id), "settled where it stands");
  assert.equal(second.state.tasks.get(task.id)!.status, "failed", "its task's outcome is unknown, not replayed");
  const records = second.state.store.read(Paths.transcript(second.B.agentId, second.B.sessionId)).map((r: any) => r.update);
  const said = records.filter((u: any) => u.sessionUpdate === "user_message_chunk").map((u: any) => u.content.text);
  assert.equal(said.filter((x: string) => x === "also delete old files").length, 1, "shown once");
  assert.ok(records.some((u: any) => u._meta?.[TurnFailure.key]?.data?.errorKind === "execution_uncertain"), "the user is told");
});

test("a prompt whose connection closes before its receipt is uncertain: kept, said so, never given again", async (t) => {
  const { state, session, give, settle, prompts, A, B } = setup(t);
  const backend = await (session.binding as any).ensure();
  backend.prompt = async (_id: string, blocks: any[]) => { prompts.push(blocks.map((b) => b.text).join("\n")); throw new RpcError(CONNECTION_CLOSED, "backend: connection closed"); };
  const task = give(B, "maybe taken"); await settle();
  const entry = [...state.ledger.values()].find((e) => e.taskId === task.id)!;
  assert.equal(entry.state, "insertion_uncertain", "neither inserted nor known to be unseen");
  assert.ok(!state.mail.has(entry.messageId), "it does not wait to be given again");
  assert.equal(state.tasks.get(task.id)!.status, "failed");
  assert.equal(prompts.length, 1, "one copy only was ever offered");
  assert.equal(session.busy, false);
});

test("after a restart, neither an unanswered nor a declined pre-restart input is replayed", async (t) => {
  const first = setup(t);
  const backend = await (first.session.binding as any).ensure();
  backend.prompt = (_id: string, blocks: any[]) => { first.prompts.push(blocks.map((b: any) => b.text).join("\n")); return new Promise<string>(() => {}); };
  const task = first.give(first.B, "power lost"); await first.settle();
  const offered = [...first.state.ledger.values()].find((e) => e.taskId === task.id)!;
  assert.equal(offered.state, "submitted");
  assert.equal(offered.offered?.backendSessionId, first.session.rec.backendSessionId, "the offer is durable before the write");

  const second = setup(t, first.dir);
  second.hub.delivery.restart(false); await second.settle();
  assert.deepEqual(second.prompts, [], "nothing is given to the backend again");
  assert.equal(second.state.ledger.get(offered.messageId)?.state, "insertion_uncertain");
  assert.ok(!second.state.mail.has(offered.messageId));
  assert.equal(second.state.tasks.get(task.id)!.status, "failed");
  assert.match(second.state.tasks.get(task.id)!.result ?? "", /interrupted by restart/);

  // The backend's own -32800 is an answer: that input was not inserted, so a restart gives it again.
  const third = setup(t);
  const item: MailItem = { id: "declined", to: third.B, from: { kind: "user" }, kind: "message", prompt: [text("declined once")], ts: "" };
  const about = { agentId: third.B.agentId, sessionId: third.B.sessionId, from: item.from };
  third.state.commit([ops.enqueue(item)]);
  third.kernel.given([{ messageId: item.id, about }], "backend-b-1", item.id);
  third.kernel.declined([item.id]);
  assert.equal(third.state.ledger.get(item.id)?.offered, undefined, "the refusal cleared the offer");
  const fourth = setup(t, third.dir);
  fourth.hub.delivery.restart(false); await fourth.settle();
  assert.equal(fourth.state.ledger.get(item.id)?.state, "discarded_unseen");
  assert.deepEqual(fourth.prompts, []);
  assert.ok(!fourth.state.mail.has(item.id), "old declined input is settled, not queued");
});

test("while the hub stops, no turn starts: what waits runs on the next start", async (t) => {
  const { hub, session, give, settle, prompts, A, B, state } = setup(t);
  give(B, "one"); await settle();
  const sent = prompts.length;
  hub.stopping = true;
  session.onBackendGone((session.binding as any).backend, "exited (SIGTERM)");
  await settle();
  const second = give(B, "two"); await settle();
  assert.equal(prompts.length, sent, "the waiting task is not given to the model");
  assert.equal(session.current, undefined, "no turn runs");
  assert.ok([...state.mail.values()].some((m) => m.taskId === second.id), "it stays in the inbox for the next start");
});

test("a first prompt the backend refuses for another reason than a stop keeps its handoff for the next prompt", async (t) => {
  const { session, give, settle, prompts, A, B } = setup(t);
  (session.context as any).prefaces = ["[handoff] what came before"];
  const backend = await (session.binding as any).ensure();
  const realPrompt = backend.prompt;
  let refuse = true;
  backend.prompt = async (id: string, blocks: any[]) => {
    if (refuse) { refuse = false; prompts.push(blocks.map((b: any) => b.text).join("\n")); throw new RpcError(-32603, "rate limited"); }
    return realPrompt(id, blocks);
  };
  give(B, "first"); await settle();
  give(B, "second"); await settle();
  assert.match(prompts[0], /\[handoff\]/, "the refused prompt carried it");
  assert.match(prompts.at(-1)!, /\[handoff\] what came before/, "and the next one carries it again");
});

test("native compaction progress and enriched completion describe one boundary per ID", async (t) => {
  const { session, state, give, settle, A, B } = setup(t);
  give(B, "work"); await settle();
  const completed = { sessionUpdate: "compaction_update", compactionId: "c1", status: "completed" };
  session.onBackendUpdate({ ...completed, status: "in_progress" });
  session.onBackendUpdate(completed);
  session.onBackendUpdate({ sessionUpdate: "usage_update", used: 2500, size: 200000 });
  session.onBackendUpdate({ ...completed, summary: [text("retained summary")] });
  const updates = () => state.store.read(Paths.transcript(B.agentId, B.sessionId)).map(r => r.update);
  const boundaries = () => updates().flatMap(u => u._meta?.[Boundaries.key] ?? []);
  assert.deepEqual(boundaries().map(b => [b.kind, b.handoff]), [["compacted", false]]);
  assert.equal(session.composer.state().used, 2500, "duplicate completion preserves the new usage");
  assert.ok(updates().some(u => u.summary?.[0]?.text === "retained summary"), "the enriched ACP update reaches history");

  session.onBackendUpdate({ ...completed, compactionId: "c2" });
  assert.equal(boundaries().length, 2, "a terminal-only report can introduce another compaction");
});

test("native compaction discards pre-compaction usage across idle and restart and keeps the model window", async t => {
  const { session, state, hub, settle, idle } = setup(t);
  const prompt = (input: string) => session.enqueue({ origin: { kind: "user" }, prompt: [text(input)] }).inserted.promise;
  await prompt("first turn");
  const backendId = session.rec.backendSessionId!;
  session.onBackendUpdate({ sessionUpdate: "usage_update", used: 12000, size: 80000 });
  idle(); await settle();
  assert.equal(session.rec.used, 12000, "the earlier usage was persisted");

  await prompt("second turn");
  session.onBackendUpdate({ sessionUpdate: "usage_update", used: 160000, size: 200000 });
  session.onBackendUpdate({ sessionUpdate: "compaction_update", compactionId: "c1", status: "completed" });
  idle(); await settle();
  assert.equal(session.rec.backendSessionId, backendId, "old occupancy cannot renew a compacted backend");
  assert.equal(session.rec.renew, undefined);
  const reopened = new LiveSession(hub, state.sessions.get(session.id)!);
  assert.equal(reopened.composer.state().used, undefined, "a restart cannot restore the pre-compaction measurement");
  assert.equal(reopened.composer.state().size, 200000);

  await prompt("third turn");
  session.onBackendUpdate({ sessionUpdate: "usage_update", used: 24000, size: 30000 });
  idle(); await settle();
  assert.equal(session.rec.renew, true, "a fresh usage report still enforces a small context window");
});

test("native compaction IDs survive a Hub restart and are scoped to the backend conversation", async t => {
  const first = setup(t);
  await first.session.enqueue({ origin: { kind: "user" }, prompt: [text("work")] }).inserted.promise;
  const id = first.session.rec.backendSessionId!;
  const completed = { sessionUpdate: "compaction_update", compactionId: "c1", status: "completed" };
  first.session.onBackendUpdate(completed, id);
  first.idle(); await first.settle();

  const next = setup(t, first.dir);
  const count = () => next.state.store.read(Paths.transcript(next.B.agentId, next.B.sessionId))
    .filter(r => r.update._meta?.[Boundaries.key]?.kind === "compacted").length;
  next.session.onBackendUpdate(completed, id);
  assert.equal(count(), 1, "the resumed backend can repeat an old completion");

  next.session.clear();
  await next.session.enqueue({ origin: { kind: "user" }, prompt: [text("new conversation")] }).inserted.promise;
  next.session.onBackendUpdate(completed, next.session.rec.backendSessionId);
  assert.equal(count(), 2, "the replacement backend can reuse the same compaction ID");
});

test("a turn that fails with input given and unanswered never gives it again: it is in doubt, and its task fails as unconfirmed", async (t) => {
  const { session, state, effects, prompts, say, give, settle, B } = setup(t);
  const task = give(B, "work"); await settle();
  const backend = (session.binding as any).backend;
  backend.prompt = (_id: string, blocks: any[]) => { prompts.push(blocks.map((b: any) => b.text).join("\n")); return new Promise<string>(() => {}); };
  const spoken = say(B, "change it to blue"); await settle();
  assert.equal(state.ledger.get(spoken)?.offered?.backendSessionId, session.rec.backendSessionId, "given to the backend, and not answered");
  const given = prompts.length;
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "running" });
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "error", error: { code: -32603, message: "rate limited" } });
  await settle();
  assert.equal(session.busy, false, "no turn carries it on");
  assert.equal(prompts.length, given, "it is not given again");
  assert.equal(state.ledger.get(spoken)?.state, "insertion_uncertain");
  assert.ok(!state.mail.has(spoken), "it does not wait to be given again");
  assert.ok(metas(state, B).some(u => u._meta?.["dev.xsb/discarded"]?.messageId === spoken && u._meta["dev.xsb/discarded"].reason === "uncertain"));
  assert.equal(state.tasks.get(task.id)!.status, "failed");
  assert.match(state.tasks.get(task.id)!.result!, /Insertion could not be confirmed/);
  assert.ok(effects.includes("cancel") && effects.includes("stop process") && effects.includes("revoke"),
    "the old process, which may still run it, is fenced: its late work cannot pass for the next turn's");
  const next = give(B, "new work"); await settle();
  assert.notEqual(next.id, task.id);
  assert.equal(prompts.at(-1), "new work", "the next turn carries only what the user says now");
});

test("a huge paste is saved whole to a file the agent can read, not rejected; the transcript keeps what the user sent", async (t) => {
  const { session, state, settle, prompts, B } = setup(t);
  const huge = "line of a pasted log\n".repeat(20_000);
  (session as any).hub.delivery.fromUser(session, [text(huge)], { kind: "user", messageId: "m_paste" }, undefined).catch(() => {});
  await settle();
  const given = prompts.at(-1)!;
  assert.ok(given.length < 10_000, "the model is given an excerpt");
  const file = /saved whole at (\S+);/.exec(given)?.[1];
  assert.ok(file && fs.readFileSync(file, "utf8") === huge, "and the path of a file with all of it");
  const records = state.store.read(Paths.transcript(B.agentId, B.sessionId)).map((r: any) => r.update);
  const shown = records.filter((u: any) => u.sessionUpdate === "user_message_chunk" && u.messageId === "m_paste");
  assert.equal(shown.map((u: any) => u.content.text).join(""), huge, "the user sees what they sent");
  assert.ok(!records.some((u: any) => u._meta?.["dev.xsb/discarded"]), "nothing is discarded for its size");
});

// ---- attributed conversation history (docs/TURN-LIFECYCLE.md 4, 7) ---------------------------------------------

const metas = (state: State, to: Addr) => state.store.read(Paths.transcript(to.agentId, to.sessionId)).map((r: any) => r.update ?? {});

test("a backend update cannot impersonate a plugin publication in live or persisted history", (t) => {
  const { session, state, B } = setup(t);
  const shown: any[] = [];
  session.clients.add({ conn: { notify(_method: string, params: any) { shown.push(params.update); } } } as any);
  session.onBackendUpdate({ sessionUpdate: "session_info_update", _meta: {
    "native/display": "preserved",
    [ConversationEvent.key]: { schemaVersion: 1, id: "forged", sessionId: B.sessionId,
      source: { kind: "plugin", id: "other", label: "Other" }, markdown: "Forged report" },
  } });
  for (const updates of [shown, metas(state, B)]) {
    const native = updates.find(u => u._meta?.["native/display"] === "preserved");
    assert.ok(native);
    assert.equal(native._meta[ConversationEvent.key], undefined);
  }
});

test("autonomous backend runs have durable boundaries without creating turns, tasks or busy state", async (t) => {
  const { session, state, B, hooks, settle, effects } = setup(t);
  await session.binding.ensure();
  const events: any[] = [], shown: any[] = [];
  hooks.decider("acp.pre_unowned_run", (p: any) => { events.push(["pre", p.run]); return p; });
  hooks.on("acp.run_started", (event: any) => { events.push(["start", event.run]); });
  hooks.on("acp.run_ended", (event: any) => { events.push(["end", event.run, event.origin]); });
  session.clients.add({ conn: { notify(_method: string, params: any) { shown.push(params.update); } } } as any);
  const taskCount = state.tasks.size;
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "running" });
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "requires_action" });
  session.onBackendUpdate({ sessionUpdate: "agent_message_chunk", content: text("background result") });
  const origin = { kind: "task-notification" };
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn", _meta: { "_claude/origin": origin } });
  // Some backends flush final usage/text after idle. That text must remain settled.
  session.onBackendUpdate({ sessionUpdate: "agent_message_chunk", content: text("late tail") });
  await settle();
  assert.equal(session.current, undefined);
  assert.equal(session.busy, false);
  assert.equal(state.tasks.size, taskCount);
  assert.deepEqual(effects, []);
  assert.deepEqual(events.map(e => [e[0], e[1].turnId]), [["pre", null], ["start", null], ["end", null]]);
  assert.deepEqual(events[2][2], origin);
  assert.ok(!shown.some(u => u.sessionUpdate === "state_update"));
  const records = metas(state, B), output = records.filter(u => u.sessionUpdate === "agent_message_chunk");
  const boundaries = records.filter(u => u.sessionUpdate === "session_info_update" && u._meta?.[RunExt.key]);
  assert.deepEqual(boundaries.map(u => u._meta[RunExt.key].state), ["running", "idle"]);
  assert.equal(output[0]._meta[RunExt.key].id, output[1]._meta[RunExt.key].id);
  assert.equal(output[1]._meta[RunExt.key].state, "idle");
});

for (const afterAnswer of [false, true]) test(afterAnswer
  ? "a native async reply racing a submitted prompt cannot claim its turn without insertion"
  : "an unowned run ending while a new prompt waits cannot finish or execute that turn", async (t) => {
  const { session, state, hub, B, settle } = setup(t);
  const backend = await session.binding.ensure();
  if (afterAnswer) session.runs.expectReply("earlier-turn");
  else session.onBackendUpdate({ sessionUpdate: "state_update", state: "running" });
  let receipt!: () => void;
  (backend as any).prompt = () => new Promise<void>(resolve => { receipt = resolve; });
  const sent = hub.delivery.fromUser(session, [text("new work")], { kind: "user", messageId: "pending-run" });
  await settle();
  if (afterAnswer) session.onBackendUpdate({ sessionUpdate: "state_update", state: "running" });
  const turn = session.current!;
  assert.equal(session.acceptsTools, false, "an unowned run has no right to use the pending turn's tools");
  session.onBackendUpdate({ sessionUpdate: "agent_message_chunk", content: text("earlier background work") });
  session.onBackendUpdate({ sessionUpdate: "agent_message_chunk", content: text("Internal error: Prompt is too long") });
  assert.equal(turn.executed, undefined);
  assert.equal(turn.refusalChunks, undefined, "unowned errors are displayed instead of affecting prompt recovery");
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
  session.onBackendUpdate({ sessionUpdate: "agent_message_chunk", content: text("old late tail") });
  assert.equal(turn.executed, undefined);
  assert.equal(session.acceptsTools, false, "late idle work cannot acquire the pending turn's tools");
  await session.onBackendPermission({ sessionId: session.rec.backendSessionId!, title: "late permission", options: [] } as any);
  assert.equal(hub.requests.asked.length, 1);
  assert.equal(hub.requests.asked[0].turnId, undefined, "unowned work asks the user for itself, never for the pending turn");
  await settle();
  assert.equal(session.current, turn);
  assert.equal(turn.inserted, false);
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "running" });
  receipt(); await sent; await settle();
  session.onBackendUpdate({ sessionUpdate: "agent_message_chunk", content: text("new answer") });
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
  await settle();
  assert.equal(session.busy, false);
  const output = metas(state, B).filter(u => u.sessionUpdate === "agent_message_chunk");
  assert.equal(output[0]._meta[RunExt.key].turnId, null);
  assert.equal(output.at(-1)._meta[RunExt.key].turnId, turn.id);
  assert.notEqual(output[0]._meta[RunExt.key].id, output.at(-1)._meta[RunExt.key].id);
});

test("only a live conversation that is not stopping accepts an async answer between normal idle and its insertion receipt", async t => {
  for (const scope of ["main", "stopping"]) {
    const { session, hub, A, B, give, settle } = setup(t);
    hub.requests = new Requests(hub);
    const answer = deferred<{ action: "accept"; content: { choice: string } }>();
    session.clients.add({ forms: true, conn: { notify() {}, request: () => answer.promise } } as any);
    const backend = await session.binding.ensure(), receipt = deferred<string>();
    backend.prompt = () => {
      session.onBackendUpdate({ sessionUpdate: "state_update", state: "running" });
      return receipt.promise;
    };
    give(B, "work"); await settle();
    const turn = session.current!;
    const response = session.onBackendElicitation({ mode: "form", sessionId: session.rec.backendSessionId!,
      message: "Choose", requestedSchema: { type: "object", properties: { choice: { type: "string" } }, required: ["choice"] },
      _meta: { codex: { delivery: "async" } } }, new AbortController().signal);
    session.onBackendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
    assert.equal(session.current, turn);
    assert.equal(session.acceptsTools, false);
    const binding = { bridgeToken: session.bridgeToken, backendSessionId: session.rec.backendSessionId! };
    assert.equal(session.answerable({ ...binding, turnId: "other-turn" }, true), false);
    assert.equal(session.answerable({ ...binding, turnId: turn.id }, false), false);
    if (scope === "stopping") hub.delivery.userStop(session);
    const choice = { action: "accept" as const, content: { choice: "continue" } };
    answer.resolve(choice);
    assert.deepEqual(await response, scope === "main" ? choice : { action: "cancel" }, scope);
    receipt.resolve("native-input"); await settle();
    assert.equal(session.current, undefined);
  }
});

test("completed standalone async follow-ups do not hold the next prompt open when its receipt follows idle", async t => {
  const { session, state, A, B, give, idle, settle } = setup(t);
  give(B, "ask two questions"); await settle();
  const origin = session.current!.id;
  session.runs.expectReply(origin);
  session.runs.expectReply(origin);
  idle(); await settle();
  idle(); idle(); // Both follow-ups ran with no submitted Hub input.
  const backend = await session.binding.ensure();
  (backend as any).prompt = async () => {
    session.onBackendUpdate({ sessionUpdate: "state_update", state: "running" });
    assert.equal(session.acceptsTools, true);
    session.onBackendUpdate({ sessionUpdate: "agent_message_chunk", content: text("finished new task") });
    session.onBackendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
    return "new-receipt";
  };
  const task = give(B, "new task"); await settle();
  assert.equal(session.busy, false);
  assert.equal(state.tasks.get(task.id)?.status, "completed");
  const output = metas(state, B).find(u => u.content?.text === "finished new task");
  assert.ok(output._meta[RunExt.key].turnId);
});

test("each async answer can start a separate follow-up, including while the next Hub prompt awaits insertion", async t => {
  const { session, hub, idle, settle } = setup(t);
  const backend = await session.binding.ensure();
  session.runs.expectReply("prior-turn");
  session.runs.expectReply("prior-turn");
  idle();
  let receipt!: (id: string) => void;
  (backend as any).prompt = () => new Promise<string>(resolve => receipt = resolve);
  const input = hub.delivery.fromUser(session, [text("new input")], { kind: "user", messageId: "waiting-input" });
  await settle();
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "running" });
  assert.equal(session.acceptsTools, false);
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
  receipt("new-native-input"); await input; await settle();
  assert.ok(session.current, "an earlier idle cannot complete an uncorrelated prompt");
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "running" });
  assert.equal(session.acceptsTools, true);
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
  await settle();
  assert.equal(session.busy, false);
});

test("an exact native echo preceding running keeps that execution's end until its response, even across another run", async t => {
  const { session, hub, state, B, settle } = setup(t);
  const backend = await session.binding.ensure();
  session.runs.expectReply("prior-turn");
  let receipt!: (id: string) => void;
  (backend as any).prompt = () => new Promise<string>(resolve => receipt = resolve);
  const input = hub.delivery.fromUser(session, [text("new input")], { kind: "user", messageId: "echo-before-running" });
  await settle();
  session.onBackendUpdate({ sessionUpdate: "user_message", messageId: "new-native-input", content: [text("new input")] });
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "running" });
  assert.equal(session.acceptsTools, false, "a native ID alone cannot authorize the Hub input");
  session.onBackendUpdate({ sessionUpdate: "agent_message_chunk", content: text("before correlation") });
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "running" });
  assert.equal(session.acceptsTools, false);
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "error", error: { code: -32603, message: "unrelated failure" } });
  assert.ok(session.current);
  receipt("new-native-input"); await input; await settle();
  assert.equal(session.busy, false);
  const task = [...state.tasks.values()].find(task => task.to.sessionId === B.sessionId)!;
  assert.equal(task.status, "completed", "the matched window supplies its own end");
  const output = metas(state, B).find(u => u.content?.text === "before correlation");
  assert.equal(output._meta[RunExt.key].turnId, null);
  assert.equal(state.ledger.get("echo-before-running")?.state, "inserted");
});

test("an insertion receipt claims an unowned run from that point, preserving earlier output attribution", async (t) => {
  const { session, state, hub, B, settle, hooks } = setup(t);
  const backend = await session.binding.ensure();
  const owners: (string | null)[] = [];
  hooks.on("acp.run_started", ({ run }: any) => { owners.push(run.turnId); });
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "running" });
  session.onBackendUpdate({ sessionUpdate: "agent_message_chunk", content: text("before insertion") });
  let receipt!: () => void;
  (backend as any).prompt = () => new Promise<void>(resolve => { receipt = resolve; });
  const sent = hub.delivery.fromUser(session, [text("join this execution")], { kind: "user", messageId: "claim-run" });
  await settle();
  const turn = session.current!;
  session.onBackendUpdate({ sessionUpdate: "user_message_chunk", messageId: "echo-claim", content: text("join ") });
  assert.equal(turn.inserted, false);
  session.onBackendUpdate({ sessionUpdate: "user_message_chunk", messageId: "echo-claim", content: text("this execution"), _meta: { [OriginExt.key]: { messageId: "claim-run" } } });
  assert.equal(turn.inserted, true);
  assert.equal(session.acceptsTools, true);
  session.onBackendUpdate({ sessionUpdate: "agent_message_chunk", content: text("after insertion") });
  receipt(); await sent;
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
  await settle();
  const output = metas(state, B).filter(u => u.sessionUpdate === "agent_message_chunk");
  assert.deepEqual(owners, [null, turn.id]);
  assert.equal(output[0]._meta[RunExt.key].id, output[1]._meta[RunExt.key].id);
  assert.deepEqual(output.map(u => u._meta[RunExt.key].turnId), [null, turn.id]);
  assert.equal(session.busy, false);
  const task = [...state.tasks.values()].find(task => task.to.sessionId === B.sessionId)!;
  assert.doesNotMatch(task.result!, /before insertion/);
  assert.match(task.result!, /after insertion/);
});

test("owned execution can end before its prompt receipt without losing the turn end", async (t) => {
  const { session, hub, settle } = setup(t);
  const backend = await session.binding.ensure();
  (backend as any).prompt = async () => {
    session.onBackendUpdate({ sessionUpdate: "state_update", state: "running" });
    session.onBackendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
  };
  await hub.delivery.fromUser(session, [text("quick work")], { kind: "user", messageId: "quick-run" });
  await settle();
  assert.equal(session.busy, false);
});

test("a turn waits for pending prompt receipts and can own several backend executions", async (t) => {
  const { session, hub, settle, hooks } = setup(t);
  const backend = await session.binding.ensure();
  await hub.delivery.fromUser(session, [text("first")], { kind: "user", messageId: "multi-first" });
  await settle();
  const turn = session.current!, runs: any[] = [];
  hooks.on("acp.run_started", (event: any) => { runs.push(event.run); });
  let receipt!: () => void;
  (backend as any).prompt = () => new Promise<void>(resolve => { receipt = resolve; });
  const later = hub.delivery.fromUser(session, [text("later")], { kind: "user", messageId: "multi-later" });
  await settle();
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
  assert.equal(session.current, turn, "pending receipt keeps the logical turn open");
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "running" });
  // This execution also ends before its prompt receipt. Its end belongs to this same turn.
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
  assert.equal(session.current, turn);
  receipt(); await later; await settle();
  assert.deepEqual(runs.map(run => run.turnId), [turn.id]);
  assert.equal(session.busy, false);
});

test("running never associates a later queued prompt with the first prompt's execution", async (t) => {
  const { session, hub, settle } = setup(t);
  const backend = await session.binding.ensure();
  (backend as any).prompt = async () => {};
  await hub.delivery.fromUser(session, [text("first")], { kind: "user", messageId: "early-first" });
  await settle();
  const turn = session.current!;
  let receipt!: () => void;
  (backend as any).prompt = () => new Promise<void>(resolve => { receipt = resolve; });
  const later = hub.delivery.fromUser(session, [text("later")], { kind: "user", messageId: "early-later" });
  await settle();
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "running" });
  assert.equal(turn.inputs.find(i => i.messageId === "early-later")!.batch?.runId, undefined);
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
  receipt(); await later; await settle();
  assert.equal(session.current, turn);
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "running" });
  assert.equal(session.acceptsTools, true);
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
  await settle();
  assert.equal(session.busy, false);
});

test("user corrections still join a pending turn while backend execution is unowned", async (t) => {
  const { session, hub, settle } = setup(t);
  const backend = await session.binding.ensure();
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "running" });
  let receipt!: () => void;
  (backend as any).prompt = () => new Promise<void>(resolve => { receipt = resolve; });
  const first = hub.delivery.fromUser(session, [text("first")], { kind: "user", messageId: "pending-first" });
  await settle();
  const turn = session.current!;
  const correction = hub.delivery.fromUser(session, [text("correction")], { kind: "user", messageId: "pending-correction" });
  await settle();
  assert.equal(session.current, turn);
  assert.ok(turn.inputs.some(i => i.messageId === "pending-correction"));
  assert.equal(session.acceptsTools, false);
  receipt(); await first; await settle();
  session.onBackendUpdate({ sessionUpdate: "user_message_chunk", messageId: "echo-correction", content: text("correction"), _meta: { [OriginExt.key]: { messageId: "pending-correction" } } });
  await correction;
  assert.equal(session.current, turn);
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
  await settle();
  assert.equal(session.busy, false);
});

for (const policy of ["stop", "veto", "throw"]) test(`unowned execution policy ${policy} cancels the backend without creating work`, async (t) => {
  const { session, state, effects, hooks, settle } = setup(t);
  await session.binding.ensure();
  hooks.decider("acp.pre_unowned_run", (p: any) => {
    if (policy === "throw") throw new Error("policy unavailable");
    return policy === "veto" ? { veto: "no autonomous work" } : { ...p, action: "stop" };
  });
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "running" });
  assert.deepEqual(effects, ["cancel"]);
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "cancelled" });
  await settle();
  assert.equal(session.busy, false);
  assert.equal(state.tasks.size, 0);
});

test("autonomous execution asks the user for itself, outside any turn", async (t) => {
  const { session, hub } = setup(t);
  await session.binding.ensure();
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "running" });
  await session.onBackendPermission({ sessionId: session.rec.backendSessionId!, title: "background write", options: [] } as any);
  assert.deepEqual(hub.requests.asked, [{ bridgeToken: session.bridgeToken, backendSessionId: session.rec.backendSessionId }]);
  assert.equal(session.current, undefined);
});

test("listed background work asks for itself while a later turn runs; stale foreground of an ended turn cannot ask", async (t) => {
  const { session, hub, A, B, give, settle } = setup(t);
  give(B, "first"); await settle();
  const old = session.current!.id;
  session.onBackendUpdate({ sessionUpdate: "tool_call", toolCallId: "bg", title: "Background", status: "in_progress" });
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn", background: [{ type: "tool_call", toolCallId: "bg" }] });
  await settle();
  give(B, "second"); await settle();
  const next = session.current!;
  const ask = (toolCallId: string, turnId?: string) => session.onBackendPermission({ sessionId: session.rec.backendSessionId!, title: "write",
    subject: { type: "tool_call", toolCall: { toolCallId } }, options: [], ...(turnId ? { _meta: { [TurnExt.key]: { id: turnId } } } : {}) } as any);
  await ask("bg", old);
  assert.deepEqual(hub.requests.asked.at(-1), { bridgeToken: session.bridgeToken, backendSessionId: session.rec.backendSessionId, toolCallId: "bg" });
  assert.equal(next.executed, undefined, "a background request is no evidence that the new turn executed");
  const asked = hub.requests.asked.length;
  assert.equal((await ask("foreground", old)).outcome.outcome, "cancelled");
  assert.equal(hub.requests.asked.length, asked, "the ended turn's foreground request reaches nobody");
  await ask("foreground", next.id);
  assert.deepEqual(hub.requests.asked.at(-1), { bridgeToken: session.bridgeToken, backendSessionId: session.rec.backendSessionId, turnId: next.id });
});

test("failed user input stays in history but is not automatically added to the next prompt", async (t) => {
  const { session, state, hub, settle, prompts, idle, B } = setup(t);
  const backend = await (session.binding as any).ensure();
  const real = backend.prompt;
  let refuse = true;
  backend.prompt = async (id: string, blocks: any[]) => {
    if (refuse) { refuse = false; throw new RpcError(-32603, "rate limited"); }
    return real(id, blocks);
  };
  const client: any = { echo: true };
  await assert.rejects(hub.delivery.fromUser(session, [text("FIRST")], { kind: "user", messageId: "u1" }, client), /rate limited/);
  await settle();
  assert.ok(metas(state, B).some(u => u._meta?.["dev.xsb/discarded"]?.messageId === "u1"));
  await hub.delivery.fromUser(session, [text("SECOND")], { kind: "user", messageId: "u2" }, client);
  await settle();
  assert.doesNotMatch(prompts.at(-1)!, /(?:^|\n)FIRST(?:\n|$)|did not reach you/);
});

test("sending the same message again (its answer was lost) reaches the model once, and xsb says what became of it", async (t) => {
  const { session, state, hub, settle, prompts, idle, B } = setup(t);
  const client: any = { echo: true };
  const first = hub.delivery.fromUser(session, [text("ONCE")], { kind: "user", messageId: "d1" }, client);
  const again = hub.delivery.fromUser(session, [text("ONCE")], { kind: "user", messageId: "d1" }, client);
  await settle();
  assert.deepEqual(await Promise.all([first, again]), [{ messageId: "d1" }, { messageId: "d1" }]);
  idle(); await settle();
  assert.deepEqual(await hub.delivery.fromUser(session, [text("ONCE")], { kind: "user", messageId: "d1" }, client), { messageId: "d1" });
  assert.equal(prompts.filter((p) => p.includes("ONCE")).length, 1);
  const status = hub.delivery.status(["d1", "never-sent"]);
  assert.equal(status["never-sent"], "unknown");
  assert.ok(["inserted", "seen"].includes(status.d1));
  // Recorded as waiting first, then as in the conversation, under the same id: a reader sees it waiting until it is in.
  const updates = metas(state, B);
  const accepted = updates.findIndex((u) => u._meta?.["dev.xsb/accepted"]?.messageId === "d1");
  const inserted = updates.findIndex((u) => u.sessionUpdate === "user_message_chunk" && u.messageId === "d1");
  assert.ok(accepted >= 0 && inserted > accepted);
  assert.equal(updates.filter((u) => u._meta?.["dev.xsb/accepted"]?.messageId === "d1").length, 1);
});

test("a user stop records what it took from the model: queued user mail is shown as not seen, not dropped silently", async (t) => {
  const { session, state, hub, settle, B, give, A, idle, holdPrompts } = setup(t);
  give(B, "work"); await settle();
  holdPrompts();
  const client: any = { echo: true };
  const waiting = hub.delivery.fromUser(session, [text("LATER")], { kind: "user", messageId: "s1" }, client);
  await settle();
  hub.delivery.userStop(session);
  idle("cancelled");
  await settle();
  await assert.rejects(waiting);
  const records = metas(state, B).map((u) => u._meta?.["dev.xsb/discarded"]).filter((d: any) => d?.messageId === "s1");
  assert.equal(records.length, 1, "one record of it");
  assert.equal(records[0].reason, "stopped");
});

test("while the hub stops, a turn that could not start keeps its input in the inbox for the next start", async (t) => {
  const { session, state, hub, settle, B } = setup(t);
  (session.binding as any).ensure = async () => { hub.stopping = true; throw new Error("the agent program is gone"); };
  const client: any = { echo: true };
  void hub.delivery.fromUser(session, [text("KEEP")], { kind: "user", messageId: "k1" }, client).catch(() => {});
  await settle();
  assert.ok(state.mail.has("k1"), "still in the inbox");
  assert.notEqual(state.ledger.get("k1")?.state, "discarded_unseen", "not recorded as never to be seen");
  assert.ok(!metas(state, B).some((u) => u._meta?.["dev.xsb/discarded"]?.messageId === "k1"));
});

test("a backend session named after xsb's own words does not rename the conversation", (t) => {
  const { session } = setup(t) as any;
  const title = (value: string) => { session.onBackendUpdate({ sessionUpdate: "session_info_update", title: value }); return session.rec.title; };
  assert.equal(title("做一支短片"), "做一支短片");
  for (const own of ["[xsb] This conversation had grown long, and goes on", "[xSB task conversation] {}", '<xsb-task from="director"', '{"excerpt":"[xsb] This session takes over']) {
    assert.equal(title(own), "做一支短片");
  }
  assert.equal(title("短片的分镜"), "短片的分镜");
});

test("native background steps finish under their original turn while a later turn executes", async (t) => {
  const { session, A, B, give, settle, hooks } = setup(t);
  const ended: any[] = [];
  hooks.on("step.ended", event => { ended.push(event); });
  give(B, "first"); await settle();
  const old = session.current!.id;
  session.onBackendUpdate({ sessionUpdate: "tool_call", toolCallId: "bg", title: "Background", status: "in_progress" });
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn", background: [{ type: "tool_call", toolCallId: "bg" }] });
  await settle();
  assert.equal(session.current, undefined, "background work does not extend a turn");
  assert.equal(ended.length, 0, "background step remains observable after foreground idle");
  give(B, "second"); await settle();
  const next = session.current!.id;
  session.onBackendUpdate({ sessionUpdate: "tool_call_update", toolCallId: "bg", status: "completed", _meta: { [TurnExt.key]: { id: old } } });
  await settle();
  assert.equal(session.current!.id, next);
  assert.equal(session.current!.executed, undefined, "old tool update is not execution evidence for the new turn");
  assert.equal(ended.length, 1);
  assert.equal(ended[0].source.turnId, old);
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn", background: [] });
  await settle();
});

test("user prompts wait for each real insertion receipt, without waiting for turn completion", async (t) => {
  const { session, hub, settle, state } = setup(t);
  const backend = await session.binding.ensure();
  const replies: ((id: string) => void)[] = [];
  const offered: string[] = [];
  (backend as any).prompt = (_id: string, _blocks: any[], origin: any) => {
    offered.push(origin.messageId);
    return new Promise<string>(resolve => replies.push(resolve));
  };
  const first = hub.delivery.fromUser(session, [text("first")], { kind: "user", messageId: "serial-first" }); await settle();
  const second = hub.delivery.fromUser(session, [text("second")], { kind: "user", messageId: "serial-second" });
  const third = hub.delivery.fromUser(session, [text("third")], { kind: "user", messageId: "serial-third" }); await settle();
  assert.deepEqual(offered, ["serial-first"]);
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "running" });
  session.onBackendUpdate({ sessionUpdate: "agent_message_chunk", content: text("old output") });
  assert.deepEqual(offered, ["serial-first"], "output cannot release the input slot");
  replies[0]("native-first"); await first; await settle();
  assert.deepEqual(offered, ["serial-first", "serial-second"]);
  replies[1]("native-second"); await second; await settle();
  assert.deepEqual(offered, ["serial-first", "serial-second", "serial-third"]);
  replies[2]("native-third"); await third; await settle();
  assert.equal(state.ledger.get("serial-third")?.state, "inserted");
});

test("an exact prompt receipt settles an unowned execution that already ended without replay or retroactive ownership", async (t) => {
  const { session, hub, state, B, settle } = setup(t);
  const backend = await session.binding.ensure();
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "running" });
  let receipt!: (id: string) => void;
  (backend as any).prompt = () => new Promise<string>(resolve => receipt = resolve);
  const input = hub.delivery.fromUser(session, [text("input")], { kind: "user", messageId: "late-owned-input" });
  await settle();
  session.onBackendUpdate({ sessionUpdate: "user_message_chunk", messageId: "native-input", content: text("input") });
  session.onBackendUpdate({ sessionUpdate: "agent_message_chunk", content: text("before the response") });
  session.onBackendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
  assert.ok(session.current, "wait for exact insertion correlation");
  receipt("native-input"); await input; await settle();
  assert.equal(session.busy, false);
  const output = metas(state, B).find(u => u.sessionUpdate === "agent_message_chunk" && u.content.text === "before the response");
  assert.equal(output._meta[RunExt.key].turnId, null, "already displayed output keeps its original attribution");
  assert.equal(state.ledger.get("late-owned-input")?.state, "inserted", "completion does not add a model-read claim");
});

test("a durable insertion cannot survive without its history when storage fails between transaction records", async t => {
  const { hub, session, state, settle, dir, B } = setup(t);
  const backend = await session.binding.ensure();
  (backend as any).prompt = () => new Promise(() => {});
  void hub.delivery.fromUser(session, [text("durable original")], { kind: "user", messageId: "atomic-input" }).catch(() => {});
  await settle();
  const input = session.current!.first;
  state.store.failpoint = at => { if (at === "after-op-0") throw new Error("power lost"); };
  assert.throws(() => (session as any).receipt(input, true), /power lost/);
  const restored = new State(new Store(new Paths(dir).dir)); restored.load();
  assert.equal(restored.ledger.get("atomic-input")?.state, "inserted");
  assert.ok(metas(restored, B).some(u => u.sessionUpdate === "user_message_chunk" && u.messageId === "atomic-input"));
});

test("acceptance is durable with the mailbox before any backend submission", async t => {
  const { hub, session, state, prompts, dir, B } = setup(t);
  state.store.failpoint = at => { if (at === "after-op-0") throw new Error("power lost during acceptance"); };
  await assert.rejects(hub.delivery.fromUser(session, [text("original before send")], { kind: "user", messageId: "atomic-accept" }), /power lost/);
  assert.deepEqual(prompts, []);
  const restored = new State(new Store(new Paths(dir).dir)); restored.load();
  assert.ok(restored.mail.has("atomic-accept"));
  assert.ok(metas(restored, B).some(u => u._meta?.["dev.xsb/accepted"]?.messageId === "atomic-accept"));
});

test("restart withdraws unsent and in-flight old work instead of giving it again", async t => {
  const first = setup(t);
  const backend = await first.session.binding.ensure();
  (backend as any).prompt = () => new Promise(() => {});
  void first.hub.delivery.fromUser(first.session, [text("old user input")], { kind: "user", messageId: "restart-first" }).catch(() => {});
  await first.settle();
  void first.hub.delivery.fromUser(first.session, [text("old queued correction")], { kind: "user", messageId: "restart-second" }).catch(() => {});
  await first.settle();
  const root = first.kernel.openTask(first.B.sessionId)!;
  const second = setup(t, first.dir);
  second.hub.delivery.restart(false); await second.settle();
  assert.deepEqual(second.prompts, []);
  assert.equal(second.state.tasks.get(root.id)?.status, "failed");
  for (const id of ["restart-first", "restart-second"]) {
    assert.ok(!second.state.mail.has(id));
    assert.ok(metas(second.state, second.B).some(u => u._meta?.["dev.xsb/discarded"]?.messageId === id && u._meta["dev.xsb/discarded"].reason === "interrupted"));
  }
});

test("disconnect during user stop remains unconfirmed instead of claiming the model never received it", async t => {
  const { hub, session, state, settle, B } = setup(t);
  const backend = await session.binding.ensure();
  (backend as any).prompt = () => new Promise(() => {});
  const waiting = hub.delivery.fromUser(session, [text("possibly inserted")], { kind: "user", messageId: "stop-uncertain" }).catch(() => {});
  await settle();
  hub.delivery.userStop(session);
  session.onBackendGone(backend, "disconnected during stop");
  await settle(); await waiting;
  assert.equal(state.ledger.get("stop-uncertain")?.state, "insertion_uncertain");
  assert.ok(metas(state, B).some(u => u._meta?.["dev.xsb/discarded"]?.messageId === "stop-uncertain" && u._meta["dev.xsb/discarded"].reason === "uncertain"));
});
