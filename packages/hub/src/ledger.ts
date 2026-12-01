/** ACP insertion evidence only. Output, completion and context renewal never prove model receipt or revoke it. */
import type { Kernel } from "./kernel.ts";

export function ledgerHook(kernel: Kernel): void {
  /** Session -> inputs inserted in its running turn and not yet followed by anything. */
  const inserted = new Map<string, Set<string>>();

  kernel.hooks.on("message.insertion_receipt", ({ messageId, about, inserted: inThere, outcome }) => {
    if (!inThere) return kernel.mark(messageId, outcome === "unknown" ? "insertion_uncertain" : "discarded_unseen", about);
    kernel.mark(messageId, "inserted", about);
    const ids = inserted.get(about.sessionId) ?? new Set<string>();
    inserted.set(about.sessionId, ids.add(messageId));
  });
  kernel.hooks.on("acp.turn_ended", ({ sessionId, stopReason, failed }) => {
    if (failed || stopReason === "cancelled") for (const id of inserted.get(sessionId) ?? []) kernel.mark(id, "inserted_unprocessed");
    inserted.delete(sessionId);
  });
}
