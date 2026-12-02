/**
 * Event streams: one writer per stream, one line per commit.
 *
 * A commit is `{"seq", "ts", "events": [...]}` written with a single write and fsync, so a crash leaves it whole
 * or leaves a torn last line, which opening discards: an unacknowledged commit never happened. That makes every
 * commit atomic on its own and is why there is no WAL; a command that must stay atomic appends one commit to one
 * stream.
 *
 * A stream named `a/b` lives in `a/b.jsonl`; once that file passes the segment size, later commits go to
 * `a/b/000002.jsonl`, `a/b/000003.jsonl`… Most streams stay one file, and a long one never has to be rewritten.
 *
 * Reading is lenient: events and fields this build does not know pass through untouched. A line in the middle
 * that does not parse is skipped and reported instead of making the stream unreadable.
 */
import fs from "node:fs";
import path from "node:path";
import { ensureDirectory, syncDirectory } from "./files.ts";

export type Event = { type: string; v?: number; data?: unknown; [field: string]: unknown };
export type Commit = { seq: number; ts: string; events: Event[]; [field: string]: unknown };
export type Corruption = { stream: string; file: string; offset: number; error: unknown };

export type StreamOptions = {
  /** A segment that reached this size takes no more commits. */
  segmentBytes?: number;
  /** Opened for reading only: nothing is written, not even the repair of a torn tail. */
  readOnly?: boolean;
  onCorrupt?: (corruption: Corruption) => void;
  chunkBytes?: number;
};

type Tail = { segments: number[]; end: number; seq: number };
type Line = { offset: number; line: Buffer };

const NAME = /^[A-Za-z0-9._-]+$/;
const SEGMENT = /^(\d{6})\.jsonl$/;

function isCommit(value: any): value is Commit {
  return !!value && typeof value === "object" && Number.isSafeInteger(value.seq) && value.seq > 0 && Array.isArray(value.events);
}

function readExactly(fd: number, buffer: Buffer, position: number): void {
  if (fs.readSync(fd, buffer, 0, buffer.length, position) !== buffer.length) throw new Error("Stream changed while reading");
}

function* linesForward(file: string, end: number, chunkBytes: number): Generator<Line> {
  if (!end) return;
  const fd = fs.openSync(file, "r");
  try {
    let carry: Buffer[] = [], carryAt = 0;
    for (let position = 0; position < end;) {
      const chunk = Buffer.allocUnsafe(Math.min(chunkBytes, end - position));
      readExactly(fd, chunk, position);
      let start = 0;
      for (let nl; (nl = chunk.indexOf(0x0a, start)) >= 0; start = nl + 1) {
        const piece = chunk.subarray(start, nl);
        yield carry.length ? { offset: carryAt, line: Buffer.concat([...carry, piece]) } : { offset: position + start, line: piece };
        carry = [];
      }
      if (start < chunk.length) {
        if (!carry.length) carryAt = position + start;
        carry.push(chunk.subarray(start));
      }
      position += chunk.length;
    }
    if (carry.length) yield { offset: carryAt, line: Buffer.concat(carry) };
  } finally { fs.closeSync(fd); }
}

function* linesBackward(file: string, end: number, chunkBytes: number): Generator<Line> {
  if (!end) return;
  const fd = fs.openSync(file, "r");
  try {
    let later: Buffer[] = [];
    const join = (first: Buffer) => {
      const line = later.length ? Buffer.concat([first, ...later.reverse()]) : first;
      later = [];
      return line;
    };
    for (let position = end; position > 0;) {
      const size = Math.min(chunkBytes, position);
      position -= size;
      const chunk = Buffer.allocUnsafe(size);
      readExactly(fd, chunk, position);
      let stop = size;
      for (let nl; stop > 0 && (nl = chunk.lastIndexOf(0x0a, stop - 1)) >= 0; stop = nl) {
        yield { offset: position + nl + 1, line: join(chunk.subarray(nl + 1, stop)) };
      }
      if (stop > 0) later.push(chunk.subarray(0, stop));
    }
    yield { offset: 0, line: join(Buffer.alloc(0)) };
  } finally { fs.closeSync(fd); }
}

export class Streams {
  readonly readOnly: boolean;
  private root: string;
  private segmentBytes: number;
  private chunkBytes: number;
  private onCorrupt?: (corruption: Corruption) => void;
  private tails = new Map<string, Tail>();

  constructor(root: string, options: StreamOptions = {}) {
    this.root = root;
    this.readOnly = options.readOnly ?? false;
    this.segmentBytes = options.segmentBytes ?? 64 * 1024 * 1024;
    this.chunkBytes = options.chunkBytes ?? 64 * 1024;
    this.onCorrupt = options.onCorrupt;
  }

  /** The seq of the last commit, 0 for an empty stream. */
  seq(stream: string): number { return this.open(stream).seq; }

  /** `sync: false` leaves the flush to the next synced commit or the OS: for what may be lost in a crash, never torn. */
  append(stream: string, events: Event[], { sync = true }: { sync?: boolean } = {}): Commit {
    if (this.readOnly) throw new Error("Streams are read-only");
    if (!events.length) throw new Error("A commit needs at least one event");
    for (const event of events) if (typeof event?.type !== "string" || !event.type) throw new Error("An event needs a type");
    const tail = this.open(stream);
    try {
      if (tail.end >= this.segmentBytes) {
        tail.segments.push(tail.segments.at(-1)! + 1);
        tail.end = 0;
      }
      const commit: Commit = { seq: tail.seq + 1, ts: new Date().toISOString(), events };
      const line = Buffer.from(JSON.stringify(commit) + "\n");
      const file = this.file(stream, tail.segments.at(-1)!);
      const created = !fs.existsSync(file);
      if (created) ensureDirectory(path.dirname(file));
      const fd = fs.openSync(file, "a");
      try { fs.writeFileSync(fd, line); if (sync) fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      if (created) syncDirectory(path.dirname(file));
      tail.seq = commit.seq;
      tail.end += line.length;
      return commit;
    } catch (error) {
      // The line may be half on disk; reopening repairs the tail and learns the seq from what is really there.
      this.tails.delete(stream);
      throw error;
    }
  }

  /** Commits after `after`, oldest first. */
  *read(stream: string, after = 0): Generator<Commit> {
    const tail = this.open(stream);
    let from = 0;
    for (let i = tail.segments.length - 1; i > 0; i--) {
      const first = this.firstSeq(stream, tail, i);
      if (first !== undefined && first <= after + 1) { from = i; break; }
    }
    for (let i = from; i < tail.segments.length; i++) {
      const file = this.file(stream, tail.segments[i]);
      for (const { offset, line } of linesForward(file, this.segmentEnd(tail, i, file), this.chunkBytes)) {
        const commit = this.parse(stream, file, offset, line);
        if (commit && commit.seq > after) yield commit;
      }
    }
  }

  /** Commits before `before`, newest first, read from the end in chunks: a reader that stops early reads little. */
  *readBackward(stream: string, before = Infinity): Generator<Commit> {
    const tail = this.open(stream);
    for (let i = tail.segments.length - 1; i >= 0; i--) {
      if (i > 0 && (this.firstSeq(stream, tail, i) ?? Infinity) >= before) continue;
      const file = this.file(stream, tail.segments[i]);
      for (const { offset, line } of linesBackward(file, this.segmentEnd(tail, i, file), this.chunkBytes)) {
        const commit = this.parse(stream, file, offset, line);
        if (commit && commit.seq < before) yield commit;
      }
    }
  }

  /** The streams directly under `dir` (`""` for the root), by name. */
  list(dir = ""): string[] {
    const at = path.join(this.root, dir);
    const names = new Set<string>();
    for (const entry of fs.existsSync(at) ? fs.readdirSync(at, { withFileTypes: true }) : []) {
      const name = entry.isFile() && entry.name.endsWith(".jsonl") ? entry.name.slice(0, -6) : entry.isDirectory() && fs.readdirSync(path.join(at, entry.name)).some(n => SEGMENT.test(n)) ? entry.name : undefined;
      if (name && NAME.test(name)) names.add(dir ? `${dir}/${name}` : name);
    }
    return [...names].sort();
  }

  /** Delete a stream for good, every segment of it. */
  remove(stream: string): void {
    if (this.readOnly) throw new Error("Streams are read-only");
    this.open(stream);
    this.tails.delete(stream);
    fs.rmSync(this.file(stream, 1), { force: true });
    const dir = path.join(this.root, stream);
    for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) if (SEGMENT.test(name)) fs.rmSync(path.join(dir, name));
    if (fs.existsSync(dir) && !fs.readdirSync(dir).length) fs.rmdirSync(dir);
    syncDirectory(path.dirname(this.file(stream, 1)));
  }

  get(stream: string, seq: number): Commit | undefined {
    for (const commit of this.readBackward(stream, seq + 1)) return commit.seq === seq ? commit : undefined;
  }

  private open(stream: string): Tail {
    let tail = this.tails.get(stream);
    if (tail) return tail;
    const parts = stream.split("/");
    if (!parts.every(part => NAME.test(part) && part !== "." && part !== "..") || /^\d+$/.test(parts.at(-1)!)) throw new Error(`Invalid stream name: ${stream}`);
    const segments = this.segments(stream);
    const file = this.file(stream, segments.at(-1)!);
    const size = fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
    let end = size;
    // The last line was the last write. Torn or unreadable, it was never acknowledged.
    for (const { offset, line } of linesBackward(file, size, this.chunkBytes)) {
      if (!line.length && offset === size) continue;
      let whole = false;
      try { whole = offset + line.length < size && isCommit(JSON.parse(line.toString("utf8"))); } catch { /* torn */ }
      if (!whole) end = offset;
      break;
    }
    if (end < size && !this.readOnly) {
      fs.truncateSync(file, end);
    }
    tail = { segments, end, seq: 0 };
    this.tails.set(stream, tail);
    for (const commit of this.readBackward(stream)) { tail.seq = commit.seq; break; }
    return tail;
  }

  private segments(stream: string): number[] {
    const dir = path.join(this.root, stream);
    const later = fs.existsSync(dir)
      ? fs.readdirSync(dir).flatMap(name => SEGMENT.exec(name) ? [Number(SEGMENT.exec(name)![1])] : []).filter(n => n > 1).sort((a, b) => a - b)
      : [];
    return fs.existsSync(this.file(stream, 1)) || !later.length ? [1, ...later] : later;
  }

  private file(stream: string, segment: number): string {
    return segment === 1 ? path.join(this.root, `${stream}.jsonl`) : path.join(this.root, stream, `${String(segment).padStart(6, "0")}.jsonl`);
  }

  private segmentEnd(tail: Tail, index: number, file: string): number {
    return index === tail.segments.length - 1 ? tail.end : fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
  }

  private firstSeq(stream: string, tail: Tail, index: number): number | undefined {
    const file = this.file(stream, tail.segments[index]);
    for (const { offset, line } of linesForward(file, this.segmentEnd(tail, index, file), this.chunkBytes)) {
      const commit = this.parse(stream, file, offset, line);
      if (commit) return commit.seq;
    }
  }

  private parse(stream: string, file: string, offset: number, line: Buffer): Commit | undefined {
    if (!line.length) return;
    try {
      const commit = JSON.parse(line.toString("utf8"));
      if (isCommit(commit)) return commit;
      throw new Error("Not a commit");
    } catch (error) {
      this.onCorrupt?.({ stream, file, offset, error });
    }
  }
}
