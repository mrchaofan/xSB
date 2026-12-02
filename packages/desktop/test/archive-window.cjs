const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { windowTest } = require("./window-harness.cjs");

windowTest(__filename, async ({ win, js, q, click, draft, send, has, until, untilJS, root, workspace, inWindow }) => {
  const { BaseWindow, Menu } = require("electron");
  const language = await js("xsb.language");
  const { TEXT } = await import(pathToFileURL(path.join(root, "packages/desktop/renderer/text.js")));
  const archiveLabel = TEXT[language]["rail.archive"];
  const lane = "#lanes .lane";
  const nav = '[data-settings-page="archived"]';
  const toggle = '[data-setting="autoArchive"]';
  const archives = async () => {
    await click("#settings");
    await click(nav);
    await until(() => has(toggle), "archive settings");
  };
  const closeSettings = () => click(".settings-head .icon-btn");
  const toggleOn = () => js(q(toggle) + ".checked");
  const reload = async () => {
    const loaded = new Promise(resolve => win.webContents.once("did-finish-load", resolve));
    win.webContents.reload();
    await loaded;
    await untilJS(q("#ws-name") + "?.textContent === 'project'", "workspace reloaded");
  };
  let menu;
  Menu.prototype.popup = function(options) {
    const archive = this.items.find(item => item.label === archiveLabel);
    assert.ok(archive, "the native conversation menu contains Archive");
    menu = { archive, finish: options.callback };
  };
  const openMenu = async () => {
    menu = null;
    await click("#agents .session-more");
    await until(() => menu, "more actions");
    return menu;
  };
  const filter = value => js("(() => { const input = " + q(".archive-search") + "; input.value = " +
    JSON.stringify(value) + "; input.dispatchEvent(new Event('input', { bubbles:true })); })()");

  await until(() => has(lane), "initial conversation");
  const id = await js(q(lane) + ".dataset.agent");
  const byId = JSON.stringify(id);
  const entry = ".archive-row[data-agent=" + byId + "]";
  await js("xsb.setBackend(" + byId + ", 'mock')");
  await js("xsb.renameConversation(" + byId + ", 'Archive round trip')");
  await archives();
  assert.equal(await toggleOn(), true, "new workspace defaults to automatic archiving");
  await click(toggle);
  await until(async () => (await js("xsb.load()")).autoArchive === false, "preference saved");
  await closeSettings();

  await send(lane, "!say ARCHIVE HISTORY\n!perm");
  const approve = lane + " .permission .btn.primary";
  await until(() => has(approve), "conversation awaits approval");
  const busy = await openMenu();
  assert.equal(busy.archive.enabled, false, "a working conversation stays accessible");
  busy.finish();
  await click(approve);
  await untilJS(q("#agents .state") + ".dataset.state === 'idle'", "conversation idle");
  await draft(lane, "Draft saved before archive");
  const idle = await openMenu();
  assert.equal(idle.archive.enabled, true);
  idle.archive.click(idle.archive, win, {});
  idle.finish();
  await until(async () => !(await has("#agents .session-row")) && !(await has(lane)), "last conversation archived");

  await reload();
  await archives();
  assert.equal(await toggleOn(), false, "workspace preference survives reload");
  assert.equal(await has("#agents .session-row"), false, "reload leaves the archived conversation out of the sidebar");
  await until(() => has(entry), "archived conversation listed");
  await filter("unrelated title");
  assert.equal(await has(entry), false);
  await filter("ROUND TRIP");
  await click(entry + " .archive-view");
  await untilJS(q(".archive-preview .entries") + "?.textContent.includes('ARCHIVE HISTORY')", "archived messages readable after reload");
  assert.equal(await has(".archive-preview [contenteditable=true]"), false, "preview has no composer");
  assert.ok((await js("xsb.load()")).agents.find(a => a.id === id).archivedAt, "reading keeps the conversation archived");
  await click(".archive-preview .archive-restore");
  await until(() => has("#agents .session-row"), "restored conversation in sidebar");
  await closeSettings();
  await click("#agents .session-row");
  await untilJS(q(lane + " .editor") + "?.textContent === 'Draft saved before archive'", "restored draft");
  assert.equal(await js(q(lane) + ".dataset.agent"), id);
  await send(lane, "!say AFTER RESTORE");
  await untilJS("[...document.querySelectorAll('#lanes .output')].some(e => e.textContent.includes('AFTER RESTORE'))", "original conversation accepts new messages");

  // Open a workspace whose conversation last spoke over a week ago, from before the archive preference existed.
  const legacy = path.join(path.dirname(workspace), "legacy");
  const old = new Date(Date.now() - 8 * 86400_000).toISOString();
  const record = (file, value) => {
    const target = path.join(legacy, ".xsb3", file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify(value) + "\n");
  };
  record("config.json", { version: 2 });
  record("streams/project.jsonl", { seq: 1, ts: old, events: [
    { type: "xsb.agent.created", data: { agent: { id: "legacy", name: "Archived on open", conversation: true,
      workspace: { base: "project", path: "." }, backend: "mock", description: "", createdAt: old } } },
    { type: "xsb.session.created", data: { sessionId: "s", agentId: "legacy", main: true } }] });
  record("streams/sessions/s.jsonl", { seq: 1, ts: old, events: [
    { type: "xsb.session.started", data: { agentId: "legacy", main: true } },
    { type: "acp.update", data: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Legacy history" } } } }] });
  await js("xsb.open(" + JSON.stringify(legacy) + ")");
  const legacyWindow = await until(() => BaseWindow.getAllWindows().find(w => w !== win), "separate legacy workspace window");
  ({ js, click, has, untilJS } = inWindow(legacyWindow));
  await untilJS(q("#ws-name") + "?.textContent === 'legacy'", "legacy workspace loaded");
  await archives();
  assert.equal(await toggleOn(), true, "another workspace has its own automatic archive preference");
  assert.equal(await has("#agents .session-row"), false, "opening the workspace archives the idle conversation");
  await click('.archive-row[data-agent="legacy"] .archive-view');
  await untilJS(q(".archive-preview .entries") + "?.textContent.includes('Legacy history')", "automatically archived history readable");
  await click(".archive-preview .archive-restore");
  await until(() => has("#agents .session-row"), "old conversation restored");
  assert.ok(!(await js("xsb.load()")).agents.find(a => a.id === "legacy").archivedAt, "a new sweep keeps the restored conversation visible");
  console.log("Electron + real Hub/ACP: automatic and manual archive, workspace preferences, busy state, search, archived history, restore and draft continuity passed");
});
