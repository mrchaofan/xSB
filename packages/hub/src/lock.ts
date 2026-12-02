/**
 * A file lock the OS holds for a process: gone the moment its holder is, so nothing is left to be judged stale. Node
 * has no flock; the one file lock its standard library reaches is SQLite's exclusive transaction (fcntl on POSIX,
 * LockFileEx on Windows) on an empty database that is the lock and nothing else.
 */
import fs from "node:fs";
import { createRequire } from "node:module";

// Load SQLite only when taking or probing an existing lock; Node 22 warns on loading it.
const require = createRequire(import.meta.url);
const sqlite = (): typeof import("node:sqlite") => require("node:sqlite");

/** SQLite's "the file is locked by another connection". */
const isBusy = (e: unknown): boolean => (e as { errcode?: number }).errcode === 5;

/** Waits up to `waitMs`. Answers how to give it back, or null when another process still holds it. */
export function lockFile(file: string, waitMs: number): (() => void) | null {
  const db = new (sqlite().DatabaseSync)(file, { timeout: waitMs });
  try {
    db.exec("BEGIN EXCLUSIVE");
    return () => db.close();
  } catch (e) {
    db.close();
    if (isBusy(e)) return null;
    throw e;
  }
}

export function isLocked(file: string): boolean {
  if (!fs.existsSync(file)) return false;
  const db = new (sqlite().DatabaseSync)(file, { timeout: 0, readOnly: true });
  try {
    db.prepare("SELECT count(*) FROM sqlite_master").get(); // reading needs the file shared, which its holder refuses
    return false;
  } catch (e) {
    if (isBusy(e)) return true;
    throw e;
  } finally {
    db.close();
  }
}
