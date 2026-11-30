const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { windowTest } = require("./window-harness.cjs");

process.env.XSB_TEST_LANGUAGE = "en";
windowTest(__filename, async ({ win, js, click, draft, until, untilJS, workspace, inWindow }) => {
  const { app, BrowserWindow, dialog, Menu } = require("electron");
  const second = path.join(path.dirname(workspace), "second");
  const third = path.join(path.dirname(workspace), "third");
  for (const dir of [second, third]) fs.mkdirSync(path.join(dir, ".xsb2"), { recursive: true });
  const all = () => BrowserWindow.getAllWindows();
  const fileMenu = () => Menu.getApplicationMenu().items.find(item => item.label === "File").submenu;
  const openRecent = name => {
    const recent = fileMenu().items.find(item => item.label === "Open Recent").submenu;
    recent.items.find(item => item.label.endsWith(path.sep + name)).click();
  };
  const showing = name => until(() => all().find(w => w.getTitle() === name), name + " window");
  const lane = "#lanes .lane";
  const agent = 'document.querySelector("#lanes .lane")?.dataset.agent';
  const firstId = await untilJS(agent, "first conversation");
  await draft(lane, "unfinished in the first workspace");

  // Choose another directory through the production File menu. Only the native file picker is scripted.
  win.focus();
  await until(() => win.isFocused(), "first workspace in front");
  const originalDialog = dialog.showOpenDialog;
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [second] });
  let other;
  try {
    fileMenu().items.find(item => item.accelerator === "CmdOrCtrl+O").click();
    other = await showing("second");
  } finally {
    dialog.showOpenDialog = originalDialog;
  }
  assert.notEqual(other, win, "Open Folder keeps the current workspace open");
  const otherUI = inWindow(other);
  const secondId = await otherUI.untilJS(agent, "second conversation");
  assert.notEqual(firstId, secondId);
  await otherUI.js("xsb.renameConversation(" + JSON.stringify(secondId) + ', "Only in second")');
  await otherUI.untilJS('document.querySelector("#agents .row")?.title === "Only in second"', "second Hub event");
  assert.equal((await js("xsb.load()")).agents.some(a => a.id === secondId), false);
  assert.equal((await otherUI.js("xsb.load()")).agents.some(a => a.id === firstId), false);
  assert.equal(await js(agent), firstId);
  assert.equal(await js('document.querySelector("#lanes .editor").textContent'), "unfinished in the first workspace");

  win.focus();
  await until(() => win.isFocused(), "first window selected");
  openRecent("second");
  await until(() => other.isFocused(), "Open Recent brings the existing window forward");
  assert.equal(all().length, 2);
  const openPage = 'xsb.openPage("about:blank", false, document.querySelector("#lanes .lane").dataset.session)';
  const tab = id => '#tabs .tab[data-id="' + id + '"]';
  const closeShortcut = () => {
    const item = fileMenu().items.find(item => item.accelerator === "CmdOrCtrl+W");
    item.click(item, other, {});
  };
  const firstPage = await js(openPage);
  await otherUI.click("#side-launcher .launcher-item:nth-child(2)");
  const background = await otherUI.js(openPage);
  const current = await otherUI.js(openPage);
  await otherUI.untilJS('document.querySelectorAll("#tabs .tab").length === 3', "catalog and two browser tabs");
  const selected = () => otherUI.js('document.querySelector("#tabs .tab[aria-current=true]")?.dataset.id');
  assert.equal(await selected(), current.id);
  other.webContents.focus();
  await otherUI.js('document.querySelector(' + JSON.stringify(tab(background.id) + " .tab-main") + ').focus()');
  closeShortcut();
  await until(async () => !(await otherUI.has(tab(background.id))), "focused background tab closed");
  assert.equal(await selected(), current.id);

  // A real mouse click selects the catalog and rebuilds its tab button before the shortcut arrives.
  const [x, y] = await otherUI.js(`(() => {
    const rect = document.querySelector('#tabs .tab[data-id="catalog"] .tab-main').getBoundingClientRect();
    return [Math.round(rect.x + rect.width / 2), Math.round(rect.y + rect.height / 2)];
  })()`);
  other.webContents.focus();
  for (const type of ["mouseDown", "mouseUp"]) other.webContents.sendInputEvent({ type, x, y, button: "left", clickCount: 1 });
  await until(async () => (await selected()) === "catalog", "catalog selected by a click");
  closeShortcut();
  await until(async () => !(await otherUI.has(tab("catalog"))), "clicked renderer tab closed");
  assert.equal(await selected(), current.id);

  const site = await until(() => other.contentView.children.find(v => v.webContents.getURL() === "about:blank")?.webContents, "native web page");
  // The document will still report the chat editor as its last focused element when the native page takes the keyboard.
  other.webContents.focus();
  await otherUI.js('document.querySelector("#lanes .editor").focus()');
  site.focus();
  await until(() => site.isFocused(), "native page holds the keyboard");
  closeShortcut();
  await until(() => site.isDestroyed(), "focused native page closed");
  await otherUI.untilJS('document.querySelectorAll("#tabs .tab").length === 0', "remaining workspace has no tabs");
  assert.equal(all().length, 2);

  const last = await otherUI.js(openPage);
  await until(async () => (await selected()) === last.id && other.contentView.children.some(v => v.webContents.getURL() === "about:blank"), "tab open before returning to chat");
  other.webContents.focus();
  await otherUI.js('document.querySelector("#lanes .editor").focus()');
  closeShortcut();
  await until(() => other.isDestroyed(), "shortcut in chat closes just the second workspace");
  assert.ok(await js('!!document.querySelector(' + JSON.stringify(tab(firstPage.id)) + ')'), "first workspace retained its tab");
  await js("xsb.renameConversation(" + JSON.stringify(firstId) + ', "Still open")');
  await untilJS('document.querySelector("#agents .row")?.title === "Still open"', "remaining Hub connection");

  // Seed an unopened recent folder so two real clicks from a single welcome page race a cold Hub connection.
  const recentsFile = path.join(app.getPath("userData"), "recent.json");
  const recents = JSON.parse(fs.readFileSync(recentsFile, "utf8"));
  recents.push({ name: "third", path: third });
  fs.writeFileSync(recentsFile, JSON.stringify(recents));
  await click("#new-workspace-window");
  const welcome = await until(() => all().find(w => w !== win), "welcome window from the sidebar");
  const welcomeUI = inWindow(welcome);
  await welcomeUI.untilJS('!!document.querySelector(".welcome-recent-item")', "recent workspace choices");
  await welcomeUI.js(`(() => {
    const buttons = [...document.querySelectorAll(".welcome-recent-item")];
    for (const name of ["third", "second"]) buttons.find(b => b.querySelector("strong").textContent === name).click();
  })()`);
  const thirdWindow = await showing("third");
  const reopened = await showing("second");
  assert.equal(thirdWindow, welcome, "the first selection uses the welcome window");
  assert.notEqual(thirdWindow, reopened);
  assert.equal(all().length, 3, "both selections and the original workspace retain a window");
  assert.equal(await inWindow(reopened).untilJS(agent, "reopened second conversation"), secondId);

  reopened.close();
  await until(() => reopened.isDestroyed(), "second window closed before external opens");
  const alias = path.join(path.dirname(workspace), "second-alias");
  fs.symlinkSync(second, alias, process.platform === "win32" ? "junction" : "dir");
  thirdWindow.focus();
  await until(() => thirdWindow.isFocused(), "third workspace in front");
  openRecent("second");
  app.emit("second-instance", {}, [], process.cwd(), { folder: alias });
  await showing("second");
  assert.equal(all().length, 3, "overlapping menu and command-line opens of the same directory create one window");
  assert.equal(await js(agent), firstId);
  console.log("Electron multi-workspace windows passed folder and recent opens, concurrent selections, Hub isolation and closing the focused tab or workspace");
});
