import path from "node:path";
import { Discarded, History, OriginExt, RpcError, fileChanges, fileEditInput, fileEditPath, historyTurn, userVisibleUpdate } from "@xsb/protocol";
import type { ContentBlock, FileChange, HistoryImage, OriginMeta, SessionUpdate } from "@xsb/protocol";
import type { Hub } from "./hub.ts";
import type { LiveSession } from "./session.ts";
import type { Fold, Transcript } from "./transcript.ts";

/** Codex image generation can report a local savedPath alongside its inline image or file id. */
function savedOutput(output: unknown): string | undefined {
  if (!output || typeof output !== "object" || !("status" in output) || typeof output.status !== "string" ||
      !("result" in output || "fileId" in output) || !("savedPath" in output)) return;
  const path = output.savedPath;
  return typeof path === "string" && path.trim() && !path.includes("\0") ? path : undefined;
}

/** Only transcript content the desktop displays crosses its history connection. */
export function historyUpdate(raw: SessionUpdate, sessionId: string, offset: number): SessionUpdate | undefined {
  const update = userVisibleUpdate(raw);
  if (!update) return;
  const block = (content: ContentBlock, index: number): ContentBlock => content.type === "image"
    ? { type: "image", mimeType: content.mimeType, data: "", ...(content.annotations && { annotations: content.annotations }), _meta: { [History.imageKey]: { sessionId, offset, index } } }
    : content;
  if (update.sessionUpdate === "user_message_chunk" || update.sessionUpdate === "agent_message_chunk") {
    return { ...update, content: block(update.content, -1) };
  }
  if (update.sessionUpdate === "session_info_update") {
    const discarded = update._meta?.[Discarded.key] as Discarded | undefined;
    if (!discarded) return update;
    const original = (raw._meta![Discarded.key] as Discarded).content;
    return { ...update, _meta: { ...update._meta, [Discarded.key]: { ...discarded,
      content: discarded.content.map((b, index) => b.type === "image" ? block(b, original === discarded.content ? index : original.indexOf(b)) : b) } } };
  }
  if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
    const { sessionUpdate, toolCallId, title, name, kind, status, locations, _meta } = update;
    const view: SessionUpdate = { sessionUpdate, toolCallId, title, name, kind, status, locations, _meta };
    if (update.rawInput !== undefined) view.rawInput = fileEditInput(update.rawInput) ?? null;
    if (update.rawOutput !== undefined) {
      const savedPath = savedOutput(update.rawOutput);
      view.rawOutput = savedPath ? { savedPath } : null;
    }
    if (update.content !== undefined) {
      const changes = fileChanges(update.content);
      const terminals = Array.isArray(update.content)
        ? update.content.filter(b => b?.type === "terminal" && typeof b.terminalId === "string")
        : [];
      view.content = update.content === null ? null : [...terminals, ...(changes.length ? [{ type: "diff", changes }] : [])];
    }
    return view;
  }
  // Shown live; history pages leave them out (historyPage).
  if (update.sessionUpdate === "plan_update" || update.sessionUpdate === "plan_removed") return update;
  if (update.sessionUpdate === "state_update" || update.sessionUpdate === "agent_thought_chunk") {
    return update.sessionUpdate === "agent_thought_chunk" ? { sessionUpdate: update.sessionUpdate, _meta: update._meta } : update;
  }
}

type FileCall = {
  status?: string | null;
  name?: string | null;
  input?: ReturnType<typeof fileEditInput> | null;
  changes?: FileChange[];
  savedPath?: string | null;
  completedAt?: { ts: string; order: number };
};

/** File metadata of each tool call, never text, terminal output or inline image data. The transcript stays authoritative. */
const FILE_CALLS: Fold<Map<string, FileCall>> = {
  init: () => new Map(),
  step(calls, record, offset) {
    const u = record.update;
    if ((u?.sessionUpdate !== "tool_call" && u?.sessionUpdate !== "tool_call_update") || typeof u.toolCallId !== "string") return;
    const call = calls.get(u.toolCallId) ?? {};
    if (u.status !== undefined && u.status !== call.status) {
      call.status = u.status;
      call.completedAt = u.status === "completed" ? { ts: record.ts ?? "", order: record.toolOrder ?? offset } : undefined;
    }
    if (u.name !== undefined) call.name = u.name;
    if (u.rawInput !== undefined) call.input = fileEditInput(u.rawInput) ?? null;
    if (u.content !== undefined) call.changes = fileChanges(u.content);
    if (u.rawOutput !== undefined) call.savedPath = savedOutput(u.rawOutput) ?? null;
    calls.set(u.toolCallId, call);
  },
};

/** The files a conversation's completed tool calls left in its workspace, in the order they were last written. */
export function historyFiles(hub: Hub, session: LiveSession): { files: { path: string }[] } {
  const completed = [...session.transcript.fold(FILE_CALLS).values()].flatMap((call) => {
    const savedPath = call.savedPath ?? (call.changes?.length ? undefined : fileEditPath(call.name, call.input));
    return call.completedAt && (call.changes?.length || savedPath) ? [{ ...call.completedAt, changes: call.changes, savedPath }] : [];
  }).sort((a, b) => a.ts.localeCompare(b.ts) || a.order - b.order);
  const workspace = hub.agent(session.agentId).workspace;
  const resolve = (target: string) => hub.paths.resolveStored(path.resolve(workspace, target));
  const files = new Set<string>();
  for (const { changes, savedPath } of completed) {
    for (const change of changes ?? []) {
      if (change.operation === "move") files.delete(resolve(change.oldPath));
      if (change.operation === "delete") files.delete(resolve(change.path));
      else files.add(resolve(change.path));
    }
    if (savedPath) files.add(resolve(savedPath));
  }
  return { files: [...files].map((file) => ({ path: file })) };
}

/** Page by logical turns. An owned run can start and produce output before its input receipt arrives. */
export function historyPage(transcript: Transcript, sessionId: string, before?: number, turns = 10) {
  const reversed: SessionUpdate[] = [];
  const owners = new Set<string>();
  const turnsWithEntries = new Set<string>();
  let first: { offset: number; length: number } | undefined;
  for (const { offset, record } of transcript.backward(before)) {
    const update = historyUpdate(record.update, sessionId, offset);
    // Plans that have been replaced since are no history: a page's caller gets the current ones (`HistoryPage.plans`).
    if (!update || update.sessionUpdate === "plan_update" || update.sessionUpdate === "plan_removed") continue;
    const input = update.sessionUpdate === "user_message_chunk";
    const origin = input ? update._meta?.[OriginExt.key] as OriginMeta | undefined : undefined;
    const turn = historyTurn(update);
    // Old transcripts only marked steered inputs. All blocks of an opening message share one key.
    const owner = turn ? `turn:${turn.id}` : input && !origin?.steered ? `input:${update.messageId}` : undefined;
    if (turn?.record === "entry") turnsWithEntries.add(turn.id);
    // A turn whose input was model-only can still have visible output. Empty runs don't fill a page.
    const runStarted = turn?.record === "run" && turnsWithEntries.has(turn.id);
    if (owner && (input || turn?.record === "turn" || runStarted) && !owners.has(owner)) {
      if (owners.size >= turns && first) {
        return { updates: reversed.slice(0, first.length).reverse(), cursor: first.offset };
      }
      owners.add(owner);
    }
    reversed.push(update);
    // Hold intervening records until their side of the boundary is known. This keeps queued acceptance
    // and unrelated tool updates in chronological order, even with several runs or inputs per turn.
    if (owner && owners.has(owner)) first = { offset, length: reversed.length };
  }
  return { updates: reversed.reverse(), cursor: null };
}

export function historyImage(transcript: Transcript, ref: HistoryImage): ContentBlock {
  if (!Number.isSafeInteger(ref.offset) || ref.offset < 0 || !Number.isSafeInteger(ref.index) || ref.index < -1) throw RpcError.invalidParams("invalid image reference");
  const update = transcript.at(ref.offset)?.update;
  const view = update && userVisibleUpdate(update);
  const original = update?._meta?.[Discarded.key] as Discarded | undefined;
  const discarded = view?._meta?.[Discarded.key] as Discarded | undefined;
  const content = ref.index === -1 ? view?.content : original?.content[ref.index];
  if (ref.index !== -1 && (!content || !discarded?.content.includes(content))) throw RpcError.notFound("history image");
  if (content?.type !== "image" || typeof content.data !== "string") throw RpcError.notFound("history image");
  return content;
}
