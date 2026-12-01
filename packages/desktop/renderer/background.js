// 后台条：对话的 ACP 后台列表（后端声明的、回合结束后仍在运行的工作）。
// 有后台工作时才出现在输入框上方；收起时一行概况，展开后每项可查看、可单独停止。
// 停止只对后端声明可停止的项开放，没有“全部停止”：某项停不了时不会只停掉一部分。
import { ICON, h, fill } from "./dom.js";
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

/**
 * agentId 的后台条。view(item)：把对话滚到这项的工具卡，找不到返回 false。
 * 返回 { el, update(items), tick() }；items 是中枢的 ComposerState.background。
 */
export function backgroundBar(agentId, view, readonly = false) {
  let items = [], open = false;
  const stopping = new Set(), errors = new Map();
  const el = h("div", { class: "background-bar", hidden: true, role: "region", "aria-label": t("background.title") });

  function stop(item) {
    const key = `${item.type}:${item.id}`;
    stopping.add(key);
    errors.delete(key);
    draw();
    xsb.cancelBackground(agentId, item.type, item.id).catch((e) => {
      stopping.delete(key);
      errors.set(key, e.message);
      draw();
    });
  }

  function row(item) {
    const key = `${item.type}:${item.id}`;
    const busy = stopping.has(key);
    const blocked = !item.cancellable ? t("background.stop.unsupported") : busy ? t("background.stopping") : "";
    return h("li", { class: "background-item", "data-type": item.type },
      h("small", { class: "background-kind" }, KINDS.includes(item.type) ? t(`background.type.${item.type}`) : item.type),
      h("span", { class: "background-title", title: item.title ?? item.id }, item.title ?? t("background.untitled")),
      h("small", { class: "background-elapsed", "data-since": item.since ?? "" }, elapsed(item.since)),
      item.type !== "subagent" && h("button", { type: "button", class: "btn sm", onclick: (e) => {
        if (!view(item)) { e.currentTarget.disabled = true; e.currentTarget.title = t("background.view.missing"); }
      } }, t("background.view")),
      !readonly && h("button", { type: "button", class: "btn sm", disabled: !!blocked, title: blocked || t("background.stop.title"),
        onclick: () => stop(item) }, busy ? t("background.stopping") : t("background.stop")),
      errors.has(key) && h("small", { class: "background-error", role: "alert" }, errors.get(key)));
  }

  function draw() {
    el.hidden = !items.length;
    if (!items.length) { fill(el); return; }
    const oldest = items.map((i) => i.since).filter(Boolean).sort()[0];
    const summary = h("button", { type: "button", class: "background-summary", "aria-expanded": String(open), onclick: () => { open = !open; draw(); } },
      h("i", { class: "state", "data-state": "background", "aria-hidden": "true" }),
      h("span", {}, t("background.summary", { count: items.length })),
      oldest && h("small", { class: "background-elapsed", "data-since": oldest }, elapsed(oldest)),
      h("span", { class: "background-chevron", "aria-hidden": "true", html: ICON.down }));
    fill(el, summary, open && h("ul", { class: "background-list" }, ...items.map(row)));
  }

  return {
    el,
    update(next) {
      items = Array.isArray(next) ? next : [];
      const live = new Set(items.map((i) => `${i.type}:${i.id}`));
      for (const key of [...stopping]) if (!live.has(key)) stopping.delete(key);
      for (const key of [...errors.keys()]) if (!live.has(key)) errors.delete(key);
      draw();
    },
    /** 每秒刷新已运行时长，不重建按钮（不打断焦点）。 */
    tick() {
      for (const node of el.querySelectorAll(".background-elapsed")) node.textContent = elapsed(node.dataset.since);
    },
  };
}
