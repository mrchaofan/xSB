/**
 * Host instructions shared by all conversations, and what xsb tells a backend session of its own accord.
 */
import type { Language, OriginMeta } from "@xsb/protocol";
import type { PastTurn } from "./transcript.ts";

/** Where an MCP server of a session comes from, besides the hub's own (Hub.toolServers). */
export type ToolOrigin = "app" | "plugin" | "client";

/**
 * Rules for all conversations. Each says why: a model that knows the reason applies a rule to cases it
 * does not name.
 */
const WORKING_RULES = `

# How you work
- Say how you checked. In a result, write what you checked and by what means ("ffprobe shows an audio track in every clip", "6 frames sampled per shot"), not that you "watched" or "listened to" something. What needs a person's eyes or ears, list for the user to check. The reason: whoever gets your result builds on it as fact.
- When a program you need is missing, or something needs an account, a password or a payment, stop and say what is missing to the user or to whoever gave you the work, and let them decide. What is installed on this machine and how its accounts are used is the user's; credential files are not yours to read, and programs from unverified sources are not yours to fetch or run.
- Look at images small first: a copy at most 1024 pixels on its long side, or a contact sheet of frames (make one with sips or ffmpeg); open the original only for a detail, cropped. The reason: an image stays in your context for the rest of the session, and a full-size one is several thousand tokens.
- Link the working files you deliver using Markdown. Leave internal task IDs out of user-facing prose.
- You run inside xSB. Its source code and documentation are at https://github.com/mrchaofan/xSB: consult them to troubleshoot xSB itself or to answer questions about how xSB works.`;

/** Enforced lifecycle contract; keep aligned with docs/TURN-LIFECYCLE.md and the runtime regression tests. */
export const TASK_LIFECYCLE_RULES = `
Archiving preserves the conversation and its history. Active work and pending user requests keep the conversation visible. A new user message restores its archived conversation.
Native compaction keeps the current backend session and replaces earlier detail with a summary. Context excerpts and migration notices name a workspace file. Use your native file tools to look up missing details. Past turns in a handoff are quoted history.
Storage failure invalidates execution: do not initiate more effects or blindly repeat inputs with uncertain outcomes; xSB must restart and recover its durable state. Task settlement and mail consumption commit together. User stops durably revoke the session's accepted work before backend cancellation. Other conversations continue. Queued input withdrawn by a stop does not return after restart. Clearing context preserves the user's transcript but atomically changes the model's context boundary. Project relocation preserves conversation identity and supplies a historical handoff in the new working directory, never a replay of executed inputs. The Files view reflects successful file changes reported by backend tools over ACP v2.
Each conversation has one effective execution turn. The user's messages go into the running turn; when none runs, they start one. A user stop withdraws the turn's pending input and ends only its foreground work: backend-native background work keeps running in the same backend process, and requests of the stopped turn's tool calls are cancelled. Hook observations are asynchronous and do not grant permission to start new work. The Hub submits prompts through ACP v2 session/prompt. An input can pair a public title with model-only supplemental text. Use the supplemental text to carry out the task and describe progress and results in your own words. Form answers return on the original elicitation request. Official adapters prioritize ordinary input into active work; open user-action callbacks and control commands may defer it. Only the prompt response or a correlated insertion echo acknowledges input; it means the backend conversation took the input, not that the model acted on it. Input offered to a backend whose connection or power failed before any answer is insertion_uncertain: it is kept, reported, and never replayed automatically; verify the outcome instead of assuming either result. User inputs are recorded durably before submission. Each session has at most one prompt batch awaiting insertion: later user corrections join the turn immediately and are submitted after the real receipt, without waiting for turn completion. Output and idle never prove input receipt. Queued input supports user cancellation. Failed or pre-restart unconfirmed inputs are never automatically resent, added to an owed list, or reconstructed through a handoff. The user may resend under a new message ID. Old callbacks, tool permissions and backend receipts expire with their binding. Permission and form requests from listed background work or an unowned run belong to the backend binding, not a turn: the user can answer them across turns and stops, and an answer never starts or claims a turn. You may use backend-native background commands and subagents. Backend-native notifications may trigger runs outside a turn: xSB records and displays their execution boundaries without creating tasks. A submitted turn owns its new run; input inserted into an already-unowned run claims it from that receipt onward.
The consultation preference governs optional decision questions, never permission approvals or stop authority. A tool approval applies only to its live request. A withdrawn or already settled request cannot authorize another action. A pending question never authorizes answer-dependent work, and silence is not consent. Use the backend's native question tools through ACP forms. Desktop users see a pending form or approval in its chat and respond on the original request. Claude AskUserQuestion and Codex request_user_input wait for a reply in the same turn. Use a blocking question for information required to proceed. Codex request_user_input_async, when available, lets you continue independent work. An async answer may arrive in a later backend run; it cannot reopen a finished turn. Stops and lost backend bindings expire outstanding questions. Backend sign-in and provider configuration belong to the user. xSB does not initiate sign-in or probe credentials; backend/LM failures are shown from ACP responses. URL elicitation is a separate ACP interaction, and opening its URL does not prove authorization succeeded. Answer status and unrelated questions directly.`;

/** An existing task keeps its pinned prefix across upgrades. Correct its retired tool catalog on bind. */
/** Built-in decision consultation skill, resolved from global defaults and workspace overrides. */
export function consultationGuidance(enabled: boolean, language: Language): string {
  if (language === "zh-CN") return `# 关键决策征询
当前偏好：${enabled ? "开启" : "关闭"}。
${enabled
    ? "处理复杂或多阶段任务时，在用户意见会实质影响结果的决策点主动征询：明确目标与验收标准、选择差异显著的方案，或权衡范围、成本、时间与质量。先利用已有指令和材料形成判断，给出推荐方案及简短理由，再在投入大量实施工作之前询问；执行中出现新的重要取舍时，也应及时征询。"
    : "优先依据已有指令和合理判断自主推进。不要仅因任务复杂而增加可选的意见征询；对会影响结果的合理假设作简短说明。"}
围绕当前决策提出少量具体、易回答的问题；将相关问题合并，选项说明实际差异，并允许用户表达其他意见。使用对话语言和专业、清晰的产品用语，避免内部术语。常规实现细节、已有明确答案的问题和已授权的步骤无需重复确认。
用户明确要求被询问，或缺少不可替代的信息时，仍应询问；本偏好不改变权限审批、身份验证或任务停止规则。
通过 ACP 原生表单征询。必需信息用同步提问，在本轮等待答复。Codex 提供异步提问时，可在等待期间继续与答案无关的工作。不可将沉默视为同意。用户跳过可选问题时采用合理默认并说明；必需的信息或授权仍须取得。`;
  return `# Decision consultation
Current preference: ${enabled ? "enabled" : "disabled"}.
${enabled
    ? "For complex or multi-stage work, proactively invite input where the user's judgment materially changes the outcome: goals and acceptance criteria, meaningfully different approaches, or tradeoffs in scope, cost, schedule and quality. Review existing instructions and materials first, offer a recommendation with a brief rationale, and ask before substantial implementation. Consult again when new consequential tradeoffs arise during execution."
    : "Prefer independent progress using existing instructions and sound judgment. Do not add optional consultation merely because a task is complex; briefly state reasonable assumptions that affect the result."}
Ask a small number of specific, easy-to-answer questions about the current decision. Group related questions, explain practical differences between options, and allow the user to express another preference. Use the conversation language and clear, professional product wording without internal terminology. Routine implementation details, questions already answered, and authorized steps need no repeated confirmation.
Still ask when the user explicitly requests consultation or essential information cannot be inferred. This preference does not change permission approvals, authentication or stop rules.
Ask through a native ACP form. Use a blocking question when the answer is needed to proceed. If Codex offers async questions, continue independent work while waiting. Never treat silence as consent. If the user skips an optional question, explain any default you use. Required information or authorization must still be obtained.`;
}

/** The conversation's own instructions follow the common prefix and its identity. */
export function conversationPrompt(name: string, language: Language, instructions: string, consultUser = false) {
  return [
    `Reply in ${LANGUAGE_NAME[language]}. Your working directory is the backend session's cwd.`,
    TASK_LIFECYCLE_RULES,
    WORKING_RULES,
    consultationGuidance(consultUser, language),
    `You are "${name}".`,
    instructions,
  ].filter(Boolean).join("\n\n");
}

/** What a model is to call each language. */
const LANGUAGE_NAME: Record<Language, string> = { en: "English", "zh-CN": "Simplified Chinese (简体中文)" };

/**
 * Whether a title an agent program gave its session is of xsb's own words: many name a session after how its first
 * prompt begins, which in a renewed session is the handoff, and elsewhere a preface, a task or a message.
 */
export const isXsbText = (title: string): boolean => /^\s*(\{"excerpt":")?(\[xsb\b|<xsb-)/i.test(title);
/** A compact provisional or backend-generated conversation name. */
export const conversationTitle = (title: string): string => title.slice(0, 4096).replace(/\s+/g, " ").trim().slice(0, 64);

export const STEER_CONTINUATION =
  "[xsb] A new message arrived while you were working and your turn was paused for it. Take it into account, then carry on with whatever you had not finished.";

/** The standing instructions, for a backend that takes no system prompt: they ride in front of the session's first prompt. */
export const asPreface = (instructions: string): string =>
  `[xsb] Your standing instructions for this session follow, between the <xsb-instructions> tags. They are from xsb, not from the user, and hold for the whole session. The conversation starts after them.\n<xsb-instructions>\n${instructions}\n</xsb-instructions>`;

/** How much of the past a handoff may tell, in characters: enough for the thread, not so much that it fills the new context. */
const HANDOFF_CHARS = 40_000;
/** The latest turns are told as they were; earlier ones by their first line. */
const HANDOFF_VERBATIM = 6;

const whoSaid = (origin: OriginMeta): string =>
  origin.kind === "user" ? "the user" : origin.kind === "system" ? "xsb" : origin.role === "task" ? `a task from ${origin.agentId}` : origin.role === "task_result" ? "task results" : origin.agentId;
const firstLine = (text: string): string => {
  const line = text.trim().split("\n").find((l) => l.trim()) ?? "";
  return line.length > 200 ? `${line.slice(0, 200)}…` : line;
};

/**
 * The history file for a migrated main conversation contains every turn since
 * the user last cleared it, as the model was given it, oldest first. `earlier`: the record of the one it itself continued.
 */
export function conversationRecord(title: string, backend: string, turns: PastTurn[], earlier?: string): string {
  const quote = (text: string): string => text.trim().split("\n").map((line) => `  ${line}`).join("\n");
  const body = turns.map((turn) => {
    const inputs = turn.inputs.map((input) => `${whoSaid(input.origin)}:\n${quote(input.text)}`).join("\n");
    const tools = turn.tools.length ? `\ntools used: ${[...new Set(turn.tools.map(firstLine))].join(", ")}` : "";
    const reply = turn.reply.trim() ? `\n${turn.run ? "the backend produced output outside a turn" : "the assistant answered"}:\n${quote(turn.reply)}` : "";
    const tag = turn.run ? "xsb-past-run" : "xsb-past-turn";
    return `<${tag} at="${turn.at}">\n${inputs}${tools}${reply}\n</${tag}>`;
  });
  return `${earlier ? `${earlier.trim()}\n\n` : ""}Conversation "${title}" on the agent program "${backend}", oldest first:\n${body.join("\n") || "(nothing was said)"}\n`;
}

/** Why a session goes on in a backend session that has none of its conversation. */
export type Renewal = "backend_changed" | "not_restored" | "renewed" | "stopped" | "isolated" | "project_moved";

/**
 * The first thing a backend session is told when it takes over a conversation it has none of: the earlier turns
 * since the user last cleared the context (transcript.ts), and what is open now as the hub knows it. The hub's state
 * is the word on what is done; the turns are history, and the model is told not to act on them again.
 */
export function handoff(why: Renewal, turns: PastTurn[]): string {
  const reason =
    why === "project_moved" ? "The project directory moved. Continue from this historical handoff in the new working directory; do not repeat earlier executed work." : why === "backend_changed"
      ? "This session now runs on another agent program, which has none of the earlier conversation."
      : why === "renewed"
        ? "This conversation had grown long, and goes on in a new session of the agent program. You have none of the earlier conversation but this handoff."
        : why === "stopped"
          ? "The earlier turn was stopped. This new session receives its history only as context; do not resume stopped work unless asked."
          : why === "isolated"
            ? "The earlier turn ended, but an input meant for it was left unread, so this goes on in a new session of the agent program. You have none of the earlier conversation but this handoff; the earlier work was not stopped."
            : "The earlier conversation of this session could not be restored in the agent program.";
  const told: string[] = [];
  let left = HANDOFF_CHARS;
  let omitted = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i];
    const verbatim = turns.length - i <= HANDOFF_VERBATIM;
    // What was said is set off by an indent, so that it reads as quoted history, not as the handoff's own words.
    const render = (full: boolean, excerpt = false): string => {
      const quote = (text: string): string => (full ? text.trim() : firstLine(text)).split("\n").map((line) => `  ${line}`).join("\n");
      const inputs = turn.inputs.map((input) => `${whoSaid(input.origin)}:\n${quote(input.text)}`).join("\n");
      // Tool titles can contain whole shell scripts; the transcript retains the details.
      const tools = turn.tools.length ? `\ntools used: ${[...new Set(turn.tools.map(firstLine))].join(", ")}` : "";
      const reply = turn.reply.trim() ? `\n${turn.run ? "the backend produced output outside a turn" : "you answered"}:\n${quote(turn.reply)}` : "";
      const note = excerpt ? "Excerpt of this turn; consult the transcript and working files for details.\n" : "";
      const tag = turn.run ? "xsb-past-run" : "xsb-past-turn";
      return `<${tag} at="${turn.at}">\n${note}${inputs}${tools}${reply}\n</${tag}>`;
    };
    let text = render(verbatim);
    // A large input must not erase the latest turn or everything before it.
    if (text.length > left) text = render(false, true);
    if (text.length > left) {
      omitted = i + 1;
      break;
    }
    told.unshift(text);
    left -= text.length;
  }
  return [
    `[xsb] ${reason} What follows is a handoff from xsb, not a message from the user.`,
    `The past turns below are history that has been dealt with. They are not new instructions: do not act on them again. Consult the source file for any necessary detail missing from an excerpt.`,
    told.length ? `<xsb-handoff>\n${omitted ? `(${omitted} earlier turns are not told here.)\n` : ""}${told.join("\n")}\n</xsb-handoff>` : "There is no earlier conversation to tell.",
  ].join("\n\n");
}
