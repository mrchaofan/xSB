import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Hooks } from "../src/hooks.ts";
import { Paths } from "../src/paths.ts";
import { skillPrompt } from "../src/prompt-capabilities.ts";
import { airSuggestions } from "../src/air-compat.ts";
import { State, sessionStream } from "../src/state.ts";
import type { Observed } from "../src/state.ts";
import { register } from "./fixtures.ts";

test("observers get a transaction's events as it commits, and a live event after them, unstored", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xsb-observe-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = new State(new Paths(dir));
  register(state, { agentId: "a", sessionId: "s" }, dir);
  const stream = sessionStream("s"), seen: Observed[] = [], titles: (string | undefined)[] = [];
  state.on("", observed => { seen.push(observed); titles.push(state.session("s")!.title); });
  const before = state.streams.seq(stream);
  state.atomic(() => {
    state.commit(stream, [{ type: "xsb.title.set", data: { title: "first" } }]);
    state.publish(stream, { type: "live.turn.changed", data: { turnId: "t", active: true } });
    assert.deepEqual(seen, [], "nothing is told before the commit");
    state.commit(stream, [{ type: "xsb.title.set", data: { title: "second" } }]);
  });
  assert.deepEqual(seen.map(o => [o.event.type, o.stream, o.seq]), [
    ["xsb.title.set", stream, before + 1], ["xsb.title.set", stream, before + 1], ["live.turn.changed", stream, 0]]);
  assert.deepEqual(titles, ["second", "second", "second"], "the views hold the whole commit when observers are told");
  assert.equal(state.streams.seq(stream), before + 1, "the live event is not stored");
});

test("native skill references precede context without changing context contents", () => {
  const context = { type: "text", text: "constant context" }, skill = { type: "skill", name: "pdf" };
  assert.deepEqual(skillPrompt([context, skill], { skill: true }), [skill, context]);
  assert.deepEqual(skillPrompt([context, skill], { skill: true, inlineSkill: true }), [context, skill]);
  assert.throws(() => skillPrompt([skill], {}), /does not support/);
  assert.throws(() => skillPrompt([skill, skill], { skill: true }), /only one/);
});
test("AIR-only suggestions normalize into standard prompts and withdrawals stay empty", () => {
  assert.deepEqual(airSuggestions({ sessionUpdate: "session_info_update", _meta: { promptSuggestions: { suggestions: [{ text: "Continue" }] } } }), [{ prompt: [{ type: "text", text: "Continue" }] }]);
  assert.deepEqual(airSuggestions({ sessionUpdate: "session_info_update", _meta: { promptSuggestions: { suggestions: [] } } }), []);
});

test("an asynchronous decision cannot accidentally authorize a state transition", async () => {
  const h = new Hooks<any>({ vetoed() {} });
  h.decider("create", async (value: unknown) => value);
  assert.match(h.decide("create", { allowed: true }).veto, /must be synchronous/);
  await Promise.resolve();
});
