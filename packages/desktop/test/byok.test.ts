import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { hubSocket, Paths, readHubInfo, stopHub } from "@xsb/hub";
import { Agents, Connection, PROTOCOL_VERSION, SessionControls } from "@xsb/protocol";
import { Byok } from "../src/byok.ts";

function fixture(t: TestContext, beforeRemove?: () => Promise<void>) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "xsb-byok-")));
  t.after(async () => {
    await beforeRemove?.();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const sealed: string[] = [];
  const storage = {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "gnome_libsecret" as const,
    encryptString: (text: string) => Buffer.from(String(sealed.push(text) - 1)),
    decryptString: (data: Buffer) => sealed[Number(data.toString())],
  };
  const byok = new Byok(dir, storage, "en");
  const launcher = (command: string) => path.join(dir, "bin", command + (process.platform === "win32" ? ".cmd" : ""));
  return { dir, storage, byok, launcher };
}

test("BYOK stores only encrypted bindings, returns public fields and keeps the key bound to its destination", t => {
  const { dir, storage, byok, launcher } = fixture(t);
  const key = "key-$&%'!/";
  byok.set("codex", { apiKey: key });
  byok.set("claude", { apiKey: "second", auth: "bearer", baseUrl: "https://example.test/api/" });
  const reopened = new Byok(dir, storage, "en");
  assert.deepEqual(reopened.view("codex"), { baseUrl: "https://api.openai.com/v1" });
  assert.deepEqual(reopened.view("claude"), { baseUrl: "https://example.test/api", auth: "bearer" });
  for (const name of ["codex", "claude"] as const) {
    const file = path.join(dir, "byok", name + ".enc");
    if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.match(fs.readFileSync(file, "utf8"), /^\d+$/);
    for (const windows of [true, false]) {
      const script = reopened.launcher(name, windows)!.lines.join("\n");
      assert.ok(!script.includes(key) && !script.includes("second") && !script.includes("example.test"));
    }
  }
  assert.throws(() => reopened.set("codex", { apiKey: "", baseUrl: "https://other.test" }), /Re-enter/);
  reopened.set("codex", { apiKey: "", model: "org/gpt-5.1" });
  const env = reopened.environment("codex-acp", launcher("codex-acp"))!;
  assert.deepEqual(JSON.parse(env.XSB_CODEX_BYOK!), { apiKey: key, model: "org/gpt-5.1", baseUrl: "https://api.openai.com/v1" });
  assert.equal(env.XSB_CLAUDE_BYOK, undefined);
  assert.equal(reopened.environment("codex-acp", path.join(dir, "other", "codex-acp")), undefined);
  assert.equal(reopened.environment("custom", launcher("codex-acp")), undefined);
  assert.equal(reopened.environment("claude-agent-acp", launcher("codex-acp")), undefined);
  reopened.set("codex", null);
  assert.equal(reopened.view("codex"), undefined);
  assert.equal(reopened.launcher("codex", false), undefined);
  assert.equal(reopened.environment("codex-acp", launcher("codex-acp")), undefined);
  assert.deepEqual(fs.readdirSync(path.join(dir, "byok")), ["claude.enc"]);
});

test("invalid or inaccessible BYOK never falls back to plaintext storage or another agent", t => {
  const { dir, storage, byok, launcher } = fixture(t);
  for (const baseUrl of ["http://example.test", "ftp://localhost", "https://user:password@example.test", "https://example.test?key=test", "https://example.test/#test"]) {
    assert.throws(() => byok.set("claude", { apiKey: "test", baseUrl }), /HTTPS/);
  }
  for (const input of [[], undefined, { apiKey: "" }, { apiKey: "a\nb" }, { apiKey: "x", auth: "bad" }, { apiKey: "x", model: "a b" }]) {
    assert.throws(() => byok.set("claude", input));
  }
  byok.set("claude", { apiKey: "first", baseUrl: "http://127.0.0.1:9090" });
  assert.deepEqual(byok.view("claude"), { baseUrl: "http://127.0.0.1:9090", auth: "apiKey" });
  fs.copyFileSync(path.join(dir, "byok", "claude.enc"), path.join(dir, "byok", "codex.enc"));
  assert.deepEqual(byok.view("codex"), { unavailable: true });
  assert.throws(() => byok.environment("codex-acp", launcher("codex-acp")), /Cannot read/);
  storage.isEncryptionAvailable = () => false;
  assert.throws(() => byok.set("claude", { apiKey: "new" }), /Secure storage/);
  assert.deepEqual(byok.view("claude"), { unavailable: true });
  assert.throws(() => byok.environment("claude-agent-acp", launcher("claude-agent-acp")), /Secure storage/);
  storage.isEncryptionAvailable = () => true;
  storage.decryptString = () => { throw new Error("sensitive text"); };
  assert.throws(() => byok.set("claude", { apiKey: "" }), (e: Error) => !e.message.includes("sensitive"));
  byok.set("claude", null);
  assert.equal(byok.view("claude"), undefined);
});

test("a desktop-owned hub requests only the selected wrapper's current key on each new launch", { skip: process.platform === "win32" }, async t => {
  const { dir, byok, launcher } = fixture(t, async () => {
    stopHub(paths);
    for (let i = 0; readHubInfo(paths) && i < 100; i++) await sleep(20);
  });
  const paths = new Paths(path.join(dir, "workspace"));
  const home = path.join(dir, "home");
  for (const folder of [paths.dir, home, path.join(dir, "bin")]) fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ version: 1, backends: { custom: { command: "custom" } } }));
  // The scripted ACP agent reports only a digest of the keys it received.
  const mock = new URL("../../hub/test/mock-agent.ts", import.meta.url).href;
  const launches = path.join(dir, "launches");
  for (const command of ["codex-acp", "claude-agent-acp", "custom"]) {
    fs.writeFileSync(launcher(command), `#!/usr/bin/env node
      const keys = ["XSB_CODEX_BYOK", "XSB_CLAUDE_BYOK"].map(k => process.env[k] &&
        require("node:crypto").createHash("sha256").update(JSON.parse(process.env[k]).apiKey).digest("hex"));
      require("node:fs").appendFileSync(${JSON.stringify(launches)}, JSON.stringify(keys) + "\\n");
      import(${JSON.stringify(mock)});
    `, { mode: 0o755 });
  }
  const env = { PATH: path.join(dir, "bin") + path.delimiter + process.env.PATH, HOME: home, XSB_HOME: home, TMPDIR: os.tmpdir(),
    XSB_CODEX_BYOK: "stale", XSB_CLAUDE_BYOK: "stale" };
  const socket = await hubSocket(paths, true, env, [], (command, file) => byok.environment(command, file));
  const conn = new Connection(socket, socket, "test");
  t.after(() => conn.close());
  await conn.request("initialize", { protocolVersion: PROTOCOL_VERSION, info: { name: "test", version: "1" }, capabilities: {} });
  await assert.rejects(conn.request("backend/env", { command: "codex-acp", executable: launcher("codex-acp") }), { code: -32601 });
  const open = async (backend: string) => {
    const { sessionId } = await conn.request("session/new", { _meta: { [Agents.backendKey]: backend } });
    await conn.request(SessionControls.get, { sessionId, discover: true });
    return sessionId;
  };
  byok.set("codex", { apiKey: "test-codex-1" });
  byok.set("claude", { apiKey: "test-claude" });
  const first = await open("codex");
  byok.set("codex", { apiKey: "test-codex-2" });
  await conn.request(SessionControls.get, { sessionId: first, discover: true });
  await open("codex");
  await open("claude");
  await open("custom");
  byok.set("codex", null);
  await open("codex");
  const hash = (key: string) => createHash("sha256").update(key).digest("hex");
  assert.deepEqual(fs.readFileSync(launches, "utf8").trim().split("\n").map(line => JSON.parse(line)), [
    [hash("test-codex-1"), null], [hash("test-codex-2"), null], [null, hash("test-claude")], [null, null], [null, null],
  ]);
  for (const file of fs.readdirSync(paths.dir, { recursive: true, encoding: "utf8" })) {
    const target = path.join(paths.dir, file);
    if (fs.statSync(target).isFile()) assert.doesNotMatch(fs.readFileSync(target, "utf8"), /test-(codex|claude)/);
  }
});
