import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { boundedText, contentTokens, contextFile, contextOverflow, contextRef, textTokens } from "../src/context.ts";
import { Paths } from "../src/paths.ts";

test("bounded excerpts point to the exact original in the receiving agent's workspace files", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xsb-context-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const paths = new Paths(dir);
  for (const body of ["中文决定\n".repeat(20000), "\u0000".repeat(10000), JSON.stringify({ result: "x\n\t\"".repeat(10000), status: "completed" })]) {
    const excerpt = boundedText(paths, "a", body, 4000);
    const envelope = JSON.parse(excerpt);
    assert.ok(textTokens(excerpt) <= 4000);
    assert.match(envelope.context_ref, /^\.xsb2\/agents\/a\/context\/[0-9a-f]{64}\.txt$/);
    assert.equal(fs.readFileSync(path.join(dir, envelope.context_ref), "utf8"), body);
    const ref = path.basename(envelope.context_ref, ".txt");
    assert.equal(fs.existsSync(path.join(dir, contextFile("b", ref))), false);
  }
  assert.throws(() => contextFile("a", "../../secret"), /Invalid/);
});

test("small content is unchanged and references are stable", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xsb-context-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const paths = new Paths(dir);
  assert.equal(boundedText(paths, "a", "small", 4000), "small");
  const first = contextRef(paths, "a", "decision");
  assert.deepEqual(contextRef(paths, "a", "decision"), first);
  assert.equal(fs.readFileSync(first.file, "utf8"), "decision");
});

test("context estimates cover aggregate inputs and treat images independently of their encoded size", () => {
  const text = { type: "text" as const, text: "x".repeat(1000) };
  assert.equal(contentTokens([text, text]), 1000);
  assert.ok(contentTokens([{ type: "image", data: "a", mimeType: "image/png" }]) > contentTokens([text]));
  assert.ok(contextOverflow({ message: "ignored", data: { errorKind: "context_length_exceeded" } }));
  assert.ok(contextOverflow(new Error("Internal error: Prompt is too long")), "Claude");
  assert.ok(contextOverflow({ message: "Internal error", data: { message: "x", codexErrorInfo: "contextWindowExceeded" } }), "Codex, structured");
  assert.ok(contextOverflow("Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying."), "Codex, as text");
  assert.ok(contextOverflow(new Error("context window exceeded")));
  assert.equal(contextOverflow({ message: "Internal error", data: { codexErrorInfo: "usageLimitExceeded" } }), false);
  assert.equal(contextOverflow(new Error("Invalid request: unsupported option")), false);
  assert.equal(contextOverflow(new Error("Rate limit exceeded")), false);
});
