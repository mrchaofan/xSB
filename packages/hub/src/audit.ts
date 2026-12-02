/** The hub's events (`POINTS`), vetoes and dead letters, appended to `.xsb2/audit.jsonl`: a record for people, never read back. */
import type { Store } from "@xsb/store";
import type { HookReports } from "./hooks.ts";
import type { HubHooks, SessionObserve } from "./lifecycle.ts";
import type { KernelObserve } from "./kernel.ts";
import { now } from "./util.ts";

const FILE = "audit.jsonl";

/** The life of tasks, messages and turns, and context renewals; the transcripts keep the backends' updates. */
const POINTS: (keyof (KernelObserve & SessionObserve))[] = ["task.created", "task.started", "task.ended", "message.ledger", "turn.ended", "acp.session_renewed"];

export function auditReports(store: Store, log: (line: string) => void): HookReports {
  return {
    log,
    vetoed: (point, payload, veto) => store.append(FILE, { ts: now(), point, veto: veto.veto, payload }, false),
    deadLetter: (point, event, error) => store.append(FILE, { ts: now(), point, deadLetter: true, error: String(error), event }, false),
  };
}

export function auditHook(hooks: HubHooks, store: Store): void {
  for (const point of POINTS) hooks.on(point, (event) => store.append(FILE, { ts: now(), point, event }, false));
}
