/** Shared admission and retrieval for content the hub puts in model context. Original data stays on disk. */
import { errorMessage } from "@xsb/protocol";
import type { Blobs } from "@xsb/store";
import type { ContentBlock } from "@xsb/protocol";
import { Paths } from "./paths.ts";

/** The backend refused the context as too long, in Claude's or Codex's words. */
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

/** Kept whole in the project's blobs, which the backend reads with its file tools at `relativeFile`. */
export function contextRef(blobs: Blobs, value: string): { ref: string; relativeFile: string } {
  const ref = blobs.put(value);
  return { ref, relativeFile: Paths.blobFile(ref) };
}

/** A valid envelope even if the original was JSON; preserves both the opening and final result/receipt. */
export function boundedText(blobs: Blobs, value: string, tokens: number): string {
  if (textTokens(value) <= tokens) return value;
  const { relativeFile } = contextRef(blobs, value);
  // Two excerpts, each code unit can occupy six JSON bytes (e.g. a NUL escaped as \\u0000).
  const take = Math.max(0, Math.floor((tokens * 2 - 700) / 12));
  return JSON.stringify({ excerpt: value.slice(0, take), ending: take ? value.slice(-take) : "", context_ref: relativeFile, total_chars: value.length,
    notice: "If you need an omitted detail, use your file tools to read the relevant part of context_ref in the working directory." });
}
