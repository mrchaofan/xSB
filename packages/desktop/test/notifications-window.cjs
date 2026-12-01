// Exercise the native focus boundary and notification clicks without posting to the OS notification center.
const assert = require("node:assert/strict");

require("./window-harness.cjs").windowTest(__filename, async ({ win, js, q, click, send, has, until, untilJS }) => {
  const { BrowserWindow, Notification } = require("electron");
  const other = new BrowserWindow({ show: false, width: 320, height: 200 });
  const notices = [];
  const originalShow = Notification.prototype.show;
  const originalSupport = Notification.isSupported;
  Notification.isSupported = () => true;
  Notification.prototype.show = function () { notices.push(this); };

  const main = "#lanes .lane";
  const invoke = (name, ...args) => js("xsb." + name + "(..." + JSON.stringify(args) + ")");
  const ask = title => "!elicit " + JSON.stringify({ message: title,
    requestedSchema: { type: "object", properties: { answer: { type: "string", title } } } });
  const openPermission = ".permission:not([data-outcome])";
  const noteFor = body => until(() => notices.find(note => note.body === body), "background notification for " + body);
  try {
    win.show();
    win.focus();
    await until(() => win.isFocused(), "workspace window in front");
    await until(() => has(main), "main conversation");
    const otherAgent = await js(q(main) + ".dataset.agent");
    const { id: owner } = await invoke("newSession", "mock");
    await until(() => has('#agents .session-row[aria-pressed="false"]'), "scripted conversation");
    await click('#agents .session-row[aria-pressed="false"]');
    await untilJS(q(main) + ".dataset.agent===" + JSON.stringify(owner), "scripted conversation selected");
    win.focus();
    await until(() => win.isFocused(), "workspace focused before the foreground request");
    notices.length = 0;
    await send(main, ask("Foreground question") + "\n!perm\n!say Foreground finished");
    await until(() => has(main + " .ask-panel"), "foreground question");
    await click(main + " .ask-foot button");
    await until(() => has(main + " " + openPermission), "foreground permission");
    await click(main + " " + openPermission + " .primary");
    await untilJS(q(main + " .lane-state .state") + ".dataset.state==='idle' && " +
      "[...document.querySelectorAll('#lanes .output')].some(el => el.textContent.includes('Foreground finished'))", "foreground turn completed");
    assert.deepEqual(notices.map(({ title, body }) => ({ title, body })), [], "nothing is posted for this focused window");

    const background = async () => {
      if (await js(q(main) + ".dataset.agent") !== otherAgent) await click('#agents .session-row[aria-pressed="false"]');
      other.show();
      other.focus();
      await until(() => other.isFocused() && !win.isFocused(), "another window in front");
      assert.equal(await js(q(main) + ".dataset.agent"), otherAgent);
    };
    const question = "Background question";
    await background();
    await invoke("send", owner, [{ type: "text", text: ask(question) + "\n!perm\n!say Background finished" }]);

    const clickNotice = async body => {
      (await noteFor(body)).emit("click");
      await until(() => win.isFocused(), "notification brings workspace to the front");
      await untilJS(q(main) + ".dataset.agent===" + JSON.stringify(owner), "notification opens the owning conversation");
    };
    await clickNotice(question);
    await until(() => has(main + " .ask-panel:focus"), "question notification focuses its form");
    const questionId = await js(q(main + " .ask-panel") + ".dataset.question");
    await background();
    await invoke("answerQuestion", owner, { questionId, skipped: true });
    await clickNotice("Write a file");
    await until(() => has(main + " " + openPermission + ":focus"), "permission notification focuses its approval");
    const approvalId = await js(q(main + " " + openPermission) + ".dataset.id");
    await background();
    await invoke("permit", approvalId, true);
    for (const detail of [question, "Write a file"])
      assert.equal(notices.filter(note => note.body === detail).length, 1, "one notification for " + detail);
    console.log("Electron + Hub/ACP: focused events stay silent; background ask and approval open the matching conversation");
  } finally {
    Notification.prototype.show = originalShow;
    Notification.isSupported = originalSupport;
    other.destroy();
  }
});
