// 待办条：后端用 ACP v2 plan_update 报告的计划（Claude 的待办清单、Codex 的 update_plan 等），整张替换，直到它被移除。
// 有计划时才出现在输入框上方；收起时一行概况（完成数和正在做的一项），展开后列出每一项。
// 条目的状态只由模型改变，这里只显示，不提供任何操作。
import { ICON, h, fill } from "./dom.js";
import { t } from "./i18n.js";
import { markdownView } from "./content.js";

const STATUSES = ["pending", "in_progress", "completed", "cancelled"];

/** 一张清单的完成数、总数和正在做的那项。 */
export function planProgress(entries) {
  const done = entries.filter((e) => e.status === "completed").length;
  const current = entries.find((e) => e.status === "in_progress");
  return { done, total: entries.length, current: current?.content };
}

/** 一个对话的待办条。返回 { el, update(plans) }；plans 是中枢保存的当前计划（`Plan[]`），openLink 打开 Markdown 计划里的链接。 */
export function planBar(openLink) {
  let plans = [], open = true;
  const el = h("div", { class: "plan-bar", hidden: true, role: "region", "aria-label": t("plan.title") });

  const entry = (e) => {
    const status = STATUSES.includes(e.status) ? e.status : "pending";
    return h("li", { class: "plan-entry", "data-status": status },
      h("span", { class: "plan-mark", title: t(`plan.status.${status}`), "aria-label": t(`plan.status.${status}`), html: status === "completed" ? ICON.check : "" }),
      h("span", { class: "plan-content" }, e.content));
  };

  const body = (plan) => Array.isArray(plan.entries)
    ? h("ol", { class: "plan-list" }, ...plan.entries.map(entry))
    : typeof plan.content === "string" ? markdownView(plan.content, openLink, "plan-markdown md") : null;

  function draw() {
    el.hidden = !plans.length;
    if (!plans.length) { fill(el); return; }
    const entries = plans.flatMap((p) => Array.isArray(p.entries) ? p.entries : []);
    const { done, total, current } = planProgress(entries);
    const summary = h("button", { type: "button", class: "plan-summary", "aria-expanded": String(open), onclick: () => { open = !open; draw(); } },
      h("span", { class: "plan-label" }, total ? t("plan.summary", { done, total }) : t("plan.title")),
      current && h("span", { class: "plan-current", title: current }, current),
      h("span", { class: "plan-chevron", "aria-hidden": "true", html: ICON.down }));
    fill(el, summary, open && h("div", { class: "plan-body" }, ...plans.map(body)));
  }

  return {
    el,
    update(next) {
      plans = Array.isArray(next) ? next : [];
      draw();
    },
  };
}
