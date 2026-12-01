/**
 * A hub started as its own process runs with ELECTRON_RUN_AS_NODE=1 (daemon.ts). What it starts must not get it:
 * an agent that runs an Electron app (`electron .`, `code`) would run it as Node instead.
 */
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Connection, PROTOCOL_VERSION, Workflow } from "@xsb/protocol";
import { Paths } from "../src/paths.ts";
import { hubSocket, readHubInfo, stopHub } from "../src/daemon.ts";

test("the backend a daemon hub starts gets neither ELECTRON_RUN_AS_NODE nor NODE_OPTIONS", async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "xsb-daemon-env-")));
  const paths = new Paths(path.join(dir, "project"));
  fs.mkdirSync(paths.dir, { recursive: true });
  const home = path.join(dir, "home");
  fs.mkdirSync(home);
  // A backend that writes down the environment it was given, then fails to start.
  const seen = path.join(dir, "env.json");
  const probe = "require('fs').writeFileSync(process.argv[1], JSON.stringify(process.env)); process.exit(3)";
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ version: 1, backends: { probe: { command: process.execPath, args: ["-e", probe, seen] } } }));

  const env = { ...process.env, XSB_HOME: home, ELECTRON_RUN_AS_NODE: "1", NODE_OPTIONS: "--max-old-space-size=4096" };
  const owner = await hubSocket(paths, true, env);
  let socket: net.Socket | undefined;
  t.after(async () => {
    socket?.destroy();
    owner.destroy();
    stopHub(paths);
    for (let i = 0; readHubInfo(paths) && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 20));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  socket = net.connect(paths.socket("acp"));
  await new Promise(resolve => socket!.once("connect", resolve));
  const conn = new Connection(socket, socket, "test");
  await conn.request("initialize", { protocolVersion: PROTOCOL_VERSION, info: { name: "test", version: "0" }, capabilities: {} });
  const { sessionId } = await conn.request("session/new", { cwd: paths.project, mcpServers: [], _meta: { [Workflow.backend]: "probe" } });
  await conn.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hi" }] }).catch(() => {});
  for (let i = 0; !fs.existsSync(seen) && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 50));

  const given = JSON.parse(fs.readFileSync(seen, "utf8"));
  assert.equal(given.XSB_HOME, home);
  assert.equal(given.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(given.NODE_OPTIONS, undefined);
});
