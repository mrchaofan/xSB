// Run after building the desktop app. Exercise the real settings page, preload and IPC in a temporary profile.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { windowTest } = require("./window-harness.cjs");

if (process.versions.electron) {
  // Avoid the system keychain, installed agents and any live model service.
  const { safeStorage } = require("electron");
  process.env.HOME = process.env.XSB_TEST_PROFILE;
  const encrypted = new Map();
  safeStorage.isEncryptionAvailable = () => true;
  if (process.platform === "linux") safeStorage.getSelectedStorageBackend = () => "gnome_libsecret";
  safeStorage.encryptString = (text) => {
    const id = String(encrypted.size);
    encrypted.set(id, text);
    return Buffer.from(id);
  };
  safeStorage.decryptString = (data) => encrypted.get(data.toString());
  const dir = path.join(process.env.XSB_TEST_PROFILE, "profile", "backends");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "paths.json"), JSON.stringify({ claude: process.env.XSB_TEST_NODE, codex: process.env.XSB_TEST_NODE }));
  fs.writeFileSync(path.join(dir, "ark.json"), JSON.stringify({
    codex: { profile: "example", model: "mock-ark", baseUrl: "https://ark.example.test/v3" },
  }));
}

windowTest(__filename, async ({ js, q, click, has, untilJS }) => {
  const codex = '[data-byok="codex"]';
  const claude = '[data-byok="claude"]';
  const key = ".byok-dialog[open] input[type=password]";
  const url = ".byok-dialog[open] input[type=url]";
  const model = ".byok-dialog[open] input[type=text]";
  const auth = ".byok-dialog[open] select";
  const save = ".byok-dialog[open] .actions .primary";
  const fill = (selector, value) => js(q(selector) + ".value = " + JSON.stringify(value));
  const closed = () => untilJS("!" + q(".byok-dialog"), "BYOK dialog closed");
  const read = () => js("xsb.load().then(s => Object.fromEntries(s.backends.map(b => [b.cli, b.byok])))");
  const route = () => js(q(codex) + ".closest('.backend-card').querySelector('.backend-description').innerText");

  await click("#settings");
  await click('[data-settings-page="backends"]');
  await untilJS("!!" + q(codex), "BYOK buttons");
  assert.equal(await js("document.querySelectorAll('[data-byok]').length"), 2, "no BYOK on custom backends");
  assert.match(await route(), /mock-ark/);
  await click(codex);
  assert.equal(await has(auth), false);
  await click(save);
  await untilJS(q(".byok-dialog .error") + ".textContent", "missing key validation");
  await fill(key, "test-codex-key");
  await click(save);
  await closed();
  assert.match(await route(), /BYOK.*api.openai.com/);
  assert.equal((await read()).claude, undefined);

  await click(claude);
  await fill(auth, "bearer");
  await fill(key, "test-claude-key");
  await fill(model, "example-model");
  await fill(url, "https://claude.example.test");
  await click(save);
  await closed();
  const settings = await read();
  assert.equal(settings.claude.auth, "bearer");
  assert.equal(settings.codex.baseUrl, "https://api.openai.com/v1");
  assert.doesNotMatch(JSON.stringify(settings), /test-(claude|codex)-key/);
  await click(claude);
  assert.equal(await js(q(key) + ".value"), "", "saved key is never sent back to the form");
  assert.equal(await js(q(auth) + ".value"), "bearer");
  await fill(url, "https://other.example.test");
  await click(save);
  await untilJS(q(".byok-dialog .error") + ".textContent", "a new address requires a new key");
  assert.deepEqual(await read(), settings);
  await fill(url, settings.claude.baseUrl);
  await fill(model, "updated");
  await click(save);
  await closed();
  assert.equal((await read()).claude.model, "updated", "same address can keep its key");

  await click(codex);
  await click(".byok-dialog .actions .side");
  await click("dialog:last-child .actions .primary");
  await closed();
  assert.match(await route(), /mock-ark/, "the previous Ark connection resumes");
  assert.equal((await read()).codex, undefined);
  assert.equal((await read()).claude.model, "updated", "clearing Codex leaves Claude alone");

  require("electron").safeStorage.decryptString = () => { throw new Error("locked"); };
  await click('[data-settings-page="general"]');
  await click('[data-settings-page="backends"]');
  await untilJS(q(claude) + ".closest('.backend-card').querySelector('.backend-description').textContent.includes('BYOK') && !" +
    q(claude) + ".closest('.backend-card').querySelector('.backend-description').textContent.includes('updated')", "locked key warning");
  await click(claude);
  assert.equal(await js(q(key) + ".required"), true, "an unreadable key cannot be retained");
  await click(".byok-dialog .actions .side");
  await click("dialog:last-child .actions .primary");
  await closed();
  assert.equal((await read()).claude, undefined, "a locked key can still be removed");
  console.log("BYOK settings passed add, edit, key privacy, address change, removal, Ark fallback and locked storage");
});
