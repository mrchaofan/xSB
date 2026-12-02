/**
 * The sessions' points: their lifecycle (immutable `LifecycleEvent`s) and their backends' ACP traffic. Observations
 * are nonblocking; causality never grants execution authority. With the kernel's points they make `HubHooks`: one
 * engine, one audit (docs/HUB-LIFECYCLE-HOOKS.md).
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
  /** What the session's tool context says may have changed: its current turn, or whether that turn accepts tools. */
  "acp.turn_changed": At;
  /** The backend session was replaced, or cleared: what the model held is gone. */
  "acp.session_renewed": At;
};

/** Every point of the hub: the kernel's and the sessions'. */
export type HubHooks = Hooks<KernelDecide & SessionDecide, KernelObserve & SessionObserve>;

function freeze<T>(value: T): T {
  if (value && typeof value === "object") { for (const item of Object.values(value)) freeze(item); Object.freeze(value); }
  return value;
}
export class Lifecycle {
  private hooks: HubHooks;
  constructor(hooks: HubHooks) { this.hooks = hooks; }
  emit(point: LifecyclePoint, source: ExecutionSource, data: Record<string, unknown> = {}): void {
    const event = freeze(structuredClone({ eventId: newId("evt"), ts: now(), source, data }));
    this.hooks.emit(point, event);
  }
  step(source: ExecutionSource, stepId: string, data: Record<string, unknown> = {}): { source: ExecutionSource; end(data?: Record<string, unknown>): void } {
    const captured = freeze(structuredClone({ ...source, stepId }));
    this.emit("step.started", captured, data);
    let ended = false;
    return { source: captured, end: (result = {}) => { if (!ended) { ended = true; this.emit("step.ended", captured, result); } } };
  }
}
