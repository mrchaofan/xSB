import { createHash } from "node:crypto";
import { PluginPublication, RpcError } from "@xsb/protocol";
import type { Connection } from "@xsb/protocol";
import type { Projector } from "@xsb/store";
import type { Hub } from "./hub.ts";
import type { LiveSession } from "./session.ts";

/** Resolved by the host from a publisher credential; session is the destination conversation. */
export type Publisher = { session: LiveSession; pluginId: string };

const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
/** The session's stream is the receipt: the digest of what each publication published, by publication id. */
export const PUBLICATIONS: Projector<{ published: Record<string, string> }> = {
  name: "publications",
  version: 1,
  types: ["xsb.entry.published"],
  init: () => ({ published: {} }),
  apply({ published }, { data }) {
    const entry = (data as { entry?: { id?: unknown; markdown?: unknown } } | undefined)?.entry;
    if (typeof entry?.id === "string" && entry.id.startsWith("publication_") && typeof entry.markdown === "string") published[entry.id] = digest(entry.markdown);
  },
};

/** This operation accepts display text. Its credential grants neither ACP nor runtime lifecycle operations. */
export function servePublications(hub: Hub, conn: Connection, lookup: (token: string) => Publisher | undefined): void {
  conn.onRequest(PluginPublication.publish, params => {
    const owner = typeof params?.token === "string" && lookup(params.token);
    if (!owner || hub.stopping) throw RpcError.invalidParams("Unknown or revoked publication credential");
    if (typeof params.markdown !== "string" || !params.markdown.trim() ||
        typeof params.idempotencyKey !== "string" || !params.idempotencyKey.trim() ||
        Object.keys(params).some(key => !["token", "idempotencyKey", "markdown"].includes(key))) {
      throw RpcError.invalidParams("Expected a publication credential, an idempotencyKey and Markdown text");
    }
    const { session, pluginId } = owner;
    const id = "publication_" + digest(JSON.stringify([session.id, pluginId, params.idempotencyKey]));
    const prior = hub.state.view(session.stream, PUBLICATIONS).published[id];
    if (prior === undefined) session.feed.appendConversationEntry(id, { kind: "plugin", id: pluginId, label: pluginId }, params.markdown);
    else if (prior !== digest(params.markdown)) throw RpcError.invalidParams("This publication key already identifies different Markdown");
    return { id };
  });
}
