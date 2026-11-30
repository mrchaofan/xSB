const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { windowTest } = require("./window-harness.cjs");

windowTest(__filename, async ({ win, js, q, draft, has, until }) => {
  const lane = "#lanes .lane";
  const editor = q(lane) + ".editor";
  const el = editor + ".el";
  const snapshot = () => js(editor + ".snapshot()");
  const type = (text) => win.webContents.insertText(text);
  const textBlock = (text) => ({ type: "text", text });
  const file = { type: "resource_link", name: path.basename(__filename), uri: pathToFileURL(__filename).href };
  const lines = textBlock("line one\n\nline two");
  const saved = [lines, file, textBlock("\n")];

  await until(() => has(lane + " .editor"), "conversation editor");
  const keyboard = win.webContents.debugger;
  const shiftEnter = async () => {
    const key = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: 8 };
    await keyboard.sendCommand("Input.dispatchKeyEvent", { type: "keyDown", ...key, text: "\r" });
    await keyboard.sendCommand("Input.dispatchKeyEvent", { type: "keyUp", ...key });
  };
  keyboard.attach();
  try {
    await js(el + ".focus()");
    await shiftEnter();
    await type("A");
    assert.deepEqual(await snapshot(), [textBlock("\nA")], "a break in an empty editor moves typing to the second line");
    await shiftEnter();
    assert.deepEqual(await snapshot(), [textBlock("\nA\n")], "one trailing break is stored in the draft");
    await type("B");
    assert.deepEqual(await snapshot(), [textBlock("\nA\nB")], "one break at the end moves the caret to the new line");

    await draft(lane, "ac");
    await js("getSelection().collapse(" + el + ".firstChild, 1)");
    await shiftEnter();
    await type("b");
    assert.deepEqual(await snapshot(), [textBlock("a\nbc")], "a break in the middle preserves the text on both sides");

    await draft(lane, "");
    await shiftEnter();
    await js(editor + ".insert(" + JSON.stringify([textBlock("pasted\n"), file]) + ")");
    assert.deepEqual(await snapshot(), [textBlock("\npasted\n"), file], "inserted blocks start on the new line");
    await js(el + '.querySelector(".remove-ref").click()');
    assert.deepEqual(await snapshot(), [textBlock("\npasted\n")], "removing the final file preserves the preceding line break");

    await draft(lane, "");
    await type("line one");
    await shiftEnter();
    await shiftEnter();
    await type("line two");
    await js(editor + ".insert([" + JSON.stringify(file) + "])");
    await shiftEnter();
    assert.deepEqual(await snapshot(), saved, "two consecutive breaks and one trailing break after a file reference");
  } finally {
    keyboard.detach();
  }

  const reloaded = new Promise(resolve => win.webContents.once("did-finish-load", resolve));
  win.webContents.reload();
  await reloaded;
  await until(() => has(lane + " .editor .file-ref"), "restored draft with the file reference");
  assert.deepEqual(await snapshot(), saved, "reloading restores the file and the exact trailing break");
  await js(el + '.focus(); getSelection().modify("move", "forward", "documentboundary")');
  await type("continued");
  assert.deepEqual(await snapshot(), [lines, file, textBlock("\ncontinued")], "typing at the end continues on the restored last line");
  console.log("Electron: Shift+Enter caret position, consecutive breaks, file references and draft restoration passed");
});
