/**
 * `manifest.json`: the project's identity and what a reader must understand to open it.
 *
 * `format` stays 1 for good; changes are expressed as new events, upcasters and projector versions. Only a change
 * none of those can express goes into `requires`, and a build that does not know an entry there opens the project
 * read-only rather than refusing it. Fields this build does not know are kept as read, so writing the manifest
 * back never drops what a newer build put there.
 */
import fs from "node:fs";
import path from "node:path";
import { atomicWrite } from "./files.ts";

export type Manifest = { format: number; id: string; root: string; requires: unknown[]; [field: string]: unknown };
export type OpenedManifest = { manifest: Manifest; readOnly: boolean; missing: string[] };

/** The `requires` entries this build understands. A feature that needs one adds it here at startup. */
export const FEATURES = new Set<string>();

const FILE = "manifest.json";

/** Read the manifest of `dir`, creating it from `fresh` for a new project. */
export function openManifest(dir: string, fresh: { id: string; root: string }): OpenedManifest {
  let text: string;
  try { text = fs.readFileSync(path.join(dir, FILE), "utf8"); } catch (error: any) {
    if (error?.code !== "ENOENT") throw error;
    const manifest: Manifest = { format: 1, id: fresh.id, root: fresh.root, requires: [] };
    writeManifest(dir, manifest);
    return { manifest, readOnly: false, missing: [] };
  }
  const manifest = JSON.parse(text);
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest) || typeof manifest.id !== "string") throw new Error("Invalid manifest");
  const requires: unknown[] = manifest.requires === undefined ? [] : Array.isArray(manifest.requires) ? manifest.requires : [manifest.requires];
  const missing = requires
    .filter(entry => typeof entry !== "string" || !FEATURES.has(entry))
    .map(entry => typeof entry === "string" ? entry : JSON.stringify(entry));
  if (manifest.format !== 1) missing.push(`format ${JSON.stringify(manifest.format)}`);
  return { manifest, readOnly: missing.length > 0, missing };
}

export function writeManifest(dir: string, manifest: Manifest): void {
  atomicWrite(path.join(dir, FILE), JSON.stringify(manifest, null, 2) + "\n");
}
