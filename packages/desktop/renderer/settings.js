import { agentOf, refreshRail, showArchiveTranscript, state } from "./app.js";
import { arkCard } from "./ark.js";
import { backendControls, refreshBackendControls } from "./backend.js";
import { backendTitle } from "./backend-state.js";
import { ICON, fill, h } from "./dom.js";
import { confirmDialog, field, select } from "./form.js";
import { language, t } from "./i18n.js";
import { globalPreferences, saveGlobalPreferences } from "./preferences.js";
import { defaultBackend } from "./new-session.js";
import { pluginsSection } from "./tools.js";

const GLOBAL_KEYS = ["general", "backends", "tools"];

const settingRow = (title, hint, control) => h("div", { class: "setting-row" },
  h("div", { class: "setting-copy" }, h("strong", {}, title), h("small", {}, hint)), control);
const section = (title, ...rows) => h("section", { class: "settings-card" }, h("h2", {}, title), ...rows);
const toggle = (label, checked, change) => h("input", { type: "checkbox", class: "switch", role: "switch", "aria-label": label, checked, onchange: (e) => change(e.target.checked) });

/**
 * 设置是一个模态对话框：开着时窗口其余部分不能点，主布局也不变。分类分属这台设备或打开的工作区。
 * Esc 或关闭按钮关掉它。
 */
const dialog = h("dialog", { class: "settings-dialog form", "aria-labelledby": "settings-title" });
dialog.addEventListener("close", () => { if (!dialog.open) { state.settings = null; archivePage = undefined; refreshRail(); } });

export function closeSettings() {
  if (dialog.open) dialog.close();
}

function settingsShell(...content) {
  const navItem = (key, icon) => h("button", { class: "settings-nav-item", "data-settings-page": key, "aria-current": state.settings === key ? "page" : null,
    onclick: () => showSettings(key) }, h("span", { html: ICON[icon] }), t(`settings.${key}`));
  return [
    h("header", { class: "bar settings-head" },
      h("span", { class: "settings-mark", html: ICON.settings }),
      h("div", { class: "artifact-title" }, h("strong", { id: "settings-title" }, t("settings.title")), h("small", {}, t("settings.subtitle"))),
      h("button", { class: "icon-btn", title: t("settings.close"), "aria-label": t("settings.close"), html: ICON.close, onclick: closeSettings })),
    h("div", { class: "settings-layout" },
      h("nav", { class: "settings-nav", "aria-label": t("settings.navigation") },
        h("h2", {}, t("settings.globalScope")), navItem("general", "appearance"), navItem("backends", "code"), navItem("tools", "plug"),
        h("h2", {}, t("settings.workspaceScope")),
        state.workspace
          ? h("div", { class: "settings-workspace-name", title: state.workspace.path }, state.workspace.name)
          : h("small", { class: "settings-workspace-name" }, t("settings.noWorkspace")),
        state.workspace && navItem("workspace","folder"), state.workspace && navItem("archived", "archive"), state.workspace && navItem("workspaceTools", "plug")),
      h("div", { class: "settings-content" }, ...content))];
}

/** 清理工作区：彻底删掉已删除对话留下的东西（中枢的 Agents.purge），先确认，做完说释放了多少。 */
function cleanupSection() {
  const result = h("small", { class: "settings-saved", role: "status" });
  const button = h("button", { class: "btn", onclick: async () => {
    if (!(await confirmDialog(t("settings.cleanup.confirmTitle"), [h("p", {}, t("settings.cleanup.confirmBody"))], t("settings.cleanup.run")))) return;
    button.disabled = true;
    result.textContent = t("settings.cleanup.running");
    try {
      const { conversations, bytes } = await xsb.cleanUp();
      result.textContent = conversations ? t("settings.cleanup.done", { count: conversations, size: bytesText(bytes) }) : t("settings.cleanup.nothing");
    } catch (e) {
      result.textContent = t("settings.cleanup.failed", { error: e.message });
    } finally { button.disabled = false; }
  } }, t("settings.cleanup.run"));
  return section(t("settings.storage"), h("div", { class: "settings-card-body" },
    settingRow(t("settings.cleanup"), t("settings.cleanupHint"), button)), result);
}

/** 字节数，读起来顺的单位。 */
function bytesText(bytes) {
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes, unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return `${unit ? value.toFixed(1) : value} ${units[unit]}`;
}

/** 工作区的工作语言（.xsb3/config.json）。 */
function languageSection() {
  const body = h("div", { class: "settings-card-body" });
  const failure = h("p", { class: "error", role: "alert" });
  const paint = (current) => fill(body, settingRow(t("settings.language"), t("settings.languageHint"),
    h("select", { "aria-label": t("settings.language"), onchange: (e) => xsb.setProjectLanguage(e.target.value).then(paint, (err) => { failure.textContent = t("settings.saveFailed", { error: err.message }); }) },
      !current && h("option", { value: "", selected: true, disabled: true }, t("settings.languageUnset")),
      ...[["en", "English"], ["zh-CN", "简体中文"]].map(([value, label]) => h("option", { value, selected: current === value }, label)))));
  xsb.projectLanguage().then(paint, (e) => { failure.textContent = e.message; });
  return [failure, section(t("settings.languageSection"), body)];
}

/** AI behavior is shared with the Hub, with an explicit workspace inheritance option. */
function consultationSection(scope) {
  const body = h("div", { class: "settings-card-body" });
  const failure = h("p", { class: "error", role: "alert" });
  const current = revision;
  const paint = (settings) => {
    if (current !== revision) return;
    const change = async (value) => {
      control.disabled = true;
      failure.textContent = "";
      try { paint(await xsb.setConsultation(scope, value)); }
      catch (error) {
        paint(settings);
        if (current === revision) failure.textContent = t("settings.saveFailed", { error: error.message });
      }
    };
    const control = scope === "global"
      ? toggle(t("settings.consultation"), settings.global, change)
      : h("select", { "aria-label": t("settings.consultation"), onchange: (event) => change(event.target.value === "inherit" ? null : event.target.value === "enabled") },
        ...[["inherit", t("settings.consultation.inherit", { state: t(settings.global ? "settings.consultation.enabled" : "settings.consultation.disabled") })],
          ["enabled", t("settings.consultation.enabled")], ["disabled", t("settings.consultation.disabled")]]
          .map(([value, label]) => h("option", { value, selected: value === (settings.project === null ? "inherit" : settings.project ? "enabled" : "disabled") }, label)));
    control.dataset.setting = "consultation";
    fill(body, settingRow(t("settings.consultation"), t("settings.consultation.hint"), control));
  };
  xsb.consultationSettings().then(paint, (error) => {
    if (current === revision) failure.textContent = t("settings.saveFailed", { error: error.message });
  });
  return section(t("settings.aiCollaboration"), body, h("p", { class: "hint" }, t("settings.consultation.applies")), failure);
}

/** 新建会话默认用哪个后端（存在这台设备上，preferences.js）；只列已安装的。后端列表刷新后调 paint 重画。 */
function defaultBackendSection(failure) {
  const body = h("div", { class: "settings-card-body" });
  const paint = () => {
    const usable = state.backends.filter((b) => b.installed);
    const current = defaultBackend();
    fill(body, settingRow(t("settings.defaultBackend"), t("settings.defaultBackendHint"),
      h("select", { "aria-label": t("settings.defaultBackend"), "data-setting": "defaultBackend", disabled: !usable.length, onchange: (e) => {
        try { saveGlobalPreferences({ defaultBackend: e.target.value }); failure.textContent = ""; }
        catch (error) { failure.textContent = t("settings.saveFailed", { error: error.message }); }
        refreshRail();
      } }, ...usable.map((b) => h("option", { value: b.name, selected: b.name === current }, backendTitle(b))))));
  };
  paint();
  return { el: section(t("settings.newSession"), body), paint };
}

/**
 * 限制都在这台设备上（~/.xsb2_global/config.json），没有工作区或会话单独的设置。表单按中枢给出的表生成（默认值、范围），
 * 留空即用默认值；改动立即保存，下次用到时生效。backend：某个后端的上下文限制。
 */
function limitRows(items, backend, failure) {
  return items.map((item) => {
    const input = h("input", { type: "number", class: "limit-input", min: item.min, max: item.max, step: 1, placeholder: String(item.default),
      value: item.value ?? "", "aria-label": t(`limits.${item.name}`) });
    const error = h("small", { class: "limit-error", role: "alert" });
    input.onchange = () => {
      const text = input.value.trim();
      const value = text === "" ? null : Number(text);
      if (value !== null && (!Number.isInteger(value) || value < item.min || value > item.max)) {
        error.textContent = t("limits.range", { min: item.min.toLocaleString(), max: item.max.toLocaleString() });
        return;
      }
      error.textContent = "";
      if (value === (item.value ?? null)) return;
      xsb.setLimit(backend, item.name, value).then(() => { item.value = value ?? undefined; },
        (e) => { failure.textContent = t("settings.saveFailed", { error: e.message }); });
    };
    input.onkeydown = (e) => { if (e.key === "Enter") input.blur(); };
    return h("div", { class: "setting-row" },
      h("div", { class: "setting-copy" }, h("strong", {}, t(`limits.${item.name}`)),
        h("small", {}, t(`limits.${item.name}.hint`), " ", t("limits.default", { value: item.default.toLocaleString() })), error),
      input);
  });
}

let archivePage;
export function refreshArchiveSettings() {
  if (dialog.open && state.settings === "archived") archivePage?.refresh();
}

function archivedConversations() {
  const failure = h("p", { class: "error", role: "alert" });
  const status = h("p", { class: "hint", role: "status" });
  const control = toggle(t("archive.auto"), state.autoArchive, async enabled => {
    control.disabled = true;
    failure.textContent = "";
    try { await xsb.setAutoArchive(enabled); }
    catch (error) { failure.textContent = t("settings.saveFailed", { error: error.message }); }
    finally { control.checked = state.autoArchive; control.disabled = false; }
  });
  control.dataset.setting = "autoArchive";
  const rows = h("div", { class: "archive-rows" });
  const search = h("input", { type: "search", class: "archive-search", placeholder: t("archive.search"), "aria-label": t("archive.search"), oninput: renderList });
  const list = h("div", { class: "archive-list" },
    h("section", { class: "settings-card" }, settingRow(t("archive.auto"), t("archive.autoHint"), control)), search, rows);
  const preview = h("section", { class: "archive-preview", hidden: true });
  let selected;

  function restoreButton(agent) {
    return h("button", { class: "btn sm archive-restore", "aria-label": t("archive.restoreName", { name: agent.name }), onclick: async e => {
      const button = e.currentTarget;
      button.disabled = true;
      failure.textContent = "";
      try { await xsb.setConversationArchived(agent.id, false); status.textContent = t("archive.restored", { name: agent.name }); }
      catch (error) { failure.textContent = error.message; }
      finally { button.disabled = false; }
    } }, t("archive.restore"));
  }
  function renderList() {
    const query = search.value.trim().toLocaleLowerCase(language);
    const archived = state.agents.filter(a => a.archivedAt && a.name.toLocaleLowerCase(language).includes(query))
      .sort((a, b) => b.archivedAt.localeCompare(a.archivedAt) || a.name.localeCompare(b.name, language));
    fill(rows, ...archived.map(a => h("div", { class: "archive-row settings-entity", "data-agent": a.id },
      h("div", { class: "setting-copy" }, h("strong", {}, a.name),
        h("small", {}, t("archive.date", { date: new Date(a.archivedAt).toLocaleString(language, { dateStyle: "medium", timeStyle: "short" }) }))),
      h("button", { class: "btn sm archive-view", "aria-label": t("archive.viewName", { name: a.name }), onclick: () => view(a) }, t("archive.view")),
      restoreButton(a))),
      !archived.length && h("p", { class: "hint", role: "status" }, t(query ? "archive.noMatch" : "archive.empty")));
  }
  function back() {
    selected = undefined;
    preview.hidden = true;
    delete preview.dataset.agent;
    fill(preview);
    list.hidden = false;
    failure.textContent = "";
    renderList();
    search.focus();
  }
  function view(agent) {
    selected = agent.id;
    list.hidden = true;
    preview.hidden = false;
    preview.dataset.agent = agent.id;
    failure.textContent = status.textContent = "";
    const body = h("div", { class: "archive-history" });
    const backButton = h("button", { class: "btn sm archive-back", onclick: back }, h("span", { html: ICON.back }), t("archive.back"));
    fill(preview, h("div", { class: "archive-preview-actions" }, backButton, restoreButton(agent)),
      h("div", { class: "archive-preview-title" }, h("h2", {}, agent.name), h("small", {}, t("archive.readonly"))), body);
    showArchiveTranscript(body, agent.id);
    backButton.focus();
  }
  renderList();
  return { el: h("div", { class: "archive-page" }, list, preview, failure, status), refresh() {
    control.checked = state.autoArchive;
    if (!selected) renderList();
    else if (!agentOf(selected)?.archivedAt) back();
  } };
}

let revision = 0;
export function showSettings(key = "general", refresh = true) {
  const current = ++revision;
  archivePage = undefined;
  if (!state.workspace && !GLOBAL_KEYS.includes(key)) key = "general";
  state.settings = key;
  const failure = h("p", { class: "error", role: "alert" });
  const save = (work) => {
    try { work(); failure.textContent = ""; } catch (e) { failure.textContent = t("settings.saveFailed", { error: e.message }); }
  };
  const global = globalPreferences();
  const choose = (name, choices) => {
    const control = select(global, name, choices.map((value) => [value, t(`settings.${value}`)]), () => save(() => saveGlobalPreferences({ [name]: global[name] })));
    control.setAttribute("aria-label", t(`settings.${name}`));
    return control;
  };
  let content, backendList, defaults;
  // 每个后端卡片下可展开它自己的上下文限制（按后端设置，因为取决于它的模型）。
  const limitsFailure = h("p", { class: "error", role: "alert" });
  const limits = key === "backends" ? xsb.limitSettings() : null;
  const backendCards = () => state.backends.map((backend) => {
    // 装好或找到了后端：默认后端的选项和左栏的“新建会话”跟着变。
    const card = backendControls(backend, () => { defaults.paint(); refreshRail(); }, { card: true });
    const body = h("div", { class: "settings-card-body" });
    limits.then((all) => {
      if (all.issues?.length) limitsFailure.textContent = all.issues.join("\n");
      fill(body, ...limitRows(all.backends[backend.name] ?? [], backend.name, limitsFailure));
    }, (e) => { limitsFailure.textContent = e.message; });
    card.append(h("details", { class: "backend-limits" }, h("summary", {}, t("limits.backend")), h("p", { class: "hint" }, t("limits.intro")), body));
    return card;
  });
  if (key === "general") content = [
    section(t("settings.appearance"),
      settingRow(t("settings.theme"), t("settings.themeHint"), choose("theme", ["light", "dark", "system"]))),
    section(t("settings.conversation"), settingRow(t("settings.showTools"), t("settings.showToolsHint"),
      toggle(t("settings.showTools"), global.showTools, (value) => save(() => saveGlobalPreferences({ showTools: value }))))),
    consultationSection("global"),
  ];
  if (key === "backends") content = [
    (defaults = defaultBackendSection(failure)).el,
    limitsFailure,
    backendList = h("div", { class: "backend-list" }, ...backendCards()),
    h("div", { class: "backend-list" }, arkCard())];
  if (key === "tools") content = pluginsSection("global");
  if (key === "workspaceTools") content = pluginsSection("project");
  if (key === "archived") {
    archivePage = archivedConversations();
    content = [archivePage.el];
  }
  if (key === "workspace") {
    content = [section(t("settings.workspaceInfo"),
      field(t("common.name"), h("div", { class: "readonly" }, state.workspace.name)),
      field(t("settings.folder"), h("div", { class: "readonly path" }, state.workspace.path))),
      ...languageSection(), consultationSection("project"), cleanupSection()];
  }
  fill(dialog, ...settingsShell(h("div", { class: "settings-body" },
    h("div", { class: "settings-heading" }, h("span", { class: "scope-label" }, t(GLOBAL_KEYS.includes(key) ? "settings.globalScope" : "settings.workspaceScope")),
      h("h1", { tabindex: "-1" }, t(`settings.${key}`)), h("p", {}, t(GLOBAL_KEYS.includes(key) ? "settings.globalHint" : "settings.workspaceHint"))),
    failure, ...content,
    ["general", "workspace"].includes(key) && h("small", { class: "settings-saved", role: "status" }, t("settings.autoSave")))));
  if (!dialog.isConnected) document.body.append(dialog);
  if (!dialog.open) dialog.showModal();
  refreshRail();
  dialog.querySelector(".settings-heading h1")?.focus({ preventScroll: true });
  if (key === "backends" && refresh) {
    xsb.backends().then((backends) => {
      if (current !== revision || state.settings !== "backends") return;
      const sameNames = state.backends.map((b) => b.name).join("\0") === backends.map((b) => b.name).join("\0");
      state.backends = backends;
      if (sameNames) refreshBackendControls(); else backendList.replaceChildren(...backendCards());
      defaults.paint();
      refreshRail();
      if (!backends.length) backendList.replaceChildren(h("p", { class: "hint" }, t("settings.backendsEmpty")));
    }, (error) => {
      if (current === revision && state.settings === "backends") failure.textContent = error.message;
    });
  }
}

export function settingsBack() {
  if (state.settings) showSettings(state.settings); else closeSettings();
}
