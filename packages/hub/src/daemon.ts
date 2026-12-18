/**
 * The hub as a background process, started on demand by whichever client needs it first. One per project, as the
 * single writer of its streams and owner of its sockets: the OS's word, a lock on `.xsb3/run/hub.lock` (lock.ts) held for
 * as long as the process lives. `.xsb3/run/hub.json` says who holds it.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Hub } from "./hub.ts";
import { isLocked, lockFile } from "./lock.ts";
import { Paths, shipped } from "./paths.ts";
import { Connection, errorMessage, failure } from "@xsb/protocol";
import { now, withhold } from "./util.ts";

const BIN = path.join(shipped("bin"), "xsb-hub");

/** `owner`: the process the hub lives as long as (the desktop app), if one started it so. */
type HubInfo = { pid: number; startedAt: string; owner?: number };

/** Names the owner a hub is started for; the hub watches the pipe it is given on stdin and stops when it closes. */
const OWNER_ENV = "XSB_HUB_OWNER";

/** Private to the process that started this hub. Never served on the project's ACP socket. */
export type BackendEnvironment = (command: string, executable: string) => NodeJS.ProcessEnv | undefined;

/** How long a starting hub waits for the lock: long enough for one that was just told to stop to be gone. */
const CLAIM_WAIT_MS = 3000;

/** Whether a hub runs is whether the lock is held: a dead hub's pid may be another program's by now. */
export function readHubInfo(paths: Paths): HubInfo | null {
  try {
    return isLocked(paths.hubLock) ? JSON.parse(fs.readFileSync(paths.hubInfo, "utf8")) : null;
  } catch {
    return null; // a hub that holds the lock and has not said who it is yet: not there to be talked to
  }
}

/**
 * Tell the project's hub to stop; whether one was running. What it was in the middle of is settled, not replayed, on
 * the next start (`Kernel.restart`). `abandon` leaves a mark for the next hub to give it all up, however this one ends.
 */
export function stopHub(paths: Paths, abandon = false): boolean {
  const info = readHubInfo(paths);
  if (!info) return false;
  if (abandon) fs.writeFileSync(paths.abandonMark, "");
  process.kill(info.pid, "SIGTERM");
  return true;
}

/** Of two hubs started at once one fails here, before it touches the other's sockets or logs. Answers how to let go. */
function claim(paths: Paths): () => void {
  const unlock = lockFile(paths.hubLock, CLAIM_WAIT_MS);
  if (!unlock) throw new Error(`a hub is already running for ${paths.project}${fs.existsSync(paths.hubInfo) ? ` (${fs.readFileSync(paths.hubInfo, "utf8")})` : ""}`);
  const owner = Number(process.env[OWNER_ENV]) || undefined;
  const info: HubInfo = { pid: process.pid, startedAt: now(), ...(owner ? { owner } : {}) };
  fs.writeFileSync(paths.hubInfo, JSON.stringify(info));
  return () => {
    fs.rmSync(paths.hubInfo, { force: true });
    unlock();
  };
}

async function runHub(project: string, siblingRoots: string[]): Promise<void> {
  const paths = new Paths(project);
  // However this process was started, what it starts does not inherit what xSB withholds.
  withhold(process.env);
  if (!fs.existsSync(paths.dir)) throw new Error(`no ${paths.dir}: run "xsb init" first`);
  fs.mkdirSync(paths.run, { recursive: true });
  const release = claim(paths);

  const owner = process.env[OWNER_ENV] ? new Connection(process.stdin, process.stdout, "owner") : undefined;
  let hub: Hub;
  try {
    hub = new Hub(project, { siblingRoots, backendEnv: owner &&
      ((command, executable) => owner.request("backend/env", { command, executable })) });
    hub.state.onFailure = error => { void hub.storageFailed(error).finally(() => { release(); process.exit(1); }); };
    await hub.start();
  } catch (e) {
    release();
    throw e;
  }
  const stop = (): void => {
    void hub.shutdown().finally(() => {
      release();
      process.exit(0);
    });
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  // The owner's stdin pipe still closes when its process is gone, however it ends.
  if (owner) void owner.closed.then(stop);
  process.on("uncaughtException", (e) => hub.log(`uncaught: ${e.stack ?? e}`));
  process.on("unhandledRejection", (e) => hub.log(`unhandled: ${e instanceof Error ? e.stack : e}`));
}

function tryConnect(path: string): Promise<net.Socket | null> {
  return new Promise((resolve) => {
    const socket = net.connect(path);
    socket.once("connect", () => resolve(socket));
    socket.once("error", () => resolve(null));
  });
}

/**
 * A socket to the project's hub for a client to speak ACP on, starting the hub if there is none.
 *
 * `owned`: the hub lives as long as this process (the desktop app); a running hub that is not its own is stopped
 * first, so the app talks to a hub of its own code. `env`: what a hub started here and its agents get (its PATH finds
 * the agents' programs), less what xSB withholds. `siblingRoots`: other open folders claiming the same project id.
 */
export async function hubSocket(paths: Paths, owned = false, env: NodeJS.ProcessEnv = process.env, siblingRoots: string[] = [], backendEnv?: BackendEnvironment): Promise<net.Socket> {
  if (!fs.existsSync(paths.dir)) throw failure("not_a_project", { project: paths.project });
  const path = paths.socket("acp");
  if (owned) {
    const info = readHubInfo(paths);
    if (info && info.owner !== process.pid) {
      stopHub(paths);
      // It stops in its own time (its agents' processes first): wait for its lock, a little past its grace.
      for (let i = 0; i < 100 && isLocked(paths.hubLock); i++) await sleep(100);
    }
  }
  // A socket that answers is a hub that lives. One started here while another is starting loses the claim and goes away.
  let socket = await tryConnect(path);
  if (socket) return socket;

  spawnHub(paths, owned, env, siblingRoots, backendEnv);
  for (let i = 0; i < 100; i++) {
    await sleep(100);
    if ((socket = await tryConnect(path))) return socket;
  }
  throw failure("hub_not_started", { log: paths.hubLog });
}

function spawnHub(paths: Paths, owned: boolean, environment: NodeJS.ProcessEnv, siblingRoots: string[], backendEnv?: BackendEnvironment): void {
  fs.mkdirSync(paths.run, { recursive: true });
  const log = fs.openSync(paths.hubLog, "a");
  // A client that is an Electron app has Electron's binary as its execPath; this makes it run as Node. Node ignores it.
  const env = { ...withhold({ ...environment }), ELECTRON_RUN_AS_NODE: "1", [OWNER_ENV]: owned ? String(process.pid) : undefined };
  // An owned hub asks for just the selected launcher's environment at spawn time.
  // Its private stdio pipes stay out of the log, as do the replies (which may include a key).
  const child = spawn(process.execPath, [BIN, paths.project, ...siblingRoots], { detached: true, stdio: [owned ? "pipe" : "ignore", owned ? "pipe" : log, log], env });
  child.unref();
  if (owned) {
    new Connection(child.stdout!, child.stdin!, "hub owner")
      .onRequest("backend/env", ({ command, executable }) => backendEnv?.(command, executable));
    for (const stream of [child.stdin, child.stdout]) (stream as net.Socket).unref?.();
  }
  fs.closeSync(log);
}

/** Entry point of `bin/xsb-hub <project dir>`. */
export async function main(argv: string[]): Promise<void> {
  try {
    if (!argv[0]) throw new Error("usage: xsb-hub <project dir>");
    await runHub(argv[0], argv.slice(1));
  } catch (e) {
    process.stderr.write(`${now()} xsb-hub: ${errorMessage(e)}\n`);
    process.exit(1);
  }
}
