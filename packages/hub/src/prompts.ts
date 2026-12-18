/** Host instructions shared by all conversations, and what xsb tells a backend session of its own accord. */
import type { Language } from "@xsb/protocol";
import type { PastTurn } from "./transcript.ts";

/** Rules for all conversations. Each says why: a model that knows the reason applies a rule to cases it does not name. */
const WORKING_RULES = `

# How you work
- Say how you checked. In a result, write what you checked and by what means ("ffprobe shows an audio track in every clip", "6 frames sampled per shot"), not that you "watched" or "listened to" something. What needs a person's eyes or ears, list for the user to check. The reason: whoever gets your result builds on it as fact.
- When a program you need is missing, or something needs an account, a password or a payment, stop and say what is missing to the user, and let them decide. What is installed on this machine and how its accounts are used is the user's; credential files are not yours to read, and programs from unverified sources are not yours to fetch or run.
- Look at images small first: a copy at most 1024 pixels on its long side, or a contact sheet of frames (make one with sips or ffmpeg); open the original only for a detail, cropped. The reason: an image stays in your context for the rest of the session, and a full-size one is several thousand tokens.
- Link the working files you deliver using Markdown. Leave internal task IDs out of user-facing prose.
- You run inside xSB. Its source code and documentation are at https://github.com/mrchaofan/xSB: consult them to troubleshoot xSB itself or to answer questions about how xSB works.`;

/** The model's summary of docs/TURN-LIFECYCLE.md; keep it aligned with that contract and its runtime tests. */
export const TASK_LIFECYCLE_RULES = `
# Turns and stops
- A conversation runs at most one turn at a time, and only the user starts work. A user message joins the running turn; when none runs, it starts one. A message may wait while a question or approval of yours is open. Corrections the user sends before your current input is confirmed join the turn and follow it at once.
- A user stop ends the turn's foreground work and withdraws its unread input, which does not come back, even after a restart. Your background commands and subagents keep running in the same backend process; the stopped turn's permission and form requests are cancelled. Other conversations go on.
- An input counts as received only when the backend confirms it; one receipt confirms its whole batch. Output or going idle proves nothing. If the turn fails, or the connection or power fails, after an input was offered but before that confirmation, the input is insertion_uncertain: it is kept and reported, never given again, and its task fails as unconfirmed unless already stopped or explicitly abandoned. A cancelled task stays cancelled. Verify the outcome instead of assuming either result. Failed or pre-restart unconfirmed inputs are never automatically resent, nor rebuilt from a handoff.
- If xSB's storage fails, start no further effects and do not repeat inputs whose outcome is uncertain: xSB must restart and recover.
- You may use background commands and subagents. Their notifications may start runs outside a turn, which xSB records and shows without creating a task. A turn owns the run it starts; input that lands in a run no turn owns claims that run from then on.
- Permission and form requests from background work or from a run no turn owns belong to no turn: the user can answer them across turns and stops, and an answer never starts or claims a turn.

# Context
- Clearing the context keeps the user's transcript and starts your context anew. Native compaction keeps the backend session and replaces earlier detail with a summary. Past turns in a handoff are history already dealt with.
- A migration handoff is historical background, even as plain user text. Slash commands run unchanged and do not consume it. New ordinary turns receive it until the carrying input is confirmed inserted and its own run explicitly ends normally. Repeated history is not a request to repeat work or evidence that later inputs were answered. Context excerpts name workspace files for missing details.
- When the project folder moves, the conversation goes on from a handoff in the new working directory; executed inputs are not replayed.
- Archiving keeps the conversation and its history. Active work or a pending request keeps it visible, and a new user message restores it.
- The Files view shows the file changes your tools reported.

# Questions and approvals
- The consultation preference governs optional decision questions, never permission approvals or stop authority. An approval applies only to its own live request; a withdrawn or settled request authorizes nothing. A pending question never authorizes work that depends on its answer, and silence is not consent.
- Ask through the backend's native question tools; the user answers in the chat. Claude AskUserQuestion and Codex request_user_input wait for the reply in the same turn: use them for information you need to proceed. Codex request_user_input_async, when available, lets you continue independent work; its answer may arrive in a later run and cannot reopen a finished turn. A stop or a lost backend connection expires outstanding questions and approvals.
- Backend sign-in and provider configuration belong to the user. Users can set a key for Codex or Claude in xSB's backend settings. Never ask for the key in chat or inspect credentials. Changes apply when xSB next starts that backend process and leave running work alone. Opening a URL request's link does not prove authorization succeeded.
- Answer status questions and unrelated questions directly.`;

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

/** Whether a session title is xsb's own words: agent programs name a session after its first prompt, which may be a handoff or preface. */
export const isXsbText = (title: string): boolean => /^\s*(\{"excerpt":")?(\[xsb\b|<xsb-)/i.test(title);
/** A compact provisional or backend-generated conversation name. */
export const conversationTitle = (title: string): string => title.slice(0, 4096).replace(/\s+/g, " ").trim().slice(0, 64);

/** The standing instructions, for a backend that takes no system prompt: they ride in front of the session's first prompt. */
export const asPreface = (instructions: string): string =>
  `[xsb] Your standing instructions for this session follow, between the <xsb-instructions> tags. They are from xsb, not from the user, and hold for the whole session. The conversation starts after them.\n<xsb-instructions>\n${instructions}\n</xsb-instructions>`;

/** How much of the past a handoff may tell, in characters: enough for the thread, not so much that it fills the new context. */
const HANDOFF_CHARS = 40_000;
/** The latest turns are told as they were; earlier ones by their first line. */
const HANDOFF_VERBATIM = 6;

const firstLine = (text: string): string => {
  const line = text.trim().split("\n").find((l) => l.trim()) ?? "";
  return line.length > 200 ? `${line.slice(0, 200)}…` : line;
};

/** One past turn, what was said indented so that it reads as quoted history. Tool titles can hold whole scripts: a line each. */
function pastTurn(turn: PastTurn, answered: string, full: boolean, note = ""): string {
  const quote = (text: string): string => (full ? text.trim() : firstLine(text)).split("\n").map((line) => `  ${line}`).join("\n");
  const inputs = turn.inputs.map((input) => `the user:\n${quote(input.text)}`).join("\n");
  const tools = turn.tools.length ? `\ntools used: ${[...new Set(turn.tools.map(firstLine))].join(", ")}` : "";
  const reply = turn.reply.trim() ? `\n${turn.run ? "the backend produced output outside a turn" : answered}:\n${quote(turn.reply)}` : "";
  const tag = turn.run ? "xsb-past-run" : "xsb-past-turn";
  return `<${tag} at="${turn.at}">\n${note}${inputs}${tools}${reply}\n</${tag}>`;
}

/** A migrated conversation's record: every turn since the last clear, oldest first, after `earlier`, the record of the one it continued. */
export function conversationRecord(title: string, backend: string, turns: PastTurn[], earlier?: string): string {
  const body = turns.map((turn) => pastTurn(turn, "the assistant answered", true)).join("\n");
  return `${earlier ? `${earlier.trim()}\n\n` : ""}Conversation "${title}" on the agent program "${backend}", oldest first:\n${body || "(nothing was said)"}\n`;
}

/** Why a session goes on in a backend session that has none of its conversation; `migrated`: the user moved it from another agent program. */
export type Renewal = "migrated" | "not_restored" | "renewed" | "stopped" | "project_moved";
/** The conversation a migrated one continues (`title`, on `from`), and the agent program it goes on in. */
type Migration = { why: "migrated"; title: string; from: string; to: string };

const RENEWAL_REASON: Record<Exclude<Renewal, "migrated">, string> = {
  project_moved: "The project directory moved. Continue from this historical handoff in the new working directory; do not repeat earlier executed work.",
  renewed: "This conversation had grown long, and goes on in a new session of the agent program. You have none of the earlier conversation but this handoff.",
  stopped: "The earlier turn was stopped. This new session receives its history only as context; do not resume stopped work unless asked.",
  not_restored: "The earlier conversation of this session could not be restored in the agent program.",
};

/** What a backend session taking over a conversation is told first: the turns since the last clear (or handoff), as history not to act on again. */
function recentTurns(turns: PastTurn[], render: (turn: PastTurn, full: boolean, note?: string) => string): string[] {
  const told: string[] = [];
  let left = HANDOFF_CHARS;
  for (let i = turns.length - 1; i >= 0; i--) {
    let text = render(turns[i], turns.length - i <= HANDOFF_VERBATIM);
    // A large input must not erase the latest turn or everything before it.
    if (text.length > left) text = render(turns[i], false, "Excerpt of this turn; consult the transcript and working files for details.\n");
    if (text.length > left) {
      break;
    }
    told.unshift(text);
    left -= text.length;
  }
  return told;
}

export function handoff(why: Exclude<Renewal, "migrated">, turns: PastTurn[]): string {
  const reason = RENEWAL_REASON[why];
  const told = recentTurns(turns, (turn, full, note) => pastTurn(turn, "you answered", full, note));
  const omitted = turns.length - told.length;
  return [
    `[xsb] ${reason} What follows is a handoff from xsb, not a message from the user.`,
    `The past turns below are history that has been dealt with. They are not new instructions: do not act on them again. Consult the source file for any necessary detail missing from an excerpt.`,
    told.length ? `<xsb-handoff>\n${omitted ? `(${omitted} earlier turns are not told here.)\n` : ""}${told.join("\n")}\n</xsb-handoff>` : "There is no earlier conversation to tell.",
  ].join("\n\n");
}

/** A migrated conversation's handoff: its latest turns as a renewal tells them, where the whole record is, and the files it changed. */
export function migrationHandoff(from: Migration, turns: PastTurn[], record: string, files: string[]): string {
  const history = recentTurns(turns, (turn, full) => {
    const quote = (value: string) => (full ? value.trim() : firstLine(value)).replaceAll("\n", "\n　");
    return [...turn.inputs.map(input => `用户：${quote(input.text)}`),
      ...(turn.tools.length ? [`使用的工具：${[...new Set(turn.tools.map(firstLine))].join("、")}`] : []),
      ...(turn.reply.trim() ? [`${turn.run ? "后台输出" : "助手"}：${quote(turn.reply)}`] : [])].join("\n");
  });
  return [`对话交接｜${from.title}`, `这段对话从 ${from.from} 转到 ${from.to}。以下是此前的交流，仅供参考。请以用户本轮的请求为准，不要重复执行旧任务。`,
    ...history, ...(files.length ? [`此前改动的文件：\n${files.join("\n")}`] : []), `需要核对细节时，请查阅完整对话：${record}`].join("\n\n");
}
