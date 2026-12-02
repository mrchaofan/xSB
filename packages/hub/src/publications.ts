import { createHash } from "node:crypto";
import { ConversationEvent, conversationEntry, PluginPublication, RpcError } from "@xsb/protocol";
import type { Connection } from "@xsb/protocol";
import type { Hub } from "./hub.ts";
import type { LiveSession } from "./session.ts";
import type { Fold } from "./transcript.ts";

/** Resolved by the host from a publisher credential; session is the destination conversation. */
export type Publisher = { session: LiveSession; pluginId: string };

const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
/** The transcript is the receipt: the digest of what each publication published, by session and publication id. */
const PUBLISHED: Fold<Map<string, string>> = {
  init: () => new Map(),
  step(index, { update }) {
    const entry = update && conversationEntry(update, update._meta?.[ConversationEvent.key]?.sessionId);
    if (entry?.id.startsWith("publication_")) index.set(`${entry.sessionId} ${entry.id}`, digest(entry.markdown));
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
    const contentHash = digest(params.markdown);
    const prior = session.transcript.fold(PUBLISHED).get(`${session.id} ${id}`);
    if (prior !== undefined) {
      if (prior !== contentHash) throw RpcError.invalidParams("This publication key already identifies different Markdown");
      return { id };
    }
    session.feed.appendConversationEntry(id, { kind: "plugin", id: pluginId, label: pluginId }, params.markdown);
    return { id };
  });
}
