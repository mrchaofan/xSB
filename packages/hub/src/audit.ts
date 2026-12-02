/** The hub's events (`POINTS`), vetoes and dead letters, appended to `run/audit.jsonl`: a record for people, never read back. */
import fs from "node:fs";
import type { HookReports } from "./hooks.ts";
import type { HubHooks, SessionObserve } from "./lifecycle.ts";
import type { KernelObserve } from "./kernel.ts";
import { now } from "./util.ts";

/** The life of tasks, messages and turns, and context renewals; the session streams keep the backends' updates. */
const POINTS: (keyof (KernelObserve & SessionObserve))[] = ["task.created", "task.started", "task.ended", "message.ledger", "turn.ended", "acp.session_renewed"];

const append = (file: string, record: object): void => fs.appendFileSync(file, JSON.stringify(record) + "\n");

export function auditReports(file: string, log: (line: string) => void): HookReports {
  return {
    log,
    vetoed: (point, payload, veto) => append(file, { ts: now(), point, veto: veto.veto, payload }),
    deadLetter: (point, event, error) => append(file, { ts: now(), point, deadLetter: true, error: String(error), event }),
  };
}

export function auditHook(hooks: HubHooks, file: string): void {
  for (const point of POINTS) hooks.on(point, (event) => append(file, { ts: now(), point, event }));
}
