/**
 * The sessions' hook points: their lifecycle (immutable `LifecycleEvent`s) and their backends' ACP traffic.
 * Observations never grant execution authority. With the kernel's points they make `HubHooks` (docs/HUB-LIFECYCLE-HOOKS.md).
 */
import type { BackendRun, ExecutionSource, SessionUpdate, StopReason } from "@xsb/protocol";
import type { Hooks } from "./hooks.ts";
import type { KernelDecide, KernelObserve } from "./kernel.ts";
import { newId, now } from "./util.ts";

export type LifecycleEvent = { eventId: string; ts: string; source: ExecutionSource; data: Record<string, unknown> };
export type LifecyclePoint = "session.opened" | "session.bound" | "session.closed" | "session.unbound" | "session.background_changed" | "turn.started" | "turn.ended" | "step.started" | "step.ended";

export type SessionDecide = {
  /** Policy for backend execution with no turn owner; observing it never creates a turn or task. */
  "acp.pre_unowned_run": { agentId: string; sessionId: string; run: BackendRun; action: "show" | "stop" };
};

type At = { agentId: string; sessionId: string };
export type SessionObserve = Record<LifecyclePoint, LifecycleEvent> & {
  "acp.session_update": At & { source: ExecutionSource; update: SessionUpdate };
  /** Also emitted when an insertion receipt claims an already-running, unowned execution. */
  "acp.run_started": At & { run: BackendRun };
  "acp.run_ended": At & { run: BackendRun; stopReason: StopReason; origin?: unknown };
  /** The session's current turn, or whether it accepts tools, may have changed. */
  "acp.turn_changed": At;
  /** The backend session was replaced, or cleared: what the model held is gone. */
  "acp.session_renewed": At;
};

export type HubHooks = Hooks<KernelDecide & SessionDecide, KernelObserve & SessionObserve>;

function freeze<T>(value: T): T {
  if (value && typeof value === "object") { for (const item of Object.values(value)) freeze(item); Object.freeze(value); }
  return value;
}

export class Lifecycle {
  private hooks: HubHooks;
  constructor(hooks: HubHooks) { this.hooks = hooks; }
  emit(point: LifecyclePoint, source: ExecutionSource, data: Record<string, unknown> = {}): void {
    this.hooks.emit(point, freeze(structuredClone({ eventId: newId("evt"), ts: now(), source, data })));
  }
  step(source: ExecutionSource, stepId: string, data: Record<string, unknown> = {}): { source: ExecutionSource; end(data?: Record<string, unknown>): void } {
    const captured = freeze(structuredClone({ ...source, stepId }));
    this.emit("step.started", captured, data);
    let ended = false;
    return { source: captured, end: (result = {}) => { if (!ended) { ended = true; this.emit("step.ended", captured, result); } } };
  }
}
