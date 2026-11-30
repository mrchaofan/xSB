const assert = require("node:assert/strict");
const { windowTest } = require("./window-harness.cjs");

// Control when each page and live event crosses the real preload so switching and
// scrolling can be exercised while reads are pending, independent of disk speed.
windowTest(__filename, async ({ win, js, click, until, untilJS }) => {
  const { ipcMain } = require("electron");
  const base = await js("xsb.load()");
  const agents = ["a", "b", "attaching", "c", "d"].map((id, i) => ({
    id, name: id, workspace: base.workspace.path, backend: "mock", state: "idle",
    mainSessionId: "session-" + id, conversed: i < 2,
  }));
  const requests = [];
  ipcMain.removeHandler("xsb");
  ipcMain.handle("xsb", (_event, method, ...args) => {
    if (method === "load") return { ...base, agents, tasks: [], workflows: {}, activities: {}, history: {},
      deferredHistory: { a: true, b: true, c: true, d: true },
      transcripts: Object.fromEntries(agents.map(a => [a.id, []])) };
    if (method === "showHistory") return new Promise((resolve, reject) => {
      requests.push({ agent: args[0], initial: args[1], resolve, reject });
    });
    if (method === "newSession") throw Error("The empty conversation should have been reused");
    if (method === "composerState") return { connected: false };
  });
  const tell = event => win.webContents.send("xsb:event", event);
  const finish = (request, entries, cursor = null) => {
    tell({ agentId: request.agent, transcript: { entries, partialTurnIds: [], cursor } });
    request.resolve();
  };
  const output = (id, text) => ({ id, kind: "output", content: [{ type: "text", text }] });
  const select = id => click('#agents .row[title="' + id + '"]');
  const text = 'document.querySelector("#lanes .entries").textContent';
  const scroller = 'document.querySelector("#lanes .transcript")';
  const button = "#lanes .history-more";
  const next = n => until(() => requests[n], "history request " + n);
  const loaded = new Promise(resolve => win.webContents.once("did-finish-load", resolve));
  win.webContents.reload();
  await loaded;
  const first = await next(0);
  assert.deepEqual([first.agent, first.initial], ["a", true]);
  assert.equal(requests.length, 1, "only the visible lane loads history at startup");
  await select("b");
  const second = await next(1);
  assert.deepEqual([second.agent, second.initial], ["b", true]);
  finish(first, [output("a-answer", "first page")]);
  tell({ agentId: "a", entry: output("a-answer", "newer live answer") });
  second.reject(Error("offline"));
  await untilJS('document.querySelector("#lanes .history-more").textContent.includes("offline")', "retry visible");
  await click(button);
  const retry = await next(2);
  assert.deepEqual([retry.agent, retry.initial], ["b", true]);
  const messages = Array.from({ length: 24 }, (_, i) => output("b-" + i, "answer " + i + "\n\n" + "paragraph\n\n".repeat(4)));
  finish(retry, messages, 10);
  await untilJS(text + '.includes("answer 23")', "first page displayed");
  assert.ok(await js(scroller + ".scrollHeight > " + scroller + ".clientHeight"));
  assert.ok(await js(scroller + ".scrollHeight - " + scroller + ".clientHeight - " + scroller + ".scrollTop < 2"),
    "the visible first page opens at its most recent message");
  await js(scroller + ".scrollTop = 120");
  const anchor = 'document.querySelector("#lanes [data-id=b-0]").getBoundingClientRect().top';
  const top = await js(anchor);
  await click(button);
  const older = await next(3);
  assert.deepEqual([older.agent, older.initial], ["b", false]);
  finish(older, [output("older", "earlier answer"), ...messages]);
  await untilJS(text + '.includes("earlier answer")', "older page displayed");
  assert.ok(Math.abs(await js(anchor) - top) < 2, "prepending an older page preserves the reading position");
  await select("a");
  await untilJS(text + '.includes("newer live answer")', "the newer live event survives the history response");
  assert.equal(requests.length, 4, "reopening a loaded lane uses its current transcript");

  await click("#new-agent");
  await click("#new-agent");
  const unknown = await next(4);
  assert.deepEqual([unknown.agent, unknown.initial], ["c", true]);
  finish(unknown, [output("notice", "A record received before the first model turn")]);
  const unused = await next(5);
  assert.deepEqual([unused.agent, unused.initial], ["d", true]);
  finish(unused, []);
  await untilJS('document.querySelector("#lanes .lane").dataset.agent === "d"', "new conversation reuses the confirmed empty lane");
  assert.equal(requests.length, 6);
  console.log("Electron workspace history passed startup, lazy loading, retry, scrolling and empty conversation reuse");
});
