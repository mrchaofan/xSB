import { codexQuestionConfig } from "@xsb/hub/codex-config";

/** Called in the desktop's Codex ACP process before the adapter reads its environment. */
export function configureCodexProvider(env: NodeJS.ProcessEnv): void {
  const byok = env.XSB_CODEX_BYOK;
  const ark = env.XSB_ARK_CODEX_CONFIG;
  delete env.XSB_CODEX_BYOK;
  delete env.XSB_ARK_CODEX_CONFIG;
  if (byok === undefined) {
    if (ark) env.CODEX_CONFIG = codexQuestionConfig(env.CODEX_CONFIG, JSON.parse(ark));
    return;
  }

  // JSON.parse errors can quote the input. The hub records this process's stderr.
  let binding;
  try { binding = JSON.parse(byok); }
  catch { throw new Error("Invalid xSB Codex BYOK settings"); }
  if (typeof binding?.apiKey !== "string" || !binding.apiKey || typeof binding.baseUrl !== "string" || !binding.baseUrl ||
      (binding.model !== undefined && typeof binding.model !== "string")) throw new Error("Invalid xSB Codex BYOK settings");

  // codex-acp logs CODEX_CONFIG and passes the selected provider to app-server on
  // its command line. Only the variable name belongs in that configuration.
  const provider = "xsb-byok";
  env.CODEX_CONFIG = codexQuestionConfig(env.CODEX_CONFIG, {
    ...(binding.model && { model: binding.model }),
    model_provider: provider,
    model_providers: { [provider]: { name: "xSB BYOK", base_url: binding.baseUrl, env_key: "XSB_CODEX_API_KEY", wire_api: "responses" } },
  });
  // The adapter also consults MODEL_PROVIDER when it starts and resumes a thread.
  env.MODEL_PROVIDER = provider;
  for (const name of ["XSB_ARK_API_KEY", "DEFAULT_AUTH_REQUEST", "OPENAI_BASE_URL", "OPENAI_API_KEY", "CODEX_API_KEY"]) delete env[name];
  env.XSB_CODEX_API_KEY = binding.apiKey;
}
