/**
 * A session's conversation as its stream records it. The backend's updates are kept as it sent them (`acp.update`);
 * what the hub says in the conversation is its own events, shown as the update `updateOf` makes of each. Images and
 * other inline media go to blobs before they are written (`stash`), and come back when read (`unstash`).
 *
 * What a model is told of the conversation (a handoff, a task's record) reads the `transcript` view: the records since
 * the context was last cleared, kept small. What lies before a `cleared` boundary is the user's to keep, not the
 * model's to be given.
 */
import { Accepted, Boundaries, ConversationEvent, DeliveredAs, Discarded, InsertionTrace, MessageDelivery, OriginExt, Question, RunExt, TurnFailure, userVisibleUpdate } from "@xsb/protocol";
import type { BackendRun, Boundary, ContentBlock, OriginMeta, SessionUpdate } from "@xsb/protocol";
import type { Blobs, Event, Projector } from "@xsb/store";

/** Where a stashed block's content is, in its `_meta`. */
const BLOB = "dev.xsb/blob";
const MEDIA = new Set(["image", "audio"]);

/** `value` with the data of every image and audio block in blobs; the same object when it has none. */
export function stash<T>(value: T, blobs: Blobs): T {
  if (Array.isArray(value)) {
    const out = value.map(item => stash(item, blobs));
    return out.some((item, i) => item !== value[i]) ? out as T : value;
  }
  if (!value || typeof value !== "object") return value;
  const block = value as Record<string, any>;
  if (MEDIA.has(block.type) && typeof block.data === "string" && block.data) {
    return { ...block, data: "", _meta: { ...block._meta, [BLOB]: blobs.put(block.data) } } as T;
  }
  let out: Record<string, any> | undefined;
  for (const [key, item] of Object.entries(block)) {
    const next = stash(item, blobs);
    if (next !== item) (out ??= { ...block })[key] = next;
  }
  return (out ?? value) as T;
}

/** `value` with what `stash` put in blobs back in place. */
export function unstash<T>(value: T, blobs: Blobs): T {
  if (Array.isArray(value)) {
    const out = value.map(item => unstash(item, blobs));
    return out.some((item, i) => item !== value[i]) ? out as T : value;
  }
  if (!value || typeof value !== "object") return value;
  const block = value as Record<string, any>;
  const sha = block._meta?.[BLOB];
  if (typeof sha === "string") {
    const { [BLOB]: _, ...meta } = block._meta;
    const { _meta: __, ...rest } = block;
    return { ...rest, data: blobs.get(sha)?.toString("utf8") ?? "", ...(Object.keys(meta).length ? { _meta: meta } : {}) } as T;
  }
  let out: Record<string, any> | undefined;
  for (const [key, item] of Object.entries(block)) {
    const next = unstash(item, blobs);
    if (next !== item) (out ??= { ...block })[key] = next;
  }
  return (out ?? value) as T;
}

const info = (meta: Record<string, unknown>): SessionUpdate => ({ sessionUpdate: "session_info_update", _meta: meta }) as SessionUpdate;

/** What clients are shown of an event, if anything: the backend's update, or the hub's in the same form. */
export function updateOf({ type, data }: Event): SessionUpdate | undefined {
  const d = data as any;
  if (!d || typeof d !== "object") return;
  switch (type) {
    case "acp.update": return d.update;
    case "xsb.input.accepted": return info({ [Accepted.key]: { messageId: d.messageId, origin: d.origin, content: d.content } });
    case "xsb.input.delivery": return info({ [MessageDelivery.key]: d });
    case "xsb.input.inserted": return { sessionUpdate: "user_message_chunk", content: d.content, messageId: d.messageId, _meta: { [OriginExt.key]: d.origin,
      ...(d.trace ? { [InsertionTrace.key]: { phase: "linked", ...d.trace } } : {}), ...(d.deliveredAs ? { [DeliveredAs.key]: d.deliveredAs } : {}) } } as SessionUpdate;
    case "xsb.input.observed": return info({ [InsertionTrace.key]: { phase: "observed", backendSessionId: d.backendSessionId, nativeMessageId: d.nativeMessageId } });
    case "xsb.input.discarded": return info({ [Discarded.key]: d });
    case "xsb.form.opened":
    case "xsb.form.closed": return info({ [Question.key]: d.question });
    case "xsb.entry.published": return info({ [ConversationEvent.key]: d.entry });
    case "xsb.context.boundary": return info({ [Boundaries.key]: d.boundary });
    case "xsb.turn.failed": return info({ [TurnFailure.key]: d });
    case "xsb.run.started":
    case "xsb.run.claimed":
    case "xsb.run.interrupted":
    case "xsb.run.ended": return info({ [RunExt.key]: d.run });
    case "xsb.plan.dropped": return { sessionUpdate: "plan_removed", planId: d.planId } as SessionUpdate;
  }
}

const boundaryOf = (update: any): Boundary | undefined =>
  update?.sessionUpdate === "session_info_update" ? (update._meta?.[Boundaries.key] as Boundary | undefined) : undefined;

/** A message of the conversation, as the archive's clock counts them: renaming or changing settings is none. */
export function isMessage(update: SessionUpdate): boolean {
  const visible = userVisibleUpdate(update);
  if (!visible) return false;
  return ["user_message", "user_message_chunk", "agent_message", "agent_message_chunk"].includes(visible.sessionUpdate) ||
    !!visible._meta?.[Accepted.key] || !!visible._meta?.[ConversationEvent.key] || !!visible._meta?.[Question.key];
}

type TranscriptRecord = { ts: string; update: any };

const said = (content: ContentBlock | undefined): string =>
  !content ? "" : content.type === "text" ? (content.text ?? "") : `[${content.type}]`;

const pick = (meta: Record<string, unknown> | undefined, keys: string[]): Record<string, unknown> =>
  Object.fromEntries(keys.flatMap(key => meta?.[key] !== undefined ? [[key, meta[key]]] : []));

/** Of an update, what a handoff or a task record reads, as JSON keeps it: a view must read the same from a snapshot. */
function slim(update: any): any {
  const kept = keep(update);
  return kept && JSON.parse(JSON.stringify(kept));
}

/** Who said what, tool titles, boundaries and insertion traces. */
function keep(update: any): any {
  switch (update?.sessionUpdate) {
    case "user_message_chunk":
      return { sessionUpdate: update.sessionUpdate, messageId: update.messageId, content: { type: update.content?.type, text: said(update.content) },
        _meta: pick(update._meta, [OriginExt.key, InsertionTrace.key]) };
    case "agent_message_chunk":
    case "agent_message": {
      const text = update.sessionUpdate === "agent_message" ? (update.content ?? []).map(said).join("") : update.content?.type === "text" ? update.content.text ?? "" : "";
      return { sessionUpdate: "agent_message_chunk", messageId: update.messageId, content: { type: "text", text }, _meta: pick(update._meta, [RunExt.key]) };
    }
    case "tool_call":
    case "tool_call_update":
      return { sessionUpdate: update.sessionUpdate, toolCallId: update.toolCallId, title: update.title, status: update.status, _meta: pick(update._meta, [RunExt.key]) };
    case "session_info_update": {
      if (update._meta?.[ConversationEvent.key] !== undefined) return;
      const meta = pick(update._meta, [Boundaries.key, InsertionTrace.key]);
      return Object.keys(meta).length ? { sessionUpdate: update.sessionUpdate, _meta: meta } : undefined;
    }
  }
}

const sameRun = (a: any, b: any): boolean => JSON.stringify(a?._meta?.[RunExt.key] ?? null) === JSON.stringify(b?._meta?.[RunExt.key] ?? null);

/**
 * The records since the context was last cleared, as a handoff or a task record reads them. Consecutive pieces of one
 * message are one record: they tell the same as they did apart.
 */
export const TRANSCRIPT: Projector<{ records: TranscriptRecord[] }> = {
  name: "transcript",
  version: 1,
  types: ["acp.update", "xsb.input.inserted", "xsb.input.observed", "xsb.context.boundary"],
  init: () => ({ records: [] }),
  apply(state, event, at) {
    const update = slim(updateOf(event));
    if (!update) return;
    if (boundaryOf(update)?.kind === "cleared") state.records = [];
    const last = state.records.at(-1)?.update;
    if (update.sessionUpdate === "agent_message_chunk" && last?.sessionUpdate === "agent_message_chunk" &&
        String(last.messageId ?? "") === String(update.messageId ?? "") && sameRun(last, update)) {
      last.content.text += update.content.text;
      return;
    }
    state.records.push({ ts: at.ts, update });
  },
};

/** One turn as a handoff tells it. `run`: output no turn owned. */
export type PastTurn = { at: string; inputs: { text: string }[]; tools: string[]; reply: string; run?: BackendRun };

function insertionKey(update: any): string | undefined {
  const trace = update?._meta?.[InsertionTrace.key];
  return trace?.backendSessionId && trace?.nativeMessageId ? JSON.stringify([trace.backendSessionId, trace.nativeMessageId]) : undefined;
}
/** Inputs moved to where the backend observed their insertion, when it did so before they were recorded. */
function insertionOrder(records: TranscriptRecord[]): TranscriptRecord[] {
  const inputs = new Map<string, TranscriptRecord[]>(), first = new Map<string, number>(), observed = new Map<string, number>();
  records.forEach((record, index) => {
    const id = insertionKey(record.update); if (!id) return;
    if (record.update.sessionUpdate === "user_message_chunk") {
      const list = inputs.get(id) ?? []; list.push(record); inputs.set(id, list);
      if (!first.has(id)) first.set(id, index);
    } else if (record.update._meta[InsertionTrace.key].phase === "observed" && !observed.has(id)) observed.set(id, index);
  });
  const move = new Set([...first].filter(([id, index]) => (observed.get(id) ?? Infinity) < index).map(([id]) => id));
  const ordered: TranscriptRecord[] = [], emitted = new Set<string>();
  for (const record of records) {
    const id = insertionKey(record.update);
    if (id && move.has(id)) {
      if (record.update.sessionUpdate === "user_message_chunk") continue;
      if (!emitted.has(id) && record.update._meta[InsertionTrace.key].phase === "observed") {
        ordered.push(...inputs.get(id)!.map(input => ({ ...input, ts: record.ts }))); emitted.add(id);
      }
    }
    ordered.push(record);
  }
  return ordered;
}

/** The records from the end back to the first that `until` takes, oldest first, inputs where the backend took them in. */
function readBack(records: TranscriptRecord[], until: (update: any) => boolean): TranscriptRecord[] {
  let start = 0;
  for (let i = records.length - 1; i >= 0; i--) if (until(records[i].update)) { start = i; break; }
  return insertionOrder(records.slice(start));
}

type Entry =
  | { kind: "input"; id: string; text: string }
  | { kind: "said"; id: string; text: string }
  | { kind: "tool"; id: string; title: string; status: string };
type Turn = { at: string; entries: Entry[]; run?: BackendRun };

const OUTPUT = new Set(["agent_message_chunk", "agent_message", "tool_call", "tool_call_update"]);

/**
 * The turns of some records. A turn begins with input that is not steered into a running one, or with output of a run
 * no turn owns; what comes before the first is a turn without input. A tool is one entry per turn however many updates
 * report it, and the chunks of one message are one entry until something else comes between them.
 */
function turnsOf(records: TranscriptRecord[]): Turn[] {
  const turns: Turn[] = [];
  let tools = new Map<string, Extract<Entry, { kind: "tool" }>>();
  const open = (at: string, run?: BackendRun): Turn => {
    turns.push({ at, entries: [], ...(run && { run }) });
    tools = new Map();
    return turns.at(-1)!;
  };
  for (const { ts, update } of records) {
    const run = update?._meta?.[RunExt.key] as BackendRun | undefined;
    if (run?.turnId === null && OUTPUT.has(update.sessionUpdate) && turns.at(-1)?.run?.id !== run.id) open(ts, { id: run.id, turnId: null });
    const turn = turns.at(-1), last = turn?.entries.at(-1);
    switch (update?.sessionUpdate) {
      case "user_message_chunk": {
        const origin: OriginMeta = update._meta[OriginExt.key] ?? { kind: "user" };
        const id = String(update.messageId), piece = said(update.content);
        if (last?.kind === "input" && last.id === id) last.text += `\n${piece}`;
        else ((origin.steered && turn && !turn.run) ? turn : open(ts)).entries.push({ kind: "input", id, text: piece });
        break;
      }
      case "agent_message_chunk": {
        const piece = update.content?.text ?? "";
        const id = String(update.messageId ?? "");
        if (last?.kind === "said" && last.id === id) last.text += piece;
        else if (piece) (turn ?? open(ts)).entries.push({ kind: "said", id, text: piece });
        break;
      }
      case "tool_call":
      case "tool_call_update": {
        const id = String(update.toolCallId ?? "");
        let entry = tools.get(id);
        if (!entry) {
          entry = { kind: "tool", id, title: "", status: "" };
          (turn ?? open(ts)).entries.push(entry);
          tools.set(id, entry);
        }
        if (update.title) entry.title = String(update.title);
        if (update.status) entry.status = String(update.status);
        break;
      }
    }
  }
  return turns;
}

/** The turns since the context was last cleared (with `stopAtRenewal`, since the last handoff), oldest first. */
export function turnsSinceCleared(records: TranscriptRecord[], stopAtRenewal = false): PastTurn[] {
  const since = readBack(records, (update) => {
    const boundary = boundaryOf(update);
    return boundary?.kind === "cleared" || boundary?.kind === "not_restored" || (stopAtRenewal && !!boundary?.handoff);
  });
  return turnsOf(since).flatMap(({ at, entries, run }) => {
    const inputs = entries.flatMap((e) => e.kind === "input" ? [{ text: e.text }] : []);
    if (!inputs.length && !run) return [];
    return [{
      at, inputs,
      tools: entries.flatMap((e) => e.kind === "tool" && e.title ? [e.title] : []),
      reply: entries.findLast((e) => e.kind === "said")?.text ?? "",
      ...(run && { run }),
    }];
  });
}

/** Characters: a task record before its messages are shortened, a shortened message. */
const RECORD_LIMIT = 12_000, SHORT = 300;

/**
 * The record of a task's work since its input got into the conversation: what the agent and the user said in full,
 * tool calls a line each; thoughts, tool results and unowned output are left out. Past `limit`, messages but the last
 * are shortened, then tool calls left out, then only the end kept.
 */
export function taskRecord(records: TranscriptRecord[], taskId: string, limit = RECORD_LIMIT): string {
  const isTaskInput = (update: any): boolean => {
    const origin = update?._meta?.[OriginExt.key] as OriginMeta | undefined;
    return update?.sessionUpdate === "user_message_chunk" && origin?.taskId === taskId && origin.role === "task";
  };
  // The task's input may be recorded after output it produced: read back to its insertion trace, not only its record.
  const observed = new Set<string>();
  let insertion: string | undefined;
  const since = readBack(records, (update) => {
    if (boundaryOf(update)?.kind === "cleared") return true;
    const key = insertionKey(update);
    if (key && update?._meta?.[InsertionTrace.key]?.phase === "observed") {
      observed.add(key);
      if (key === insertion) return true;
    }
    if (!isTaskInput(update)) return false;
    if (!key || observed.has(key)) return true;
    insertion ??= key;
    return false;
  });
  const start = since.findLastIndex((record) => isTaskInput(record.update));
  const entries = turnsOf(since.slice(start + 1)).flatMap((turn) => turn.run ? [] : turn.entries);

  const lastSaid = entries.findLast((e) => e.kind === "said");
  if (entries.length === 1 && lastSaid) return lastSaid.text.trim();
  const line = (e: Entry, shorten: boolean, withTools: boolean): string | undefined => {
    switch (e.kind) {
      case "said": {
        const text = e.text.trim();
        return shorten && e !== lastSaid && text.length > SHORT ? `${text.slice(0, SHORT)}…` : text;
      }
      case "input":
        return `[the user] ${e.text.trim()}`;
      case "tool":
        return withTools ? `[tool] ${e.title || "(untitled)"}${e.status ? `: ${e.status}` : ""}` : undefined;
    }
  };
  const render = (shorten: boolean, withTools: boolean): string => entries.map((e) => line(e, shorten, withTools)).filter((l) => l).join("\n");
  for (const [shorten, withTools] of [[false, true], [true, true], [true, false]] as const) {
    const text = render(shorten, withTools);
    if (text.length <= limit) return text;
  }
  return `…${render(true, false).slice(-limit)}`;
}
