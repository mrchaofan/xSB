import { configureCodexProvider } from "./codex-byok.ts";

configureCodexProvider(process.env);
await import("@agentclientprotocol/codex-acp");
