/**
 * Content-addressed blobs: large content (images, long inputs, handoff text) lives here and events carry only the
 * sha256. A name is its content, so a blob is written once and never changes; writing it again is a no-op.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { atomicWrite } from "./files.ts";

const SHA256 = /^[0-9a-f]{64}$/;

export class Blobs {
  private dir: string;

  constructor(dir: string) { this.dir = dir; }

  put(bytes: Uint8Array | string): string {
    const data = typeof bytes === "string" ? Buffer.from(bytes) : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const sha = createHash("sha256").update(data).digest("hex");
    const file = this.file(sha);
    if (!fs.existsSync(file)) atomicWrite(file, data);
    return sha;
  }

  get(sha: string): Buffer | undefined {
    try { return fs.readFileSync(this.file(sha)); } catch (error: any) {
      if (error?.code === "ENOENT") return;
      throw error;
    }
  }

  has(sha: string): boolean { return fs.existsSync(this.file(sha)); }

  private file(sha: string): string {
    if (!SHA256.test(sha)) throw new Error(`Invalid blob hash: ${sha}`);
    return path.join(this.dir, sha);
  }
}
