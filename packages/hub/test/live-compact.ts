/**
 * Opt-in real-model check of native compaction: XSB_LIVE_BACKEND=claude|codex node test/live-compact.ts
 * It starts the agent with the desktop app's launcher when there is one. Run it in a clean environment
 * (`env -i HOME="$HOME" PATH="$PATH" ...`) from inside another agent: its variables would sign the agent out.
 * With `sessionTokens` at its minimum, the first turn ends past the limit; the next input must first be compacted by
 * the backend in the same backend session (`/compact`), not renewed with a handoff, and the model must still know
 * what it was told before.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { Agents, Boundaries, Connection, PROTOCOL_VERSION, Workflow } from "@xsb/protocol";
import { Hub } from "../src/hub.ts";
import { backends, findCommand } from "../src/config.ts";
import { Paths } from "../src/paths.ts";

const backend = process.env.XSB_LIVE_BACKEND;
if (backend !== "codex" && backend !== "claude") throw Error("Set XSB_LIVE_BACKEND=codex or claude. This invokes a real model.");
const project = fs.mkdtempSync(path.join(os.tmpdir(), "xsb-live-compact-"));
const configured = backends()[backend];
const wrapper = fileURLToPath(new URL(`../../desktop/dist/bin/${backend === "codex" ? "codex-acp" : "claude-agent-acp"}`, import.meta.url));
// The desktop app's own launcher, when there is one: it starts the agent as the app does (its program, its sign-in).
const launcher = path.join(os.homedir(), "Library", "Application Support", "@xsb", "desktop", "backends", "bin", backend === "codex" ? "codex-acp" : "claude-agent-acp");
const spec = fs.existsSync(launcher) ? { command: launcher } : findCommand(configured.command) ? configured : { command: process.execPath, args: [wrapper] };
process.env.XSB_HOME = path.join(project, "home");
fs.mkdirSync(process.env.XSB_HOME);
fs.mkdirSync(path.join(project, ".xsb2"));
fs.writeFileSync(path.join(process.env.XSB_HOME, "config.json"), JSON.stringify({
  version: 1, backends: { [backend]: spec }, backendLimits: { [backend]: { sessionTokens: 10_000, contextReserveTokens: 1_024 } },
}));

const hub = new Hub(project);
const log: string[] = [];
const hubLog = hub.log.bind(hub);
hub.log = (line: string) => { log.push(line); hubLog(line); };
const timer = setTimeout(() => { console.error("live compaction timed out\n" + log.join("\n")); process.exit(1); }, 15 * 60_000);
let said = "";
try {
  await hub.start();
  const socket = net.connect(hub.paths.socket("acp"));
  const conn = new Connection(socket, socket, "live-compact");
  conn.onNotification("session/update", ({ update }) => {
    if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") said += update.content.text;
  });
  conn.onRequest("session/request_permission", (p: any) => ({ outcome: { outcome: "selected", optionId: p.options?.find((o: any) => /allow/i.test(o.kind))?.optionId ?? p.options?.[0]?.optionId } }));
  await conn.request("initialize", { protocolVersion: PROTOCOL_VERSION, info: { name: "live-compact", version: "0" }, capabilities: { _meta: { [Agents.capability]: {} } } });
  const sessionId = (await conn.request<{ sessionId: string }>("session/new", { cwd: project, mcpServers: [], _meta: { [Workflow.backend]: backend } })).sessionId;
  const session = hub.session(sessionId);
  const turn = async (text: string) => {
    said = "";
    await conn.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
    while (hub.session(sessionId).busy) await new Promise((r) => setTimeout(r, 200));
    return said;
  };

  const first = await turn("请记住这个暗号：蓝鲸-4711。现在只回复“好的”。");
  console.log(`turn 1: ${JSON.stringify(first.trim())}; used ${session.composerState().used} of ${session.composerState().size}`);
  assert.equal(session.rec.compact, true, "the first turn ends past the 10K limit: the next input is compacted first");
  const backendId = session.rec.backendSessionId;

  const second = await turn("我之前让你记住的暗号是什么？只回复暗号本身。");
  const rec = hub.session(sessionId).rec;
  const updates = hub.state.store.read(Paths.transcript(session.agentId, sessionId)).map((r: any) => r.update);
  const kinds = updates.flatMap((u: any) => u._meta?.[Boundaries.key]?.kind ?? []);
  console.log(`turn 2: ${JSON.stringify(second.trim())}; used ${hub.session(sessionId).composerState().used}; boundaries ${JSON.stringify(kinds)}`);
  console.log(log.filter((l) => /compact|recover|renew/i.test(l)).join("\n"));
  assert.ok(kinds.includes("compacted"), "the backend compacted the conversation");
  assert.ok(!kinds.includes("renewed"), "no new backend session with a handoff");
  assert.equal(rec.backendSessionId, backendId, "the same backend session");
  assert.ok(!updates.some((u: any) => JSON.stringify(u).includes("/compact")), "the command is not shown");
  assert.match(second, /蓝鲸-?4711/, "the model still knows what it was told before compaction");
  console.log(`live compaction ok (${backend})`);
  conn.close();
} finally {
  clearTimeout(timer);
  await hub.shutdown().catch(() => {});
  fs.rmSync(project, { recursive: true, force: true });
}
