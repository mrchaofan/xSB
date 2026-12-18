import assert from "node:assert/strict";
import { test } from "node:test";
import { configureCodexProvider } from "../src/codex-byok.ts";

const binding = { apiKey: "test-only-%$'&", baseUrl: "https://models.example/v1" };
const ark = JSON.stringify({ model_provider: "xsb-ark", model: "ark-code-latest", model_providers: { "xsb-ark": { env_key: "XSB_ARK_API_KEY" } } });

test("Codex BYOK overrides only the selected provider and keeps the key out of the logged config", () => {
  const inherited = {
    model: "old", model_provider: "local", features: { fast_mode: false },
    model_providers: { local: { name: "Local" }, "xsb-byok": { base_url: "https://stale.example" } },
    "model_providers.xsb-byok.env_key": "OLD_KEY", "features.default_mode_request_user_input": false,
  };
  const env: NodeJS.ProcessEnv = {
    CODEX_CONFIG: JSON.stringify(inherited), MODEL_PROVIDER: "local", DEFAULT_AUTH_REQUEST: "old",
    XSB_ARK_CODEX_CONFIG: ark, XSB_ARK_API_KEY: "old", OPENAI_BASE_URL: "https://old.example",
    OPENAI_API_KEY: "old", CODEX_API_KEY: "old", XSB_CODEX_BYOK: JSON.stringify({ ...binding, model: "org/model" }),
  };
  configureCodexProvider(env);
  assert.equal(env.MODEL_PROVIDER, "xsb-byok");
  assert.equal(env.XSB_CODEX_API_KEY, binding.apiKey);
  assert.deepEqual(Object.keys(env).sort(), ["CODEX_CONFIG", "MODEL_PROVIDER", "XSB_CODEX_API_KEY"]);
  assert.ok(!env.CODEX_CONFIG!.includes(binding.apiKey));
  assert.deepEqual(JSON.parse(env.CODEX_CONFIG!), {
    model: "org/model", model_provider: "xsb-byok", features: { fast_mode: false, default_mode_request_user_input: true },
    model_providers: {
      local: inherited.model_providers.local,
      "xsb-byok": { name: "xSB BYOK", base_url: binding.baseUrl, env_key: "XSB_CODEX_API_KEY", wire_api: "responses" },
    },
  });
});

test("an omitted model leaves the configured model or Codex default intact", () => {
  for (const model of ["custom-model", undefined]) {
    const env = { XSB_CODEX_BYOK: JSON.stringify(binding), CODEX_CONFIG: JSON.stringify({ model }) };
    configureCodexProvider(env);
    assert.equal(JSON.parse(env.CODEX_CONFIG).model, model);
  }
});

test("invalid BYOK is rejected without disclosing the key or falling back to Ark", () => {
  for (const value of [binding.apiKey, JSON.stringify({ apiKey: binding.apiKey })]) {
    const env: NodeJS.ProcessEnv = { XSB_CODEX_BYOK: value, XSB_ARK_CODEX_CONFIG: ark };
    assert.throws(() => configureCodexProvider(env), { message: "Invalid xSB Codex BYOK settings" });
    assert.deepEqual(env, {});
  }
});

test("Codex without BYOK keeps the launcher's Ark or native settings", () => {
  const env: NodeJS.ProcessEnv = { OPENAI_BASE_URL: "https://existing.example/v1", CODEX_CONFIG: '{"model":"local"}' };
  const original = { ...env };
  configureCodexProvider(env);
  assert.deepEqual(env, original);
  env.XSB_ARK_CODEX_CONFIG = ark;
  env.XSB_ARK_API_KEY = "fake-ark";
  configureCodexProvider(env);
  assert.equal(env.XSB_ARK_CODEX_CONFIG, undefined);
  assert.equal(env.XSB_ARK_API_KEY, "fake-ark");
  assert.equal(JSON.parse(env.CODEX_CONFIG!).model_provider, "xsb-ark");
  assert.equal(env.XSB_CODEX_API_KEY, undefined);
});
