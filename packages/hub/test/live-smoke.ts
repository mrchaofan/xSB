/** Opt-in real-model check: a fresh conversation on a configured backend answers a simple question over ACP. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { Agents, Connection, PROTOCOL_VERSION } from "@xsb/protocol";
import { Hub } from "../src/hub.ts";
import { backends, findCommand } from "../src/config.ts";
import { Paths } from "../src/paths.ts";

const backend = process.env.XSB_LIVE_BACKEND;
if (backend !== "codex" && backend !== "claude") throw Error("Set XSB_LIVE_BACKEND=codex or claude. This invokes a real model.");

const project = fs.mkdtempSync(path.join(os.tmpdir(), "xsb-live-smoke-"));
const configured = backends()[backend];
const wrapper = fileURLToPath(new URL(`../../desktop/dist/bin/${backend === "codex" ? "codex-acp" : "claude-agent-acp"}`, import.meta.url));
const spec = findCommand(configured.command) ? configured : { command: process.execPath, args: [wrapper] };
process.env.XSB_HOME = path.join(project, "home");
fs.mkdirSync(process.env.XSB_HOME);
fs.mkdirSync(path.join(project, ".xsb2"));
fs.writeFileSync(path.join(process.env.XSB_HOME, "config.json"), JSON.stringify({ version: 1, backends: { [backend]: spec } }));

const hub = new Hub(project);
let conn: Connection | undefined;
let timer: NodeJS.Timeout | undefined;
let sessionId: string | undefined;
let answer = "";
let failure: string | undefined;

async function run() {
  await hub.start();
  const socket = net.connect(hub.paths.socket("acp"));
  conn = new Connection(socket, socket, "live-smoke");
  conn.onRequest("session/request_permission", () => ({ outcome: { outcome: "cancelled" } }));
  await conn.request("initialize", { protocolVersion: PROTOCOL_VERSION, info: { name: "live-smoke", version: "0" }, capabilities: { _meta: { [Agents.capability]: {} } } });
  sessionId = (await conn.request<{ sessionId: string }>("session/new", { cwd: project, mcpServers: [], _meta: { [Agents.backendKey]: backend } })).sessionId;
  const session = hub.session(sessionId);
  await conn.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "杭州属于哪个省？用省名回答。" }] });
  await session.current?.done.promise;
  answer = hub.state.store.read(Paths.transcript(session.agentId, sessionId))
    .filter(r => r.update?.sessionUpdate === "agent_message_chunk")
    .map(r => r.update.content.text ?? "").join("");
  assert.match(answer, /浙江/);
}

try {
  console.log("evidence:", project);
  await Promise.race([
    run(),
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Error("Live smoke timed out after 4 minutes")), 240_000); }),
  ]);
  console.log("passed:", backend, "answered a simple question in a fresh conversation");
} catch (error) {
  failure = (error as Error).message;
  throw error;
} finally {
  if (timer) clearTimeout(timer);
  fs.writeFileSync(path.join(project, "result.json"), JSON.stringify({ backend, sessionId, failure, answer }, null, 2));
  conn?.close();
  await hub.shutdown();
}
