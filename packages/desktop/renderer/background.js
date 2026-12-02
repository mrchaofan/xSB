// 后台任务：对话的 ACP 后台列表（后端声明的、回合结束后仍在运行的工作），在右栏自己的标签里（pages.js）。
// 命令可以展开，按终端 ID 显示它自己的输出；工具调用和子智能体只列出。
// 后端移出列表的项留下标为已结束，直到用户清除；只记在本窗口内存里，换看别的对话就清掉。
// 停止只对后端声明可停止的项开放，没有“全部停止”：某项停不了时不会只停掉一部分。
import { $, ICON, h, fill } from "./dom.js";
import { t } from "./i18n.js";

const KINDS = ["terminal", "tool_call", "subagent"];

/** 秒数写成 m:ss 或 h:mm:ss。 */
export function elapsed(since, now = Date.now()) {
  const start = Date.parse(since ?? "");
  if (!Number.isFinite(start)) return "";
  const s = Math.max(0, Math.floor((now - start) / 1000));
  const pad = (n) => String(n).padStart(2, "0");
  return s >= 3600 ? `${Math.floor(s / 3600)}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}` : `${Math.floor(s / 60)}:${pad(s % 60)}`;
}

const keyOf = (item) => `${item.type}:${item.id}`;
/** agentId → Map(key → { item, ended })，按出现的先后。 */
const lists = new Map();
let shown = null;
let shownTranscript = [];

/** 中枢报来 agentId 的后台列表（ComposerState.background）：新的项加入，离开列表的标为已结束。 */
export function trackBackground(agentId, items) {
  const list = lists.get(agentId) ?? new Map();
  const live = new Map((Array.isArray(items) ? items : []).map((item) => [keyOf(item), item]));
  for (const [key, row] of list) if (!live.has(key)) { row.ended = true; row.busy = false; }
  for (const [key, item] of live) {
    const row = list.get(key);
    if (row && !row.ended) Object.assign(row.item, item);
    else list.set(key, { item: { ...item }, ended: false });
  }
  lists.set(agentId, list);
}

/** agentId 正在后台运行的项数。 */
export const runningCount = (agentId) => [...(lists.get(agentId)?.values() ?? [])].filter((row) => !row.ended).length;

/** 在 #side-background 画出 agentId 的后台任务；transcript 是它的对话记录，命令的输出从中取。 */
export function renderBackground(agentId, transcript = []) {
  if (shown !== agentId) {
    const previous = lists.get(shown);
    if (previous) for (const [key, row] of previous) {
      if (row.ended) previous.delete(key);
      else row.open = false;
    }
    shown = agentId;
  }
  shownTranscript = transcript;
  const rows = [...(lists.get(agentId)?.values() ?? [])];
  const running = rows.filter((row) => !row.ended), ended = rows.filter((row) => row.ended);
  const body = $("#side-background");
  const scrolls = new Map([...body.querySelectorAll(".background-output")].map((pre) => [pre.dataset.key, pinned(pre) ? Infinity : pre.scrollTop]));
  fill(body,
    h("header", { class: "bar background-head" },
      h("strong", {}, t("background.title")),
      h("small", {}, t("background.summary", { count: running.length })),
      ended.length > 0 && h("button", { type: "button", class: "btn sm", onclick: () => clearEnded(agentId, transcript) }, t("background.clear"))),
    rows.length
      ? h("ul", { class: "background-list" }, ...[...running, ...ended].map((row) => rowNode(agentId, row, transcript)))
      : h("p", { class: "empty" }, t("background.empty")));
  for (const pre of body.querySelectorAll(".background-output")) {
    const scroll = scrolls.get(pre.dataset.key);
    pre.scrollTop = scroll === undefined || scroll === Infinity ? pre.scrollHeight : scroll;
  }
}

/** 一张工具卡片变了：展开着的、跟着它的命令输出跟着更新，不重画整个列表（保留滚动和焦点）。 */
export function refreshBackgroundOutput(entry) {
  if (!entry.terminals?.length) return;
  for (const pre of document.querySelectorAll("#side-background .background-output")) {
    const terminal = entry.terminals.find(terminal => terminal.id === pre.dataset.terminal);
    if (!terminal) continue;
    const follow = pinned(pre);
    pre.textContent = terminal.text || t("background.noOutput");
    if (follow) pre.scrollTop = pre.scrollHeight;
  }
}

/** 每秒刷新运行中的项的时长。 */
export function tickBackground() {
  for (const node of document.querySelectorAll("#side-background .background-elapsed[data-since]")) node.textContent = elapsed(node.dataset.since);
}

const pinned = (el) => el.scrollHeight - el.scrollTop - el.clientHeight < 8;

function clearEnded(agentId, transcript) {
  const list = lists.get(agentId);
  if (list) for (const [key, row] of list) if (row.ended) list.delete(key);
  renderBackground(agentId, transcript);
}

function stop(agentId, row) {
  const { item } = row;
  row.busy = true;
  row.error = null;
  renderBackground(agentId, shownTranscript);
  xsb.cancelBackground(agentId, item.type, item.id).catch((e) => {
    if (row.ended) return;
    row.busy = false;
    row.error = t("background.stop.failed", { error: e.message });
    if (shown === agentId) renderBackground(agentId, shownTranscript);
  });
}

function rowNode(agentId, row, transcript) {
  const { item, ended, busy, open, error } = row;
  const key = keyOf(item);
  const blocked = !item.cancellable ? t("background.stop.unsupported") : busy ? t("background.stopping") : "";
  const expandable = item.type === "terminal";
  const title = item.title ?? t("background.untitled");
  const toggle = () => { row.open = !open; renderBackground(agentId, transcript); };
  const terminal = open && transcript.findLast(entry => entry.terminals?.some(term => term.id === item.id))?.terminals.find(term => term.id === item.id);
  return h("li", { class: "background-item", "data-type": item.type, "data-ended": String(ended) },
    h("div", { class: "background-row" },
      expandable
        ? h("button", { type: "button", class: "background-toggle", "aria-expanded": String(!!open), onclick: toggle },
          h("span", { class: "background-chevron", "aria-hidden": "true", html: ICON.forward }))
        : h("span", { class: "background-toggle", "aria-hidden": "true" }),
      h("small", { class: "background-kind" }, KINDS.includes(item.type) ? t(`background.type.${item.type}`) : item.type),
      expandable
        ? h("button", { type: "button", class: "background-title", title, onclick: toggle }, title)
        : h("span", { class: "background-title", title }, title),
      ended
        ? h("small", { class: "background-ended" }, t("background.ended"))
        : h("small", { class: "background-elapsed", "data-since": item.since ?? "" }, elapsed(item.since)),
      !ended && h("button", { type: "button", class: "btn sm", disabled: !!blocked, title: blocked || t("background.stop.title"),
        onclick: () => stop(agentId, row) }, busy ? t("background.stopping") : t("background.stop"))),
    error && h("small", { class: "background-error", role: "alert" }, error),
    open && h("pre", { class: "background-output", "data-key": key, "data-terminal": item.id }, terminal?.text || t("background.noOutput")));
}
