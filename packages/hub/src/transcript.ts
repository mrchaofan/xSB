/**
 * A session's transcript (`agents/<id>/sessions/<sid>.jsonl`): append-only, it keeps everything that was said, also
 * what the model no longer sees. Where the model's view starts anew is a boundary record in it (`Boundaries` in
 * @xsb/protocol). So whatever decides what a model sees reads the transcript backward and stops at the first
 * boundary of the kind `cleared`: what lies before it is the user's to keep, not the model's to be given.
 */
import { Boundaries, ConversationEvent, InsertionTrace, OriginExt, RunExt } from "@xsb/protocol";
import type { BackendRun, Boundary, ContentBlock, OriginMeta } from "@xsb/protocol";
import type { Store } from "@xsb/store";
import { Paths } from "./paths.ts";

type TranscriptRecord = { ts: string; update: any; [key: string]: any };
/** A view of the whole transcript, oldest record first, that `Transcript.fold` keeps current. */
export type Fold<T> = { init(): T; step(state: T, record: TranscriptRecord, offset: number): void };

/** Every read of a session's transcript goes through here. */
export class Transcript {
  readonly file: string;
  private store: Store;
  /** Each fold's state, up to the byte it has read. */
  private folds = new Map<Fold<unknown>, { bytes: number; state: unknown }>();

  constructor(store: Store, agentId: string, sessionId: string) {
    this.store = store;
    this.file = Paths.transcript(agentId, sessionId);
  }

  /** Complete records from the last to the first; `before` excludes that byte and everything after it. */
  backward(before = this.bytes): Generator<{ offset: number; record: TranscriptRecord }> {
    return this.store.readBackwardEntries(this.file, before) as Generator<{ offset: number; record: TranscriptRecord }>;
  }

  /** The record at `offset`, as a history image reference names it. */
  at(offset: number): TranscriptRecord | undefined {
    return this.store.readAt(this.file, offset) as TranscriptRecord | undefined;
  }

  /** The end of the last complete record: what a reader that starts now has seen. */
  get bytes(): number {
    return this.store.completeBytes(this.file);
  }

  /** The fold over every record, reading only what was appended since it was last asked for. */
  fold<T>(fold: Fold<T>): T {
    const bytes = this.bytes;
    let done = this.folds.get(fold as Fold<unknown>) as { bytes: number; state: T } | undefined;
    if (!done || bytes < done.bytes) this.folds.set(fold as Fold<unknown>, done = { bytes: 0, state: fold.init() });
    if (bytes === done.bytes) return done.state;
    const tail: { offset: number; record: TranscriptRecord }[] = [];
    for (const entry of this.backward(bytes)) {
      if (entry.offset < done.bytes) break;
      tail.push(entry);
    }
    for (const { record, offset } of tail.reverse()) fold.step(done.state, record, offset);
    done.bytes = bytes;
    return done.state;
  }
}

/** One turn as a handoff tells it: what came in, the tools that ran, and what the agent said last. */
export type PastTurn = {
  at: string;
  inputs: { origin: OriginMeta; text: string }[];
  tools: string[];
  reply: string;
  /** Backend output without a turn owner remains a separate piece of history. */
  run?: BackendRun;
};

/** The boundary a transcript record is, if it is one. */
export const boundaryOf = (update: any): Boundary | undefined =>
  update?.sessionUpdate === "session_info_update" ? (update._meta?.[Boundaries.key] as Boundary | undefined) : undefined;

/** Passive conversation entries are outside the model's turn history and its size budget. */
const conversationEvent = (update: any): boolean =>
  update?.sessionUpdate === "session_info_update" && update._meta?.[ConversationEvent.key] !== undefined;

const said = (content: ContentBlock | undefined): string =>
  !content ? "" : content.type === "text" ? (content.text ?? "") : `[${content.type}]`;

/** Reconcile confirmed input with the native insertion evidence, preserving original stored records. */
function insertionKey(update: any): string | undefined {
  const trace = update?._meta?.[InsertionTrace.key];
  return trace?.backendSessionId && trace?.nativeMessageId ? JSON.stringify([trace.backendSessionId, trace.nativeMessageId]) : undefined;
}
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
function readBack(transcript: Transcript, until: (update: any) => boolean): TranscriptRecord[] {
  const records: TranscriptRecord[] = [];
  for (const { record } of transcript.backward()) {
    if (conversationEvent(record.update)) continue;
    records.push(record);
    if (until(record.update)) break;
  }
  return insertionOrder(records.reverse());
}

type Entry =
  | { kind: "input"; id: string; origin: OriginMeta; text: string }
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
        const origin: OriginMeta = update._meta?.[OriginExt.key] ?? { kind: "user" };
        const id = String(update.messageId), piece = said(update.content);
        if (last?.kind === "input" && last.id === id) last.text += `\n${piece}`;
        else ((origin.steered && turn && !turn.run) ? turn : open(ts)).entries.push({ kind: "input", id, origin, text: piece });
        break;
      }
      case "agent_message_chunk":
      case "agent_message": {
        const piece = update.sessionUpdate === "agent_message" ? (update.content ?? []).map(said).join("") : update.content?.type === "text" ? update.content.text : "";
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

/**
 * The turns of a session since its context was last cleared, oldest first; with `stopAtRenewal`, only those since the
 * last handoff. The agent's reply is the text of its last message in the turn.
 */
export function turnsSinceCleared(transcript: Transcript, stopAtRenewal = false): PastTurn[] {
  const records = readBack(transcript, (update) => {
    const boundary = boundaryOf(update);
    return boundary?.kind === "cleared" || boundary?.kind === "not_restored" || (stopAtRenewal && !!boundary?.handoff);
  });
  return turnsOf(records).flatMap(({ at, entries, run }) => {
    const inputs = entries.flatMap((e) => e.kind === "input" ? [{ origin: e.origin, text: e.text }] : []);
    if (!inputs.length && !run) return [];
    return [{
      at, inputs,
      tools: entries.flatMap((e) => e.kind === "tool" && e.title ? [e.title] : []),
      reply: entries.findLast((e) => e.kind === "said")?.text ?? "",
      ...(run && { run }),
    }];
  });
}

/** How long the record of a task's work may be, in characters, before its messages are shortened. */
const RECORD_LIMIT = 12_000;
/** How much is kept of a message that is shortened. */
const SHORT = 300;
/** How much is kept of an input other than the user's: its first line, at most this long. */
const LINE = 160;

/** Who an input other than the user's came from, as a record names it. */
function sourceOf(origin: OriginMeta): string {
  const who = origin.kind === "agent" ? origin.agentId : origin.kind === "system" ? "xsb" : origin.kind;
  return origin.role === "task_result" ? `task results for ${who}` : origin.role === "task" ? `task from ${who}` : `message from ${who}`;
}

const firstLine = (s: string): string => {
  const line = s.trim().split("\n")[0];
  return line.length > LINE ? `${line.slice(0, LINE)}…` : line;
};

/**
 * The record of the work on a task (docs/DESIGN.md 3.1, 10): what happened in its executor's session from the moment
 * its input got into the conversation, in order. Everything the agent said, in full; what the user said in the
 * meantime, in full; every other input and every tool call, a line each. Thoughts, what the tools returned, output
 * no turn owned and the task's own input are left out. Past `limit`, the messages but the last are shortened, then
 * the tool calls left out, then only the end kept. A record that is one message and nothing else is that message.
 */
export function taskRecord(transcript: Transcript, taskId: string, limit = RECORD_LIMIT): string {
  const isTaskInput = (update: any): boolean => {
    const origin = update?._meta?.[OriginExt.key] as OriginMeta | undefined;
    return update?.sessionUpdate === "user_message_chunk" && origin?.taskId === taskId && origin.role === "task";
  };
  // The task's input may have been recorded after output the backend produced for it: read back to where it was
  // taken in (the insertion trace), not only to where it was recorded.
  const observed = new Set<string>();
  let insertion: string | undefined;
  const records = readBack(transcript, (update) => {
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
  const start = records.findLastIndex((record) => isTaskInput(record.update));
  const entries = turnsOf(records.slice(start + 1)).flatMap((turn) => turn.run ? [] : turn.entries);

  const lastSaid = entries.findLast((e) => e.kind === "said");
  if (entries.length === 1 && lastSaid) return lastSaid.text.trim();
  const line = (e: Entry, shorten: boolean, withTools: boolean): string | undefined => {
    switch (e.kind) {
      case "said": {
        const text = e.text.trim();
        return shorten && e !== lastSaid && text.length > SHORT ? `${text.slice(0, SHORT)}…` : text;
      }
      case "input":
        return e.origin.kind === "user" ? `[the user] ${e.text.trim()}` : `[${sourceOf(e.origin)}] ${firstLine(e.text)}`;
      case "tool":
        return withTools ? `[tool] ${e.title || "(untitled)"}${e.status ? `: ${e.status}` : ""}` : undefined;
    }
  };
  const render = (shorten: boolean, withTools: boolean): string =>
    entries
      .map((e) => line(e, shorten, withTools))
      .filter((l) => l)
      .join("\n");
  for (const [shorten, withTools] of [[false, true], [true, true], [true, false]] as const) {
    const text = render(shorten, withTools);
    if (text.length <= limit) return text;
  }
  return `…${render(true, false).slice(-limit)}`;
}
