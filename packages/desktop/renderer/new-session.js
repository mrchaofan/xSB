// 左栏的“新建会话”：点它用默认后端新建；鼠标停一会儿（或按 →）在右边展开子菜单，列出每个后端，选哪个就用哪个新建。
// 默认后端在设置 › 后端里选（preferences.js 的 defaultBackend），存在这台设备上。
import { state } from "./app.js";
import { backendIcon } from "./backend-icons.js";
import { backendTitle } from "./backend-state.js";
import { $, fill, h } from "./dom.js";
import { t } from "./i18n.js";
import { globalPreferences } from "./preferences.js";

/** 新建会话用的后端：设置里选的那个（还在且已安装），否则第一个已安装的。 */
export function defaultBackend() {
  const chosen = globalPreferences().defaultBackend;
  const usable = state.backends.filter((b) => b.installed);
  return (usable.find((b) => b.name === chosen) ?? usable[0] ?? state.backends[0])?.name;
}

// 停留多久才展开，离开多久才收起：划过这一行不弹菜单，从行斜着移进菜单也不会收起。
const OPEN_DELAY = 250, CLOSE_DELAY = 200;

/** create(backend)：用这个后端新建；openSettings：打开设置里选默认后端的地方。返回的 update 在后端或默认后端变了时重画。 */
export function newSessionControl(create, openSettings) {
  const trigger = $("#new-agent");
  const mark = trigger.querySelector(".new-session-backend");
  const menu = h("div", { class: "session-menu new-session-menu", popover: "auto", role: "menu", "aria-label": t("rail.newWith") });
  let openTimer, closeTimer;

  const hide = () => {
    clearTimeout(openTimer);
    clearTimeout(closeTimer);
    if (menu.matches(":popover-open")) menu.hidePopover();
  };
  const run = (work) => () => { hide(); work(); };
  const items = () => [...menu.querySelectorAll('[role="menuitem"]:not(:disabled)')];
  const paint = () => {
    const current = defaultBackend();
    fill(menu, h("small", {}, t("rail.newWith")),
      ...state.backends.map((b) => h("button", { type: "button", role: "menuitem", class: "session-menu-item", disabled: !b.installed,
        onclick: run(() => create(b.name)) },
        backendIcon(b.name), h("span", { class: "session-menu-name" }, backendTitle(b)),
        b.name === current && h("small", {}, t("rail.default")),
        !b.installed && h("small", {}, t("flow.backend.missing")))),
      h("hr"),
      h("button", { type: "button", role: "menuitem", class: "session-menu-item new-session-settings", onclick: run(openSettings) }, t("rail.defaultBackend")));
  };
  const show = (focus) => {
    clearTimeout(closeTimer);
    if (!state.backends.length || trigger.closest(".rail")?.checkVisibility() === false) return;
    if (!menu.matches(":popover-open")) {
      paint();
      if (!menu.isConnected) document.body.append(menu);
      const rect = trigger.getBoundingClientRect();
      menu.style.left = rect.right + 6 + "px";
      menu.style.top = Math.max(8, rect.top - 5) + "px";
      menu.showPopover();
    }
    if (focus) items()[0]?.focus();
  };
  const later = () => { clearTimeout(openTimer); closeTimer = setTimeout(hide, CLOSE_DELAY); };

  trigger.onclick = run(() => create(defaultBackend()));
  trigger.onmouseenter = () => { clearTimeout(closeTimer); openTimer = setTimeout(() => show(false), OPEN_DELAY); };
  trigger.onmouseleave = later;
  menu.onmouseenter = () => clearTimeout(closeTimer);
  menu.onmouseleave = later;
  menu.addEventListener("toggle", () => trigger.setAttribute("aria-expanded", String(menu.matches(":popover-open"))));
  trigger.onkeydown = (e) => {
    if (e.key !== "ArrowRight") return;
    e.preventDefault();
    show(true);
  };
  menu.onkeydown = (e) => {
    const list = items(), at = list.indexOf(document.activeElement);
    if (["ArrowLeft", "Escape"].includes(e.key)) { e.preventDefault(); hide(); trigger.focus(); }
    else if (e.key === "ArrowDown") { e.preventDefault(); list[(at + 1) % list.length]?.focus(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); list[(at - 1 + list.length) % list.length]?.focus(); }
  };

  const update = () => {
    const name = defaultBackend();
    fill(mark, name && backendIcon(name));
    const backend = state.backends.find((b) => b.name === name);
    trigger.title = backend ? t("rail.newDefault", { name: backendTitle(backend) }) : t("flow.new");
    if (menu.matches(":popover-open")) paint();
  };
  update();
  return { update };
}
