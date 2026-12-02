/**
 * Projections: everything above the streams sees events, not lines.
 *
 * Projectors fold a stream into in-memory views; replaying a stream rebuilds them, and every later `append` folds
 * its commit in before returning, so views never lag the log. Snapshots only speed up startup: a snapshot is
 * `{seq, ts, state}` of one projector over one stream, and anything doubtful about it (another projector version,
 * an unreadable file, a commit at `seq` that is not the one it was taken at) throws it away and replays.
 *
 * Snapshot policy: a stream's views are written once `snapshotEvery` commits have been folded since the last
 * snapshot (checked after loading and after each append), and on `close`. A crash loses at most that many commits
 * of replay, and a busy stream costs one snapshot write per `snapshotEvery` commits.
 *
 * Upcasters turn an event written at an older `v` into the current structure as it is read, so projectors and
 * subscribers only ever see current events. Subscribers get committed events in commit order; an event appended
 * from inside a subscriber is delivered after the current one has reached everyone. `publish` hands subscribers
 * events that are not stored, in the same order: facts of a running process that a restart would make false.
 *
 * A failing projector, upcaster, subscriber or snapshot write is reported to `onError` and does not stop the
 * others: by then the commit is durable, and one consumer's bug must not make a project unopenable.
 */
import fs from "node:fs";
import path from "node:path";
import { atomicWrite } from "./files.ts";
import type { Commit, Event, Streams } from "./streams.ts";

export type At = { stream: string; seq: number; ts: string };

export interface Projector<S> {
  /** Also the snapshot directory name; extensions prefix theirs. */
  name: string;
  /** Raise it whenever `apply` folds differently: old snapshots are then ignored. */
  version: number;
  /** Event type prefixes this projector folds. */
  types: string[];
  /** The state must survive JSON: snapshots store it as JSON. */
  init(): S;
  apply(state: S, event: Event, at: At): void;
}

export type Upcaster = (data: any) => unknown;
export type Handler = (event: Event, at: At) => void;
export type ProjectionError = { consumer: string; stream: string; seq: number; ts: string };
export type ProjectionOptions = {
  snapshotEvery?: number;
  onError?: (error: unknown, where: ProjectionError) => void;
};

type View = { seq: number; snapshotted: number; states: Map<string, unknown> };

const NAME = /^[A-Za-z0-9._-]+$/;

export class Projections {
  private streams: Streams;
  private dir: string;
  private snapshotEvery: number;
  private onError?: (error: unknown, where: ProjectionError) => void;
  private projectors = new Map<string, Projector<any>>();
  private upcasters = new Map<string, Upcaster>();
  private handlers: { prefix: string; handler: Handler }[] = [];
  private views = new Map<string, View>();
  private pending: { event: Event; at: At }[] = [];
  private dispatching = false;

  constructor(streams: Streams, dir: string, options: ProjectionOptions = {}) {
    this.streams = streams;
    this.dir = dir;
    this.snapshotEvery = options.snapshotEvery ?? 1000;
    this.onError = options.onError;
  }

  /** Register before projecting anything: a view built without a projector would silently lack its state. */
  register<S>(projector: Projector<S>): void {
    if (this.views.size) throw new Error("Register projectors before projecting streams");
    if (!NAME.test(projector.name)) throw new Error(`Invalid projector name: ${projector.name}`);
    if (this.projectors.has(projector.name)) throw new Error(`Projector already registered: ${projector.name}`);
    this.projectors.set(projector.name, projector);
  }

  /** `fn` turns the data of a `type` event at version `fromV` into version `fromV + 1`. */
  upcast(type: string, fromV: number, fn: Upcaster): void {
    const key = `${type}@${fromV}`;
    if (this.upcasters.has(key)) throw new Error(`Upcaster already registered: ${key}`);
    this.upcasters.set(key, fn);
  }

  /** Subscribe to committed events whose type starts with `prefix`. Returns the unsubscribe. */
  on(prefix: string, handler: Handler): () => void {
    const entry = { prefix, handler };
    this.handlers = [...this.handlers, entry];
    return () => { this.handlers = this.handlers.filter(other => other !== entry); };
  }

  /** An event in its current structure, for readers that go to the streams directly. */
  current(event: Event, at: At): Event {
    const from = event.v ?? 1;
    let v = from, data = event.data;
    for (let up; (up = this.upcasters.get(`${event.type}@${v}`)); v++) {
      try { data = up(data); } catch (error) {
        this.report(error, `upcaster ${event.type}@${v}`, at);
        return event;
      }
    }
    return v === from ? event : { ...event, v, data };
  }

  /** The views of a stream by projector name, replayed on first use and kept current by `append`. */
  project(stream: string): ReadonlyMap<string, unknown> { return this.load(stream).states; }

  view<S>(stream: string, projector: Projector<S>): S { return this.load(stream).states.get(projector.name) as S; }

  append(stream: string, events: Event[], options?: { sync?: boolean }): Commit {
    const commit = this.streams.append(stream, events, options);
    const at = { stream, seq: commit.seq, ts: commit.ts };
    const current = commit.events.map(event => this.current(event, at));
    const view = this.views.get(stream);
    if (view) {
      for (const projector of this.projectors.values()) this.fold(projector, view.states, current, at);
      view.seq = commit.seq;
      if (view.seq - view.snapshotted >= this.snapshotEvery) this.snapshot(stream, view);
    }
    for (const event of current) this.pending.push({ event, at });
    this.dispatch();
    return commit;
  }

  /** Hand `events` to the subscribers without storing them or folding them; their `seq` is 0. */
  publish(stream: string, events: Event[]): void {
    const at = { stream, seq: 0, ts: new Date().toISOString() };
    for (const event of events) this.pending.push({ event, at });
    this.dispatch();
  }

  /** Snapshot and drop the views of one stream, or of all. */
  close(stream?: string): void {
    for (const name of stream === undefined ? [...this.views.keys()] : [stream]) {
      const view = this.views.get(name);
      if (!view) continue;
      if (view.seq > view.snapshotted) this.snapshot(name, view);
      this.views.delete(name);
    }
  }

  /** Drop a stream for good: its views, its snapshots and the stream itself. */
  remove(stream: string): void {
    this.streams.remove(stream);
    this.views.delete(stream);
    for (const projector of this.projectors.values()) fs.rmSync(this.file(projector, stream), { force: true });
  }

  private load(stream: string): View {
    const loaded = this.views.get(stream);
    if (loaded) return loaded;
    const last = this.streams.seq(stream);
    const states = new Map<string, unknown>();
    const from = new Map<string, number>();
    const anchors = new Map<number, string | undefined>();
    for (const projector of this.projectors.values()) {
      const saved = this.restore(projector, stream, last, anchors);
      states.set(projector.name, saved ? saved.state : projector.init());
      from.set(projector.name, saved?.seq ?? 0);
    }
    const start = Math.min(last, ...from.values());
    for (const commit of this.streams.read(stream, start)) {
      const at = { stream, seq: commit.seq, ts: commit.ts };
      const current = commit.events.map(event => this.current(event, at));
      for (const projector of this.projectors.values()) {
        if (commit.seq > from.get(projector.name)!) this.fold(projector, states, current, at);
      }
    }
    const view = { seq: last, snapshotted: start, states };
    this.views.set(stream, view);
    if (last - start >= this.snapshotEvery) this.snapshot(stream, view);
    return view;
  }

  private fold(projector: Projector<unknown>, states: Map<string, unknown>, events: Event[], at: At): void {
    const state = states.get(projector.name);
    for (const event of events) {
      if (!projector.types.some(prefix => event.type.startsWith(prefix))) continue;
      try { projector.apply(state, event, at); } catch (error) { this.report(error, `projector ${projector.name}`, at); }
    }
  }

  private restore(projector: Projector<unknown>, stream: string, last: number, anchors: Map<number, string | undefined>): { seq: number; state: unknown } | undefined {
    let saved: any;
    try { saved = JSON.parse(fs.readFileSync(this.file(projector, stream), "utf8")); } catch { return; }
    if (!saved || !Number.isSafeInteger(saved.seq) || saved.seq < 1 || saved.seq > last || !("state" in saved)) return;
    // A stream replaced by another of at least the same length still has a commit at `seq`, but not this one.
    if (!anchors.has(saved.seq)) anchors.set(saved.seq, this.streams.get(stream, saved.seq)?.ts);
    if (anchors.get(saved.seq) !== saved.ts) return;
    return saved;
  }

  private snapshot(stream: string, view: View): void {
    view.snapshotted = view.seq;
    if (this.streams.readOnly || !view.seq) return;
    const ts = this.streams.get(stream, view.seq)?.ts;
    for (const projector of this.projectors.values()) {
      try { atomicWrite(this.file(projector, stream), JSON.stringify({ seq: view.seq, ts, state: view.states.get(projector.name) })); }
      catch (error) { this.report(error, `snapshot ${projector.name}`, { stream, seq: view.seq, ts: ts ?? "" }); }
    }
  }

  private file(projector: Projector<unknown>, stream: string): string {
    return path.join(this.dir, `${projector.name}@${projector.version}`, `${encodeURIComponent(stream)}.json`);
  }

  private dispatch(): void {
    if (this.dispatching) return;
    this.dispatching = true;
    try {
      for (let next; (next = this.pending.shift());) {
        for (const { prefix, handler } of this.handlers) {
          if (!next.event.type.startsWith(prefix)) continue;
          try { handler(next.event, next.at); } catch (error) { this.report(error, `subscriber ${prefix}`, next.at); }
        }
      }
    } finally { this.dispatching = false; }
  }

  private report(error: unknown, consumer: string, at: At): void {
    try { this.onError?.(error, { consumer, ...at }); } catch { /* reporting must not undo a durable commit */ }
  }
}
