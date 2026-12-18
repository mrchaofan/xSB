type FlagSettings = { apiKeyHelper: string; env: Record<string, string> };

/** Consume the desktop binding once in the Claude ACP process, before it starts any children. */
export function takeClaudeByok(env: NodeJS.ProcessEnv) {
  const encoded = env.XSB_CLAUDE_BYOK;
  delete env.XSB_CLAUDE_BYOK;
  if (encoded === undefined) return;

  let binding;
  try { binding = JSON.parse(encoded); }
  catch { throw new Error("Invalid xSB Claude BYOK settings"); } // JSON.parse can echo the input.
  if (typeof binding?.apiKey !== "string" || !binding.apiKey || typeof binding.baseUrl !== "string" || !binding.baseUrl ||
      (binding.auth !== "apiKey" && binding.auth !== "bearer") || (binding.model !== undefined && typeof binding.model !== "string"))
    throw new Error("Invalid xSB Claude BYOK settings");

  const { apiKey, baseUrl, auth, model }: { apiKey: string; baseUrl: string; auth: "apiKey" | "bearer"; model?: string } = binding;
  const key = auth === "apiKey" ? "ANTHROPIC_API_KEY" : "ANTHROPIC_AUTH_TOKEN";
  // The ACP model picker reads its own process environment as well as the CLI's model list.
  if (model) env.ANTHROPIC_MODEL = model;

  // Claude loads user/project env after process env. Use the adapter's provider settings
  // tier to pin the route above both. The SDK may put these settings on the command line.
  const routeEnv: Record<string, string> = {
    ANTHROPIC_BASE_URL: baseUrl,
    ANTHROPIC_CUSTOM_HEADERS: "",
    ANTHROPIC_API_KEY: "",
    ANTHROPIC_AUTH_TOKEN: "",
    CLAUDE_CODE_OAUTH_TOKEN: "",
    CLAUDE_CODE_USE_BEDROCK: "0",
    CLAUDE_CODE_USE_VERTEX: "0",
    CLAUDE_CODE_USE_FOUNDRY: "0",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    [key]: "xsb-pending",
    ...(model && {
      ANTHROPIC_MODEL: model,
      ANTHROPIC_DEFAULT_OPUS_MODEL: model,
      ANTHROPIC_DEFAULT_SONNET_MODEL: model,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
      CLAUDE_CODE_SUBAGENT_MODEL: model,
    }),
  };
  return {
    route: { env: routeEnv, settings: { apiKeyHelper: "", env: routeEnv } },
    // The adapter waits for this stdin control request before any model traffic. Its
    // existing failure path closes the query if the CLI refuses the session override.
    async apply(query: { applyFlagSettings(settings: FlagSettings): Promise<void> }) {
      try { await query.applyFlagSettings({ apiKeyHelper: "", env: { ...routeEnv, [key]: apiKey } }); }
      catch { throw new Error("Claude Code could not apply the xSB API key. Check your BYOK settings and update Claude Code."); }
    },
  };
}
