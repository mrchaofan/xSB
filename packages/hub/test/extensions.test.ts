/** The extension interface (extensions.ts): what an extension may write, its views, its observers and its failures. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { Projector } from "@xsb/store";
import type { Extension, ExtensionSetup } from "../src/extensions.ts";
import { Hub } from "../src/hub.ts";
import type { Observed } from "../src/state.ts";
import { PROJECT, sessionStream } from "../src/state.ts";

/** A project directory, and a hub over it with `extensions`; what is open at the end is shut down, then removed. */
function project(t: test.TestContext): { dir: string; open(extensions: ExtensionSetup[]): Hub } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xsb-ext-"));
  const home = process.env.XSB_HOME;
  process.env.XSB_HOME = path.join(dir, "home");
  let last: Hub | undefined;
  t.after(async () => {
    await last?.shutdown();
    if (home === undefined) delete process.env.XSB_HOME; else process.env.XSB_HOME = home;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, open: extensions => last = new Hub(dir, { extensions }) };
}

/** Counts `ext.notes.noted` events of a stream; `calls` counts what it folded in this process. */
const notes = (calls = { n: 0 }, version = 1): Projector<{ count: number; last?: string }> => ({
  name: "ext.notes.count",
  version,
  types: ["ext.notes."],
  init: () => ({ count: 0 }),
  apply(state, event) { calls.n++; state.count++; state.last = (event.data as { text: string }).text; },
});

/** Sets up `notes` with the given projector, and hands the extension out. */
function extension(projector?: Projector<any>): { setup: ExtensionSetup; ext: () => Extension } {
  let ext: Extension | undefined;
  return { setup: { name: "notes", setup(e) { ext = e; if (projector) e.projectors.register(projector); } }, ext: () => ext! };
}

const note = (text: string) => ({ type: "ext.notes.noted", data: { text } });

test("an extension appends its own events to its stream and to the project's conversations, and nothing else", async t => {
  const { setup, ext } = extension(notes());
  const hub = project(t).open([setup]);
  const session = hub.createConversation(), gone = hub.createConversation();
  const [mark] = ext().append(ext().stream, [note("own stream")]);
  assert.equal(mark.seq, 1);
  ext().append(session.stream, [note("in a conversation"), { type: "ext.notes.noted", v: 2, data: { text: "later shape" } }]);
  assert.deepEqual(ext().view(session.stream, notes()), { count: 2, last: "later shape" });
  assert.deepEqual(ext().view(ext().stream, notes()), { count: 1, last: "own stream" });

  const before = hub.state.streams.seq(session.stream);
  for (const type of ["xsb.title.set", "acp.update", "ext.other.noted", "ext.notes", "ext.notes.", "ext.notesx.noted", "live.turn.changed"])
    assert.throws(() => ext().append(session.stream, [{ type, data: {} }]), /appends only ext\.notes\.\*/, type);
  assert.throws(() => ext().append(session.stream, [note("fine"), { type: "xsb.title.set", data: { title: "smuggled" } }]), /appends only/, "a batch is refused whole");
  for (const stream of [PROJECT, "ext/other", sessionStream("unknown"), "sessions", "elsewhere"])
    assert.throws(() => ext().append(stream, [note("x")]), /may not append/, stream);
  await hub.deleteConversation(gone.agentId);
  assert.throws(() => ext().append(gone.stream, [note("x")]), /may not append/, "a deleted conversation is not the extension's to write");
  assert.equal(hub.state.streams.seq(session.stream), before, "nothing refused was written");
  assert.equal(hub.state.session(session.id)!.title, undefined);
});

test("an extension's projector is named for it, registered before the streams open, rebuilt from the stream and resumed from its snapshot", async t => {
  const { open } = project(t);
  await open([{ name: "x/y", setup() { assert.fail("an extension not named as a plugin is left out"); } }]).shutdown();
  let refused: unknown, late: Extension | undefined;
  const misnamed = { ...notes(), name: "notes.count" };
  let hub = open([{ name: "notes", setup(e) { late = e; try { e.projectors.register(misnamed); } catch (error) { refused = error; } e.projectors.register(notes()); } }]);
  assert.match(String(refused), /names its projectors ext\.notes\./);
  assert.throws(() => late!.projectors.register({ ...notes(), name: "ext.notes.later" }), /before projecting/, "once streams are read, too late");
  const session = hub.createConversation();
  for (let i = 1; i <= 3; i++) late!.append(session.stream, [note(`n${i}`)]);
  await hub.shutdown();

  const resumed = { n: 0 };
  let again = extension(notes(resumed));
  hub = open([again.setup]);
  assert.deepEqual(again.ext().view(session.stream, notes()), { count: 3, last: "n3" });
  assert.equal(resumed.n, 0, "the snapshot written at shutdown spares the replay");
  again.ext().append(session.stream, [note("n4")]);
  assert.equal(resumed.n, 1, "later events fold in");
  await hub.shutdown();

  const rebuilt = { n: 0 };
  again = extension(notes(rebuilt, 2));
  hub = open([again.setup]);
  assert.deepEqual(again.ext().view(session.stream, notes(undefined, 2)), { count: 4, last: "n4" });
  assert.equal(rebuilt.n, 4, "a new version of the projector replays the stream");
  await hub.shutdown();

  fs.rmSync(hub.paths.projections, { recursive: true, force: true });
  const fresh = { n: 0 };
  again = extension(notes(fresh));
  hub = open([again.setup]);
  assert.deepEqual(again.ext().view(session.stream, notes()), { count: 4, last: "n4" }, "without snapshots it is rebuilt");
  assert.equal(fresh.n, 4);
});

test("an extension observes the hub's events and its own, and keeps blobs", t => {
  const seen: Observed[] = [];
  const { setup, ext } = extension();
  const hub = project(t).open([{ name: setup.name, setup(e) { setup.setup(e); e.on("xsb.session.", o => { seen.push(o); }); e.on("ext.notes.", o => { seen.push(o); }); } }]);
  const session = hub.createConversation();
  ext().append(ext().stream, [note("hello")]);
  assert.deepEqual(seen.map(o => [o.event.type, o.stream]), [
    ["xsb.session.started", session.stream], ["xsb.session.created", PROJECT], ["ext.notes.noted", "ext/notes"]]);
  assert.ok(seen.every(o => o.seq > 0 && o.ts));
  const ref = ext().blobs.put("a large report");
  assert.equal(ext().blobs.get(ref)?.toString("utf8"), "a large report");
});

test("an extension that fails leaves the hub working", async t => {
  const { open } = project(t);
  const logged: string[] = [];
  t.mock.method(Hub.prototype, "log", (line: string) => { logged.push(line); });
  const throwing: Projector<{ n: number }> = { name: "ext.broken.count", version: 1, types: [""], init: () => ({ n: 0 }), apply() { throw new Error("projector bug"); } };
  const hub = open([
    { name: "broken", setup(e) { e.projectors.register(throwing); e.on("xsb.", () => { throw new Error("observer bug"); }); e.on("xsb.", async () => { throw new Error("async bug"); }); } },
    { name: "failing", setup() { throw new Error("setup bug"); } },
    { name: "broken", setup() { assert.fail("a second extension of one name is not set up"); } },
  ]);
  const session = hub.createConversation();
  session.note("xsb.title.set", { title: "still works" });
  await new Promise(setImmediate);
  assert.equal(hub.state.session(session.id)!.title, "still works");
  assert.ok(hub.agent(session.agentId));
  assert.ok(logged.some(line => /projector ext\.broken\.count failed/.test(line)));
  assert.ok(logged.some(line => /subscriber xsb\. failed/.test(line)));
  assert.ok(logged.some(line => /observer xsb\. failed.*async bug/.test(line)));
  assert.ok(logged.some(line => /extension failing left out: setup bug/.test(line)));
  assert.ok(logged.some(line => /extension broken left out: another extension has this name/.test(line)));
});
