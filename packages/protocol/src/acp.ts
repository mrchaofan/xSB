/**
 * The slice of ACP v2 (the draft the official agents serve: claude-agent-acp, codex-acp) the system reads or
 * writes. Everything else passes through untouched, so the types stay loose on purpose: nobody may drop fields
 * it does not know.
 *
 * The parts of v2 the system is built on:
 *   - `session/prompt` answers `{ messageId }` once the message is inserted into the conversation, not when the
 *     work is done; a prompt sent while the agent works is inserted when the agent can take it (steered at once,
 *     or held). A prompt cancelled before its insertion is answered with -32800 (`RpcError.cancelled`).
 *   - Work is reported by `state_update`: `running`, `requires_action`, and `idle` with the reason it stopped.
 *   - `session/cancel` stops the foreground work and the prompts not inserted yet.
 */
export const PROTOCOL_VERSION = 2;

export type Meta = Record<string, unknown>;

export type ContentBlock = { type: string; text?: string; uri?: string; name?: string; annotations?: { audience?: string[] | null; [k: string]: unknown } | null; _meta?: Meta; [k: string]: unknown };

/** ACP v2 content intended for the model alone, including within a mixed user prompt. */
export function assistantOnly(block: ContentBlock): ContentBlock {
  return { ...block, annotations: { ...block.annotations, audience: ["assistant"] } };
}

export function isAssistantOnly(block: ContentBlock): boolean {
  const audience = block.annotations?.audience;
  return Array.isArray(audience) && audience.includes("assistant") && !audience.includes("user");
}

export type McpServer =
  | { type: "stdio"; name: string; command: string; args?: string[]; env?: { name: string; value: string }[]; _meta?: Meta }
  | { type: "http"; name: string; url: string; headers?: { name: string; value: string }[]; _meta?: Meta };

export type SessionUpdate = { sessionUpdate: string; _meta?: Meta; [k: string]: any };

/** A plan entry (`plan_update` of type `items`): agents send `pending`, `in_progress`, `completed` or `cancelled`. */
export type PlanEntry = { content: string; status: string; priority?: string; _meta?: Meta };
/**
 * A plan the agent shows, whole (`plan_update`), until it replaces or removes it (`plan_removed`): a checklist
 * (`items`) or Markdown. Other types are kept as sent.
 */
export type Plan = { type: string; planId: string; entries?: PlanEntry[]; content?: string; path?: string | null; _meta?: Meta; [k: string]: unknown };
/**
 * A Markdown plan (Claude's approved ExitPlanMode plan, a Codex Plan mode proposal) is something the agent said: it
 * stays in the conversation where it came (`markdownPlanKey`), and `plan_removed` does not take it out. Other plans
 * are to-dos that show while the backend session holds them.
 */
export const isMarkdownPlan = (u: SessionUpdate): boolean => u.sessionUpdate === "plan_update" && u.plan?.type === "markdown";

export type StopReason = "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled" | "error";
export type SessionState = "idle" | "running" | "requires_action";
/** `state_update`; `error` comes with the stop reason `error`, as a JSON-RPC error object. */
export type StateUpdate = { sessionUpdate: "state_update"; state: SessionState; background?: Record<string, any>[] | null; stopReason?: StopReason | null; error?: { code: number; message: string; data?: unknown } | null; _meta?: Meta };
export const isStateUpdate = (u: SessionUpdate): u is StateUpdate => u.sessionUpdate === "state_update";

export type PermissionOption = { optionId: string; name: string; kind: string };

export type PermissionRequest = {
  sessionId: string;
  title: string;
  description?: string | null;
  subject?: { type: string; toolCall?: { toolCallId: string; title?: string | null; name?: string | null; [k: string]: unknown }; [k: string]: unknown } | null;
  options: PermissionOption[];
  _meta?: Meta;
};

export type PermissionResponse = { outcome: { outcome: "cancelled" } | { outcome: "selected"; optionId: string } };

export type FormElicitationRequest = {
  mode: "form";
  sessionId: string;
  toolCallId?: string;
  message: string;
  requestedSchema: { type: "object"; properties: Record<string, any>; required?: string[]; [k: string]: unknown };
  _meta?: Meta;
};
export type UrlElicitationRequest = ({ sessionId: string; toolCallId?: string } | { requestId: string | number }) & {
  mode: "url"; elicitationId: string; url: string; message: string; _meta?: Meta;
};
export type ElicitationRequest = FormElicitationRequest | UrlElicitationRequest;
export type AuthMethod = { type: "agent" | "terminal" | string; methodId: string; name: string; description?: string | null; args?: string[]; env?: { name: string; value: string }[]; [key: string]: unknown };
export type AvailableCommand = { type: "command" | "skill" | string; name: string; description: string; [key: string]: unknown };
export type PromptSuggestion = { prompt: ContentBlock[]; _meta?: Meta };
export type ElicitationResponse = { action: "accept" | "decline" | "cancel"; content?: Record<string, unknown> };

export type Implementation = { name: string; title?: string | null; version: string };

export type AgentCapabilities = {
  session?: {
    prompt?: { image?: object | null; audio?: object | null; embeddedContext?: object | null; skill?: { inline?: object | null } | null } | null;
    mcp?: { stdio?: object | null; http?: object | null } | null;
    additionalDirectories?: object | null;
    systemPrompt?: { mode?: object | null } | null;
    [k: string]: unknown;
  } | null;
  _meta?: Meta | null;
  [k: string]: unknown;
};

export type ClientCapabilities = {
  session?: { promptSuggestions?: object | null; commands?: { skill?: object | null } | null } | null;
  auth?: { terminal?: object | null; [k: string]: unknown } | null;
  elicitation?: { form?: object | null; url?: object | null; [k: string]: unknown } | null;
  _meta?: Meta | null;
  [k: string]: unknown;
};
export type InitializeRequest = { protocolVersion: number; info: Implementation; capabilities?: ClientCapabilities; _meta?: Meta | null };
export type InitializeResponse = { protocolVersion: number; info: Implementation; capabilities?: AgentCapabilities; authMethods?: AuthMethod[]; _meta?: Meta | null };

export type PromptResponse = { messageId: string };

export const text = (value: string): ContentBlock => ({ type: "text", text: value });

/** Plain text of a prompt; non-text blocks are named, not dropped. */
export function textOf(blocks: ContentBlock[]): string {
  return blocks
    .map((b) => {
      if (b.type === "text") return b.text as string;
      if (b.type === "resource_link") return `[${b.name ?? b.uri}](${b.uri})`;
      return `[${b.type}]`;
    })
    .join("\n");
}
