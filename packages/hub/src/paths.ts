/**
 * Where things live. The project directory is the one holding `.xsb3/` (docs/STORAGE.md 7); earlier layouts
 * (`.xsb2/`, `.xsb/`) are never read, changed or removed.
 *
 *   .xsb3/
 *     manifest.json                    project id, where it is, what a reader must understand (requires)
 *     config.json                      project settings (machine settings: ~/.xsb2_global/config.json)
 *     streams/project.jsonl            agents and the sessions they have
 *     streams/sessions/<sid>.jsonl     everything that happens in one session
 *     projections/<name>@<v>/…         snapshots of the views folded from the streams (a cache)
 *     blobs/<sha256>                   images, long inputs and handoffs; events hold only the hash
 *     agents/<id>/instructions.md      what this agent is (free text, user-edited)
 *     shared/                          a directory every backend session is also given (additionalDirectories)
 *     run/                             lock, pid, sockets, logs of the running hub
 */
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureDirectory, openManifest, writeManifest } from "@xsb/store";
import type { Manifest } from "@xsb/store";
import { globalDir } from "./config.ts";
import { lockFile } from "./lock.ts";

export type PathRef = { base: "project" | "data" | "external"; path: string };

export const DIR = ".xsb3";

/** Companion executables live next to the source or bundled module. */
export const shipped = (name: string): string => fileURLToPath(new URL(`../${name}/`, import.meta.url));

const roots = (value: unknown): string[] => Array.isArray(value) ? value.filter((p): p is string => typeof p === "string" && path.isAbsolute(p)) : [];
const rootsOf = (manifest?: Manifest): string[] => roots(manifest?.previousRoots);

function readManifest(dir: string): Manifest | undefined {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
    return value && typeof value.id === "string" && typeof value.root === "string" && path.isAbsolute(value.root) ? value : undefined;
  } catch { return; }
}

function dataDirIs(root: string, data: string): boolean {
  try { return path.relative(data, fs.realpathSync.native(path.join(root, DIR))) === ""; }
  catch { return false; }
}

/** `file` relative to `root`, if it is inside it. */
function inside(root: string, file: string): string | undefined {
  const relative = path.relative(root, file);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative) ? relative : undefined;
}

export function findProject(start = process.cwd()): string | null {
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(dir, DIR))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export class Paths {
  readonly project: string;
  readonly dir: string;
  moved = false;
  /** What `requires` names that this build does not understand: the project is then only read (`readOnly`). */
  missing: string[] = [];
  private manifest?: Manifest;

  constructor(project: string) {
    this.project = path.resolve(project);
    this.dir = path.join(this.project, DIR);
  }

  get readOnly(): boolean { return this.missing.length > 0; }

  /**
   * Record where the project is now (`manifest.json`): a project found elsewhere than it was recorded has moved
   * (`moved`), unless it is a copy, which takes a new identity. `siblingRoots`: other projects the desktop is opening.
   * A manifest that requires what this build does not know is left as it is.
   */
  prepare(siblingRoots: string[] = []): void {
    if (this.dir === globalDir()) throw new Error("The global configuration directory must differ from the project data directory");
    ensureDirectory(this.run);
    const release = lockFile(path.join(this.run, "manifest.lock"), 5000);
    if (!release) throw new Error(`Project manifest is busy: ${this.dir}`);
    try {
      const opened = openManifest(this.dir, { id: randomUUID(), root: this.project });
      const found = opened.manifest;
      this.missing = opened.missing;
      this.moved = found.root !== this.project;
      const previousRoots = [...new Set([...roots(found.previousRoots), ...(this.moved ? [found.root] : [])])];
      const id = this.isCopy(found.id, this.moved ? [found.root] : [], siblingRoots) ? randomUUID() : found.id;
      this.manifest = { ...found, id, root: this.project, previousRoots };
      if (!this.readOnly && JSON.stringify(this.manifest) !== JSON.stringify(found)) writeManifest(this.dir, this.manifest);
    } finally { release(); }
  }

  /**
   * Whether this project is a copy of one at `roots` or `siblingRoots` that still owns the id in another data directory.
   * A sibling the desktop is opening is checked even if its own hub has not yet updated its root.
   */
  isCopy(id: string, roots: string[], siblingRoots: string[]): boolean {
    const here = fs.realpathSync.native(this.dir);
    return [...new Set([...roots, ...siblingRoots])].some(root => {
      try {
        const other = fs.realpathSync.native(path.join(root, DIR));
        if (!path.relative(here, other)) return false;
        const owner = readManifest(other);
        if (!owner || owner.id !== id) return false;
        // A copy opened just before its source may still have the original UUID on disk.
        if (siblingRoots.includes(root)) return ![owner.root, ...rootsOf(owner)].some(origin => dataDirIs(origin, here));
        return dataDirIs(owner.root, other);
      } catch { return false; }
    });
  }

  private read(): Manifest | undefined { return this.manifest ?? readManifest(this.dir); }
  get projectId(): string { return this.read()?.id ?? this.project; }
  get previousRoots(): string[] { return rootsOf(this.read()); }

  reference(file: string): PathRef {
    for (const [base, root] of [["data", this.dir], ["project", this.project]] as const) {
      const relative = inside(root, file);
      if (relative !== undefined) return { base, path: relative || "." };
    }
    return { base: "external", path: file };
  }

  resolveStored(value: string | PathRef): string {
    if (typeof value === "string") {
      if (inside(this.project, value) !== undefined) return path.resolve(value);
      for (const root of this.previousRoots) {
        const relative = inside(root, value);
        if (relative !== undefined) return path.resolve(this.project, relative);
      }
      return path.resolve(this.project, value);
    }
    if (!value || typeof value.path !== "string" || !["project", "data", "external"].includes(value.base)) throw new Error("Invalid stored path");
    if (value.base === "external") {
      if (!path.isAbsolute(value.path)) throw new Error("External paths must be absolute");
      return value.path;
    }
    if (path.isAbsolute(value.path) || value.path.split(/[\\/]/).includes("..")) throw new Error("Stored path escapes its root");
    return path.resolve(value.base === "data" ? this.dir : this.project, value.path);
  }

  get config(): string { return path.join(this.dir, "config.json"); }
  get shared(): string { return path.join(this.dir, "shared"); }
  get run(): string { return path.join(this.dir, "run"); }
  /** Who the running hub is; its word counts only while `hubLock` is held. */
  get hubInfo(): string { return path.join(this.run, "hub.json"); }
  /** Held by the project's hub for as long as its process lives (lock.ts). */
  get hubLock(): string { return path.join(this.run, "hub.lock"); }
  /** Left by whoever stopped the hub: do not pick up what was unfinished (`stopHub`). */
  get abandonMark(): string { return path.join(this.run, "abandon"); }
  get hubLog(): string { return path.join(this.run, "hub.log"); }
  /** Where the side panel's browser saves downloads. */
  get downloads(): string { return path.join(this.dir, "downloads"); }

  /** Unix socket paths are limited to ~104 bytes; a deep project falls back to the temp dir. */
  socket(name: "acp" | "mcp"): string {
    const local = path.join(this.run, `${name}.sock`);
    if (Buffer.byteLength(local) < 100) return local;
    const tag = createHash("sha1").update(this.project).digest("hex").slice(0, 12);
    return path.join(os.tmpdir(), `xsb-${tag}-${name}.sock`);
  }

  agentDir(id: string): string { return path.join(this.dir, "agents", id); }
  instructions(id: string): string { return path.join(this.agentDir(id), "instructions.md"); }
  get streams(): string { return path.join(this.dir, "streams"); }
  get projections(): string { return path.join(this.dir, "projections"); }
  get blobs(): string { return path.join(this.dir, "blobs"); }
  /** The hub's events for people (audit.ts), never read back. */
  get audit(): string { return path.join(this.run, "audit.jsonl"); }

  /** Project-relative, as a backend is given it: it stays valid when the project moves. */
  static blobDir = path.posix.join(DIR, "blobs");
  static blobFile = (sha: string): string => {
    if (!/^[a-f0-9]{64}$/.test(sha)) throw new Error("Invalid context reference.");
    return path.posix.join(Paths.blobDir, sha);
  };
}
