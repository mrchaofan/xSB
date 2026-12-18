import assert from "node:assert/strict";
import { test } from "node:test";
import { takeClaudeByok } from "../src/claude-byok.ts";

const binding = { apiKey: "test-only-%$'&", baseUrl: "https://models.example", auth: "apiKey" };

for (const auth of ["apiKey", "bearer"]) test(`Claude BYOK sends the ${auth} key only through the SDK's session settings request`, async () => {
  const model = "org/model";
  const env = {
    XSB_CLAUDE_BYOK: JSON.stringify({ ...binding, auth, model }),
    ANTHROPIC_MODEL: "old", ANTHROPIC_API_KEY: "old", ANTHROPIC_AUTH_TOKEN: "old",
    ANTHROPIC_BASE_URL: "https://old.example", CLAUDE_CODE_USE_BEDROCK: "1",
    ANTHROPIC_CUSTOM_HEADERS: "Authorization: old", CLAUDE_CODE_OAUTH_TOKEN: "old",
  };
  const byok = takeClaudeByok(env)!;
  assert.equal(env.ANTHROPIC_MODEL, model);
  assert.equal(env.XSB_CLAUDE_BYOK, undefined);
  assert.ok(!JSON.stringify({ env, byok }).includes(binding.apiKey));
  const launch = { ...env, ...byok.route.env };
  assert.equal(launch.ANTHROPIC_BASE_URL, binding.baseUrl);
  assert.equal(launch.ANTHROPIC_CUSTOM_HEADERS, "");
  assert.equal(launch.CLAUDE_CODE_OAUTH_TOKEN, "");
  assert.equal(launch.CLAUDE_CODE_USE_BEDROCK, "0");
  assert.deepEqual(byok.route.settings, { apiKeyHelper: "", env: byok.route.env });
  const calls: unknown[] = [];
  await byok.apply({ async applyFlagSettings(settings) { calls.push(settings); } });
  assert.deepEqual(calls, [{ apiKeyHelper: "", env: {
    ...byok.route.env,
    ANTHROPIC_API_KEY: auth === "apiKey" ? binding.apiKey : "",
    ANTHROPIC_AUTH_TOKEN: auth === "bearer" ? binding.apiKey : "",
    ANTHROPIC_MODEL: model, ANTHROPIC_DEFAULT_SONNET_MODEL: model, CLAUDE_CODE_SUBAGENT_MODEL: model,
  } }]);
  assert.ok(!JSON.stringify(byok.route).includes(binding.apiKey));
});

test("Claude without BYOK keeps Ark or native settings, an omitted model leaves model selection alone", () => {
  const env = { ANTHROPIC_MODEL: "existing", XSB_ARK_API_KEY: "fake-ark" };
  const original = { ...env };
  assert.equal(takeClaudeByok(env), undefined);
  assert.deepEqual(env, original);
  const launch = { ...env, XSB_CLAUDE_BYOK: JSON.stringify(binding) };
  assert.equal(takeClaudeByok(launch)!.route.env.ANTHROPIC_MODEL, undefined);
  assert.equal(launch.ANTHROPIC_MODEL, env.ANTHROPIC_MODEL);
});

test("invalid Claude BYOK or a CLI refusing the override fails without exposing credentials", async () => {
  for (const value of [binding.apiKey, JSON.stringify({ ...binding, auth: "unknown" })]) {
    const env = { XSB_CLAUDE_BYOK: value };
    assert.throws(() => takeClaudeByok(env), { message: "Invalid xSB Claude BYOK settings" });
    assert.deepEqual(env, {});
  }
  const byok = takeClaudeByok({ XSB_CLAUDE_BYOK: JSON.stringify(binding) })!;
  await assert.rejects(byok.apply({ async applyFlagSettings() { throw Error(binding.apiKey); } }),
    (error: Error) => error.message.includes("Claude Code") && !error.message.includes(binding.apiKey));
});
