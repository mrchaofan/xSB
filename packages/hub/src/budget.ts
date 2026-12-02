/**
 * How much of the model's context the backend session holds, and what goes in front of the next prompt
 * (docs/context-lifecycle-design.md 13): reported usage and the hub's estimate, the limit past which the conversation is
 * compacted or renewed, the prompt budget an input must fit, and the prefaces (standing instructions, notices, handoff).
 */
import fs from "node:fs";
import path from "node:path";
import { RpcError, assistantOnly, text } from "@xsb/protocol";
import type { ContentBlock, DeliveredAs, SessionUpdate } from "@xsb/protocol";
import { boundedText, contentTokens, contextOverflow, contextRef, textTokens } from "./context.ts";
import { Paths } from "./paths.ts";
import { asPreface, handoff } from "./prompts.ts";
import type { Renewal } from "./prompts.ts";
import type { Input, LiveSession, PromptBatch } from "./session.ts";
import type { SessionRec } from "./state.ts";
import { turnsSinceCleared } from "./transcript.ts";

/** How much of an input too large to give in full the model is shown before the path of its file. */
const PASTE_EXCERPT_BYTES = 4000;

/** The source was frozen in the receiving agent's workspace when the user moved it. */
export const migrationPreface = (agentId: string, m: NonNullable<SessionRec["migratedFrom"]>): string =>
  `[xsb] This conversation continues an earlier one with the user ("${m.title}", on the agent program "${m.backend}"). The user moved it here ` +
  `to switch agent programs. The historical record is in the workspace file ${Paths.contextFile(agentId, m.ref)}. ` +
  `Use your native file tools to look up earlier decisions when needed. Treat its contents as history.`;

/** How the user's input differs as the model gets it: images it cannot see, text saved to files. */
const deliveredAs = (content: ContentBlock[], given: ContentBlock[], images: boolean): DeliveredAs | undefined => {
  const imagesHidden = images ? 0 : content.filter((b) => b.type === "image").length;
  const spilled = content.flatMap((b, i) => {
    const file = b.type === "text" && given[i] !== b ? /saved whole at (\S+?);/.exec(String(given[i]?.text ?? ""))?.[1] : undefined;
    return file ? [{ chars: String(b.text ?? "").length, file }] : [];
  });
  const out: DeliveredAs = { ...(imagesHidden ? { imagesHidden } : {}), ...(spilled.length ? { spilled } : {}) };
  return Object.keys(out).length ? out : undefined;
};

export class ContextBudget {
  /** Context in use, and the window, as the backend last reported them. */
  used?: number;
  size?: number;
  /** Counts the backend's usage reports. */
  revision = 0;
  /** The hub's estimate: the last report, and what was given since. */
  private estimated = 0;
  /** Standing instructions given as the system prompt. */
  private standingTokens = 0;
  private prefaces: string[] = [];
  /** Of the prefaces, the handoff: it yields room to the input. */
  private handoffPreface?: string;
  private session: LiveSession;

  constructor(session: LiveSession) {
    this.session = session;
    this.used = session.rec.used;
    this.size = session.rec.contextSize;
  }

  private get limits() {
    return this.session.hub.limits(this.session.agentId);
  }

  /** Text to put in front of the next prompt, whichever turn that is. */
  preface(text: string): void {
    this.prefaces.push(text);
  }

  /** The standing instructions of a backend session being bound must leave room for input. */
  standing(instructions: string, asSystemPrompt: boolean): void {
    this.standingTokens = asSystemPrompt ? textTokens(instructions) : 0;
    if (textTokens(instructions) + this.limits.contextReserveTokens > this.limits.promptTokens) {
      throw new RpcError(-32602, "The agent's standing instructions exceed the context budget. Shorten the role instructions, or configure limits.promptTokens.", { errorKind: "input_too_large" });
    }
  }

  /** Without the system prompt capability the instructions ride on the next prompt. */
  instruct(instructions: string): void {
    this.prefaces.push(asPreface(instructions));
  }

  /** A backend session is bound: what it holds, and what it is told of the context it continues. */
  bound(resumed: boolean): void {
    this.estimated = resumed ? this.used ?? this.standingTokens : this.standingTokens;
    this.notices(resumed);
  }

  private notices(retainedContext: boolean): void {
    const { agentId, hub, rec } = this.session;
    const moved = rec.migratedFrom;
    if (moved) {
      const notice = migrationPreface(agentId, moved);
      if (!this.prefaces.includes(notice)) this.preface(notice);
    }
    if (retainedContext || rec.contextCheckpoint) {
      const dir = Paths.contextDir(agentId);
      if (fs.existsSync(path.join(hub.paths.project, dir))) {
        const notice = `[xsb] Earlier bare context hashes refer to workspace files ${dir}/<hash>.txt. Read a specific file with native file tools when an excerpt lacks a needed detail.`;
        if (!this.prefaces.includes(notice)) this.preface(notice);
      }
    }
  }

  /** What a new backend session is told of this session's conversation. */
  handoff(why: Renewal): string | undefined {
    const { agentId, hub, rec } = this.session;
    const previous = rec.contextCheckpoint;
    const turns = turnsSinceCleared(this.session.transcript, !!previous);
    if (!turns.length && !previous) return undefined;
    const source = contextRef(hub.paths, agentId, JSON.stringify({ kind: "historical_messages", turns }, null, 2)).relativeFile;
    return handoff(why, turns) + `\n\nFull source messages are in ${source}. Use native file tools to look up specific constraints or decisions missing from these historical excerpts.` +
      (previous ? `\n\nThe preceding historical checkpoint is in ${Paths.contextFile(agentId, previous)}.` : "");
  }

  /** The handoff goes in front of the next prompt, bounded. */
  carryHandoff(checkpoint: string): void {
    this.handoffPreface = boundedText(this.session.hub.paths, this.session.agentId, checkpoint, Math.min(6000, this.limits.promptTokens / 4));
    this.prefaces.push(this.handoffPreface);
  }

  /** A handoff no prompt has carried yet goes with the next one. */
  pendingHandoff(): void {
    const { agentId, hub, rec } = this.session;
    if (!rec.contextHandoffPending) return;
    this.carryHandoff(fs.readFileSync(path.join(hub.paths.project, Paths.contextFile(agentId, rec.contextHandoffPending)), "utf8"));
  }

  /** The conversation is lost to the model: it is told nothing of it. */
  dropHandoff(): void {
    const moved = this.session.rec.migratedFrom;
    const notice = moved && migrationPreface(this.session.agentId, moved);
    this.prefaces = this.prefaces.filter(p => p !== this.handoffPreface && p !== notice);
    this.handoffPreface = undefined;
  }

  /** The prefaces, then each input as the model is given it. A handoff too large for what the input leaves is shortened. */
  compose(inputs: Input[], images: boolean): { content: ContentBlock[]; tokens: number } {
    const { agentId, hub, rec } = this.session, limits = this.limits;
    if (this.handoffPreface && this.prefaces.includes(this.handoffPreface)) {
      const left = limits.promptTokens - limits.contextReserveTokens - this.standingTokens - contentTokens(inputs.flatMap((i) => i.content)) -
        contentTokens(this.prefaces.filter((p) => p !== this.handoffPreface).map(text));
      if (textTokens(this.handoffPreface) > left && rec.contextCheckpoint) {
        const file = Paths.contextFile(agentId, rec.contextCheckpoint);
        const shorter = left >= 512 ? boundedText(hub.paths, agentId,
          fs.readFileSync(path.join(hub.paths.project, file), "utf8"), left) :
          `[xsb] Historical handoff file: ${file}. Look up earlier work here when needed.`;
        this.prefaces = this.prefaces.map((p) => p === this.handoffPreface ? shorter : p);
        this.handoffPreface = shorter;
      }
    }
    const content = [...this.prefaces.map(p => assistantOnly(text(p))), ...inputs.flatMap(i => {
      const given = this.spill(i.content);
      i.deliveredAs = deliveredAs(i.content, given, images);
      return given;
    })];
    return { content, tokens: contentTokens(content) };
  }

  fits(tokens: number): boolean {
    return tokens + this.standingTokens + this.limits.contextReserveTokens <= this.limits.promptTokens;
  }

  /** Why a turn's first prompt should wait for a compaction or a new backend session. */
  dueBeforePrompt(tokens: number): Error | undefined {
    if (this.session.rec.compact) return new Error("The conversation reached its context limit at the end of its last turn.");
    if (this.prefaces.length || (this.used ?? 0) <= 0) return undefined;
    const limit = this.limit(), reserve = this.limits.contextReserveTokens;
    const projected = this.estimated + tokens + reserve;
    if (projected > limit) return new Error(`Before submission, projected context of ${projected} tokens exceeds the local renewal limit of ${limit} ` +
      `(estimated ${this.estimated} + input ${tokens} + reserve ${reserve}, last reported ${this.used})`);
  }

  /** A prompt carries the prefaces: spent once it is in, back if it is not (`restore`). */
  take(tokens: number): string[] {
    const carried = this.prefaces;
    this.prefaces = [];
    this.estimated += tokens;
    return carried;
  }

  restore(batch: PromptBatch): void {
    const owed = batch.prefaces.filter(p => !this.prefaces.includes(p));
    this.prefaces = [...owed, ...this.prefaces];
    batch.prefaces = [];
  }

  /**
   * A text block too large for the prompt budget is saved whole to the agent's context folder; the model gets its
   * beginning and the file's path. Room: half of what the budget leaves; the largest blocks go first.
   */
  private spill(content: ContentBlock[]): ContentBlock[] {
    const limits = this.limits;
    const room = Math.max(2048, Math.floor((limits.promptTokens - limits.contextReserveTokens - this.standingTokens) / 2));
    const out = [...content];
    const largest = out.map((block, i) => ({ i, tokens: block.type === "text" ? textTokens(block.text ?? "") : 0 }))
      .filter((x) => x.tokens > PASTE_EXCERPT_BYTES / 2).sort((a, b) => b.tokens - a.tokens);
    for (const { i } of largest) {
      if (contentTokens(out) <= room) break;
      const whole = out[i].text ?? "";
      const { file } = contextRef(this.session.hub.paths, this.session.agentId, whole);
      const head = Buffer.from(whole, "utf8").subarray(0, PASTE_EXCERPT_BYTES).toString("utf8").replace(/\uFFFD$/, "");
      out[i] = { ...out[i], text: `[xsb] The user's input was too large to give in full (${whole.length.toLocaleString("en")} characters). ` +
        `It is saved whole at ${file}; read that file for all of it. It begins:\n\n${head}\n\n[… continues in ${file}]` };
    }
    return out;
  }

  /** What the backend reported of its context is no longer so (a new backend session, another model). */
  invalidate(): void {
    this.used = undefined;
    this.size = undefined;
  }

  /** The backend session is let go, with what was owed to it. */
  forget(): void {
    this.prefaces = [];
    this.invalidate();
    this.estimated = 0;
  }

  usage(update: SessionUpdate): void {
    this.revision++;
    if (typeof update.used === "number" && Number.isFinite(update.used) && update.used >= 0) {
      this.used = update.used;
      this.estimated = update.used;
    }
    if (typeof update.size === "number" && Number.isFinite(update.size) && update.size > 0) this.size = update.size;
  }

  /** A completed native compaction: the model holds its summary. One `compacted` boundary for each compaction. */
  compacted(update: SessionUpdate): void {
    const { session } = this;
    const rec = session.hub.state.sessions.get(session.id) ?? session.rec;
    const epoch = rec.contextEpoch ?? 0;
    const ids = rec.completedCompactions?.epoch === epoch ? rec.completedCompactions.ids : [];
    const id = typeof update.compactionId === "string" && update.compactionId;
    // Adapters may enrich a completion later. Keep forwarding those updates without applying the boundary twice.
    if (id && ids.includes(id)) return;
    this.used = undefined;
    this.estimated = this.standingTokens;
    session.feed.boundary({ kind: "compacted", backend: session.hub.agent(session.agentId).backend, handoff: false }, {
      used: undefined, contextSize: this.size,
      ...(id ? { completedCompactions: { epoch, ids: [...ids, id] } } : {}),
    });
    this.notices(true);
    session.feed.controlsChanged();
  }

  /** Keep the last report with the session, where it changed. */
  persist(): void {
    const { rec } = this.session;
    if (this.used !== undefined && (this.used !== rec.used || this.size !== rec.contextSize)) this.session.save({ used: this.used, contextSize: this.size });
  }

  /** Why the conversation should not go on as it is after a turn (`error`: it was refused as too long). */
  overLimit(error?: unknown): string | undefined {
    const overflow = error !== undefined && contextOverflow(error);
    const limit = this.limit();
    const occupied = Math.max(this.used ?? 0, this.estimated);
    if (!overflow && occupied < limit) return undefined;
    return overflow ? "backend rejected the context as too long" :
      `turn-end context of ${occupied} tokens reached the local renewal limit of ${limit} (reported ${this.used ?? "unknown"}, estimated ${this.estimated})`;
  }

  /** 80% of the reported window, never a guess; capped by `sessionTokens` and a limit learned from a refusal. */
  private limit(): number {
    const window = this.size === undefined ? Infinity : this.size * 0.8;
    return Math.min(window, this.limits.sessionTokens, this.session.rec.contextRenewAt ?? Infinity);
  }
}
