/** Shared admission and retrieval for content the hub puts in model context. Original data stays on disk. */
import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { errorMessage } from "@xsb/protocol";
import type { ContentBlock } from "@xsb/protocol";
import { backendLimits } from "./config.ts";
import { DIR, type Paths } from "./paths.ts";

/**
 * The backend refused the context as too long. Claude says "Prompt is too long"; Codex marks it
 * `codexErrorInfo: "contextWindowExceeded"` and says it "ran out of room in the model's context window".
 */
export function contextOverflow(error: unknown): boolean {
  const data = (error as { data?: { errorKind?: string; codexErrorInfo?: unknown } } | null)?.data;
  return data?.errorKind === "context_length_exceeded" || data?.errorKind === "prompt_too_long" || data?.codexErrorInfo === "contextWindowExceeded" ||
    /\bprompt is too long\b|\bcontext (?:window|length)(?: is)? (?:exceeded|too (?:long|large))\b|\bmaximum context length\b|\bran out of room in the model's context window\b/i.test(errorMessage(error));
}

/** Conservative estimate, not a claim about the backend tokenizer. Images have a separate allowance. */
export const textTokens = (value: string): number => Math.ceil(Buffer.byteLength(value, "utf8") / 2);
export function contentTokens(content: ContentBlock[]): number {
  return content.reduce((sum, block) => sum + (block.type === "image" ? 8192 : block.type === "text" ? textTokens(block.text ?? "") : textTokens(JSON.stringify(block))), 0);
}

/** The context limits of a backend (config.ts, `BACKEND_LIMITS`). */
export function contextPolicy(backend: string) {
  const limits = backendLimits(backend);
  return {
    promptTokens: limits.promptTokens,
    outputTokens: limits.toolOutputTokens,
    reserveTokens: limits.contextReserveTokens,
    recoveryAttempts: limits.contextRecoveryAttempts,
    sessionTokens: limits.sessionTokens,
  };
}

/** Paths given to a backend stay relative to its workspace when a project moves. */
export function contextDirectory(agentId: string): string {
  return path.posix.join(DIR, "agents", agentId, "context");
}

export function contextFile(agentId: string, ref: string): string {
  if (!/^[a-f0-9]{64}$/.test(ref)) throw new Error("Invalid context reference.");
  return path.posix.join(contextDirectory(agentId), `${ref}.txt`);
}

/** Content-addressed, scoped to the receiving agent. Never overwrite or delete the original during compaction. */
export function contextRef(paths: Paths, agentId: string, value: string) {
  const ref = createHash("sha256").update(value).digest("hex");
  const relativeFile = contextFile(agentId, ref);
  const file = path.join(paths.project, relativeFile);
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  if (fs.existsSync(file)) return { ref, file, relativeFile };
  const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  const fd = fs.openSync(temporary, "wx", 0o600);
  try { fs.writeFileSync(fd, value); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  try { fs.renameSync(temporary, file); }
  finally { fs.rmSync(temporary, { force: true }); }
  // Windows cannot open/fsync a directory. The file itself is already flushed before the atomic rename.
  if (process.platform !== "win32") {
    const directory = fs.openSync(dir, "r");
    try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
  }
  return { ref, file, relativeFile };
}

/** A valid envelope even if the original was JSON; preserves both the opening and final result/receipt. */
export function boundedText(paths: Paths, agentId: string, value: string, tokens: number): string {
  if (textTokens(value) <= tokens) return value;
  const { relativeFile } = contextRef(paths, agentId, value);
  // Two excerpts, each code unit can occupy six JSON bytes (e.g. a NUL escaped as \\u0000).
  const take = Math.max(0, Math.floor((tokens * 2 - 700) / 12));
  return JSON.stringify({ excerpt: value.slice(0, take), ending: take ? value.slice(-take) : "", context_ref: relativeFile, total_chars: value.length,
    notice: "If you need an omitted detail, use your file tools to read the relevant part of context_ref in the working directory." });
}
