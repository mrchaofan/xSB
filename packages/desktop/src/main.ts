/**
 * The desktop app's main process: windows, and what only the operating system
 * can do for them (folder dialog, file protocol, reveal in Finder).
 *
 *   renderer (../renderer) --window.xsb--> preload.cjs --ipc--> here --> Workspace --ACP--> hub
 *
 * A window has at most one workspace. Without one it shows the welcome page;
 * everything about an open workspace is in workspace.ts.
 *
 * The app runs once: starting it again shows the one that runs. It lives
 * until the user quits it, not until its windows are gone: closing the last
 * window hides it. The hubs of the workspaces it opened live as long as it
 * does, and are stopped when it quits. Quitting while agents are at work asks
 * first; what is then cut short is given up, not taken up again on the next start.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BrowserWindow, Menu, app, clipboard, dialog, ipcMain, nativeImage, net, protocol, session, shell, webContents } from "electron";
import { Paths, approvePlugin, consultationSettings, setConsultation, describeBackends, ensurePluginRoot, findCommand, limitSettings, listPlugins, projectLanguageSetting, setLimit, setPluginEnabled, setProjectLanguage, stopHub, pluginApprovals, revokePluginApproval } from "@xsb/hub";
import { explain, languageOf, reasonOf } from "@xsb/protocol";
import type { Answer, Language } from "@xsb/protocol";
import { BadAddress } from "./address.ts";
import { AgentClis, agentCli, configPath } from "./agent-cli.ts";
import { Ark, ROUTED_MODEL, arkLaunch, readArkBindings } from "./ark.ts";
import type { BackendView, Event } from "./bridge.ts";
import { serveBrowser } from "./browser.ts";
import { imagesFromPaths } from "./clipboard-image.ts";
import { Clis, wrapped } from "./clis.ts";
import { notice, setUpNotices } from "./notices.ts";
import { PageHost } from "./page-host.ts";
import { PREVIEW_PARTITION, Pages } from "./pages.ts";
import { ARTIFACT_SCHEME, Workspace } from "./workspace.ts";
import type { Notice } from "./workspace.ts";

/** The built-in pages are served as `app://xsb/…` from this directory, never as file:// URLs. */
const APP_SCHEME = "app";
const RENDERER = fileURLToPath(new URL("../renderer/", import.meta.url));
const PRELOAD = fileURLToPath(new URL("./preload.cjs", import.meta.url));

/** Set up once this is known to be the one running app, and before any hub is started: the hub inherits the PATH it sets up, and finds the agents' programs on it. */
let clis: Clis;
let agentClis: AgentClis;
let ark: Ark;

/** The hub's backends, with which of them lack their program. */
async function backends(workspace?: Workspace): Promise<BackendView[]> {
  const list = workspace ? await workspace.backends() : describeBackends(clis.path()).map((b) => ({ name: b.name, command: [b.command, ...b.args].join(" "), installed: b.installed }));
  return list.map((b) => {
    const cli = wrapped(b.command.split(" ")[0]);
    const via = cli ? ark.bindings()[agentCli(cli)] : undefined;
    return { ...b, installed: cli ? !clis.missing(cli) : b.installed, missing: cli && clis.missing(cli) ? cli : undefined,
      cli: cli ? agentCli(cli) : undefined, configPath: cli ? configPath(agentCli(cli)) : undefined,
      ark: via && { profile: via.profile, model: via.model } };
  });
}

/** The language the user's system is in: what the pages are worded in, and what the hub is told the user reads. */
const language = (): Language => languageOf(app.getPreferredSystemLanguages());

/** The few things main says itself. Everything else a window says is the renderer's (../renderer/text.js). */
type Words = {
  locate: (command: string) => string;
  notRunnable: (file: string) => string;
  noProgram: (agent: string, program: string) => string;
  badAddress: string;
  agentControl: string;
  /** A notification of the system: what became of an agent's work (`Notice`). */
  notice: (n: Notice) => { title: string; body: string };
  /** Asking before a quit that cuts agents short: `names` are theirs. */
  quit: (names: string[]) => { message: string; detail: string; quit: string; stay: string };
  /** The application menu. */
  menu: { settings: string; file: string; newWindow: string; openFolder: string; openRecent: string; clearRecent: string; noRecent: string;
    closeTabOrWindow: string; edit: string; view: string; window: string; help: string; reload: string; devTools: string };
  /** Asking before a folder that is not a workspace yet becomes one. */
  makeWorkspace: (folder: string) => { message: string; detail: string; create: string; cancel: string };
};

const TEXT: Record<Language, Words> = {
  en: {
    locate: (command) => `Locate the ${command} program`,
    notRunnable: (file) => `${file} is not a program that can be run`,
    noProgram: (agent, program) => `Agent "${agent}" runs on ${program}, and the ${program} program was not found on your PATH. Install it, or open this agent's settings and use "Locate…" next to its backend.`,
    badAddress: "Enter a valid address: http, https, file://, or an absolute file path.",
    agentControl: "An agent is controlling this page",
    notice: ({ kind, name, detail }) =>
      ({
        done: { title: `${name} completed a task`, body: detail },
        cancelled: { title: `${name}’s task was cancelled`, body: detail },
        interrupted: { title: `${name}’s task was interrupted`, body: detail },
        workflow: { title: `${name}’s workflow finished`, body: detail },
        failed: { title: `${name}: something failed`, body: detail },
        confirm: { title: `${name} needs your decision`, body: detail },
        permission: { title: `${name} asks for permission`, body: detail },
        question: { title: `${name} has a question for you`, body: detail },
        background: { title: `${name}’s background work finished`, body: detail },
      })[kind],
    quit: (names) => ({
      message: names.length === 1 ? `${names[0]} is still working` : `${names.length} agents are still working`,
      detail: `${names.length > 1 ? `${names.join(", ")}. ` : ""}Quitting stops the work in progress, background work included. It will not continue when you open xsb again: unfinished tasks are cancelled, and you will have to ask for them again.`,
      quit: "Quit anyway",
      stay: "Keep working",
    }),
    menu: { settings: "Settings…", file: "File", newWindow: "New Window", openFolder: "Open Folder…", openRecent: "Open Recent", clearRecent: "Clear Recently Opened",
      noRecent: "No Recent Folders", closeTabOrWindow: "Close Tab or Window", edit: "Edit", view: "View", window: "Window", help: "Help", reload: "Reload", devTools: "Developer Tools" },
    makeWorkspace: (folder) => ({ message: `Make ${path.basename(folder)} a workspace?`, detail: `xsb keeps its conversations and workflows in a .xsb2 folder inside:\n${folder}`, create: "Make Workspace", cancel: "Cancel" }),
  },
  "zh-CN": {
    locate: (command) => `选择 ${command} 程序`,
    notRunnable: (file) => `${file} 不是可执行文件`,
    noProgram: (agent, program) => `智能体“${agent}”要用 ${program}，但在 PATH 中没有找到 ${program} 程序。请安装它，或打开这个智能体的设置，在后端旁点“指定路径…”。`,
    badAddress: "请输入有效地址，支持 http、https、file:// 或绝对文件路径。",
    agentControl: "智能体正在控制网页",
    notice: ({ kind, name, detail }) =>
      ({
        done: { title: `${name}的任务已完成`, body: detail },
        cancelled: { title: `${name}的任务已取消`, body: detail },
        interrupted: { title: `${name}的任务已中断`, body: detail },
        workflow: { title: `${name}的工作流已完成`, body: detail },
        failed: { title: `${name}：有工作失败了`, body: detail },
        confirm: { title: `${name}需要你确认`, body: detail },
        permission: { title: `${name}请求授权`, body: detail },
        question: { title: `${name}有问题想问你`, body: detail },
        background: { title: `${name}的后台任务已结束`, body: detail },
      })[kind],
    quit: (names) => ({
      message: names.length === 1 ? `${names[0]}还在工作` : `还有 ${names.length} 个智能体在工作`,
      detail: `${names.length > 1 ? `${names.join("、")}。` : ""}退出会中断正在进行的工作，包括后台任务。再次打开 xsb 时它不会自动继续：未完成的任务记为已取消，需要你重新交代。`,
      quit: "仍然退出",
      stay: "继续工作",
    }),
    menu: { settings: "设置…", file: "文件", newWindow: "新建窗口", openFolder: "打开文件夹…", openRecent: "打开最近的工作区", clearRecent: "清除最近打开记录",
      noRecent: "没有最近打开的工作区", closeTabOrWindow: "关闭标签页或窗口", edit: "编辑", view: "视图", window: "窗口", help: "帮助", reload: "重新加载", devTools: "开发者工具" },
    makeWorkspace: (folder) => ({ message: `把“${path.basename(folder)}”设为工作区？`, detail: `xsb 会在这个文件夹里新建 .xsb2 目录，保存会话和工作流：\n${folder}`, create: "设为工作区", cancel: "取消" }),
  },
};

/**
 * What went wrong, in the user's language. The hub cannot know that the wrapper it misses ships with this app:
 * what the user lacks then is the program the wrapper is built around.
 */
function say(e: unknown): string {
  const facts = (e as { data?: { agent?: string; command?: string } }).data;
  const program = reasonOf(e) === "backend_not_installed" && facts?.command ? wrapped(facts.command) : undefined;
  return program ? TEXT[language()].noProgram(facts!.agent ?? "", program) : explain(e, language());
}

/** Ask the user where a program is. Whether they said. */
async function locateProgram(win: BrowserWindow, command: string): Promise<boolean> {
  const text = TEXT[language()];
  const { filePaths } = await dialog.showOpenDialog(win, { title: text.locate(command), properties: ["openFile", "showHiddenFiles"] });
  if (!filePaths[0]) return false;
  if (!clis.setPath(command, filePaths[0])) throw new Error(text.notRunnable(filePaths[0]));
  return true;
}

/** Confirmation lives in main: an IPC caller cannot create a missing config without this user decision. */
async function revealCliConfig(win: BrowserWindow, name: "codex" | "claude"): Promise<boolean> {
  let config = await agentClis.config(name);
  if (!config.exists) {
    const zh = language() === "zh-CN";
    const choice = await dialog.showMessageBox(win, {
      type: "info",
      message: zh ? `创建 ${name === "claude" ? "Claude Code" : "Codex"} 配置文件？` : `Create a ${name === "claude" ? "Claude Code" : "Codex"} configuration file?`,
      detail: zh
        ? `这个文件还不存在，将使用模板创建：\n${config.path}\n\n${name === "codex" ? "默认只读，执行命令需要确认。可修改字段附有注释。" : "默认请求操作确认。字段说明保存在旁边的 settings.README.md。"}\n\n创建后会在文件管理器中显示。使用前仍需登录，或按说明配置你的服务。`
        : `This file does not exist yet. A template will be created at:\n${config.path}\n\n${name === "codex" ? "Read-only by default, with command approval. Editable fields have comments." : "Operations request approval by default. Field notes are in the adjacent settings.README.md."}\n\nThen it will be shown in your file manager. Sign in or configure your provider before use.`,
      buttons: zh ? ["取消", "创建并查看"] : ["Cancel", "Create and show"], defaultId: 1, cancelId: 0,
    });
    if (choice.response !== 1) return false;
    config = await agentClis.config(name, true, language());
  }
  shell.showItemInFolder(config.path);
  return true;
}

/** Ask before a step of Volcengine Ark is taken: each is the user's (ark.ts). Whether they said yes. */
async function confirmStep(win: BrowserWindow, message: string, detail: string, ok: string): Promise<boolean> {
  const zh = language() === "zh-CN";
  const { response } = await dialog.showMessageBox(win, { type: "question", message, detail, buttons: [zh ? "取消" : "Cancel", ok], defaultId: 1, cancelId: 0 });
  return response === 1;
}

const AGENT_NAMES = { claude: "Claude Code", codex: "Codex" } as const;

/**
 * When a change of how xSB's agent is reached applies. Each conversation's agent program is one process, started by
 * the launcher (clis.ts) once and kept across its turns (the hub's backends.ts): a new conversation starts its own at
 * once, one that is open keeps the one it has until the app, and with it the hub, restarts.
 */
const effect = (zh: boolean): string => zh
  ? "新建的对话立即生效；已打开的对话在重启应用后生效。"
  : "New conversations use this at once; conversations already open use it after the app restarts.";

async function loginArk(win: BrowserWindow) {
  const zh = language() === "zh-CN";
  const detail = zh
    ? "将运行 arkcli auth login volc-sso，并在浏览器中打开火山引擎登录页。请在浏览器中完成登录，应用会等待登录完成。\n\n登录凭据由 arkcli 保存，xSB 不会读取或保存你的密码。"
    : "This runs arkcli auth login volc-sso and opens the Volcengine sign-in page in your browser. Finish signing in there; the app waits for it.\n\narkcli keeps the credentials; xSB never reads or stores your password.";
  if (!(await confirmStep(win, zh ? "登录火山引擎账号？" : "Sign in to Volcengine?", detail, zh ? "登录" : "Sign in"))) return null;
  return ark.login((url) => win.webContents.send("xsb:event", { arkLoginUrl: url } satisfies Event));
}

/** What in Claude's own settings would win over the environment xSB gives it: settings `env` is applied over it. */
function claudeOverrides(): string[] {
  try {
    const settings = JSON.parse(fs.readFileSync(configPath("claude"), "utf8"));
    // Elsewhere xSB's `--settings` ranks above these (ark.ts claudeFiles); the key it cannot put there, nor on Windows anything.
    const keys = (process.platform === "win32" ? ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_MODEL"] : ["ANTHROPIC_AUTH_TOKEN"])
      .filter((key) => settings?.env?.[key] !== undefined);
    return settings?.apiKeyHelper ? [...keys, "apiKeyHelper"] : keys;
  } catch { return []; }
}

/** Have xSB's agent use the plan (model) or its own configuration again (null), once the user agreed. Whether it changed. */
async function bindArk(win: BrowserWindow, name: "claude" | "codex", profile: string | null, model?: string): Promise<boolean> {
  const zh = language() === "zh-CN";
  const agent = AGENT_NAMES[name];
  if (profile === null) {
    const detail = zh
      ? `xSB 中的 ${agent} 将恢复使用它自己的配置和登录。${effect(true)}`
      : `${agent} in xSB uses its own configuration and sign-in again. ${effect(false)}`;
    if (!(await confirmStep(win, zh ? `解除 ${agent} 的火山方舟接入？` : `Stop ${agent} using Volcengine Ark?`, detail, zh ? "解除" : "Stop using"))) return false;
    await ark.bind(name, null);
    return true;
  }
  if (typeof model !== "string") throw new Error("model is required");
  const plan = await ark.profile(profile);
  const models = await ark.models(profile);
  if (!models.some((m) => m.name === model)) throw new Error(zh ? "该套餐不提供这个模型" : "This plan does not serve that model");
  const shown = model === ROUTED_MODEL ? (zh ? "智能路由" : "Smart routing") : model;
  const address = name === "claude" ? plan.baseUrl.replace(/\/v3$/, "") : plan.baseUrl;
  const winning = name === "claude" ? claudeOverrides() : [];
  const warning = winning.length
    ? (zh ? `\n\n注意：你的 Claude 配置文件中设置了 ${winning.join("、")}，Claude 会优先使用它们，接入可能不生效。` : `\n\nNote: your Claude settings file sets ${winning.join(", ")}, which Claude prefers; this may not take effect.`)
    : "";
  const detail = zh
    ? `xSB 中的 ${agent} 将改用火山方舟：\n套餐：${plan.name}\n模型：${shown}\n地址：${address}\n\n这会覆盖 ${agent} 自己配置的接口地址和密钥，只在 xSB 中生效：${agent} 的配置文件不会被修改，终端中的 ${agent} 保持不变。密钥由 arkcli 保管，每次启动时从 arkcli 读取，xSB 不保存密钥。\n\n${effect(true)}${warning}`
    : `${agent} in xSB will use Volcengine Ark:\nPlan: ${plan.name}\nModel: ${shown}\nAddress: ${address}\n\nThis overrides the API address and key ${agent} is configured with, in xSB only: ${agent}'s configuration files are not changed, and ${agent} in your terminal stays as it is. arkcli keeps the key; it is read from arkcli each time the agent starts, and xSB does not store it.\n\n${effect(false)}${warning}`;
  if (!(await confirmStep(win, zh ? `让 ${agent} 使用火山方舟？` : `Have ${agent} use Volcengine Ark?`, detail, zh ? "确认接入" : "Use Ark"))) return false;
  await ark.bind(name, { profile, model, baseUrl: plan.baseUrl });
  return true;
}

/** Main webContents id -> its workspace, reserved as soon as opening starts. */
const windows = new Map<number, string>();
/**
 * Project -> its workspace: the app's connection to the project's hub. It stays while the app runs, whether or not
 * a window shows it, for quitting asks every hub the app started whether agents are at work.
 */
const projects = new Map<string, Workspace>();
/** Projects whose connection is being made: a window that opens one meanwhile waits for the same. */
const connecting = new Map<string, Promise<Workspace>>();

const workspaceOf = (id: number): Workspace | undefined => projects.get(windows.get(id) ?? "");

/** The user's tool servers changed: the hubs they reach let their conversations take them. Answers the new list. */
async function toolsChanged(scope: "global" | "project", workspace: Workspace | undefined) {
  const reached = scope === "global" ? [...projects.values()] : workspace ? [workspace] : [];
  await Promise.all(reached.map((w) => w.applyTools().catch(() => undefined)));
  return listPlugins(workspace?.paths);
}

/** Tell a project's workspace whether a window shows it: with none, nobody is there to answer its agents' questions. */
const showing = (project: string): void => projects.get(project)?.setShown([...windows.values()].includes(project));
/** The user asked the app to quit: from then on a window that closes is closed. */
let quitting = false;
/** The user quit while agents were at work, having been asked: their hubs give that work up. */
let abandoning = false;
/** Windows on their way out: closed by the user, not gone yet. They no longer count as windows the app has. */
const leaving = new Set<number>();
/** webContents id -> the web pages of its window's side panel. */
const panels = new Map<number, Pages>();

// ---- recently opened workspaces ---------------------------------------------

type Recent = { name: string; path: string };
const recentFile = (): string => path.join(app.getPath("userData"), "recent.json");

function recent(): Recent[] {
  try {
    return JSON.parse(fs.readFileSync(recentFile(), "utf8"));
  } catch {
    return [];
  }
}

function remember(project: string): void {
  const list = [{ name: path.basename(project), path: project }, ...recent().filter((r) => r.path !== project)].slice(0, 10);
  fs.writeFileSync(recentFile(), JSON.stringify(list, null, 2));
  buildMenu();
}

// ---- the application menu ---------------------------------------------------

/** The app's window in front, if any. */
const focusedAppWindow = (): BrowserWindow | undefined => {
  const win = BrowserWindow.getFocusedWindow();
  return win && panels.has(win.webContents.id) ? win : undefined;
};

/** The renderer owns its tabs, but keyboard focus inside a native page belongs to the host. */
function closeTabOrWindow(): void {
  const win = BrowserWindow.getFocusedWindow();
  if (!win) return;
  const id = win.webContents.id;
  const pages = panels.get(id);
  if (!pages || !windows.has(id) || win.webContents.isLoadingMainFrame() || win.webContents.isCrashed()) return win.close();
  win.webContents.send("xsb:event", { closeTabOrWindow: true, pageId: pages.host.focusedPage() } satisfies Event);
}

/** Open a workspace from the menu or command line. Confirm before initializing a folder picked by the user. */
async function openFolder(project?: string): Promise<void> {
  const win = focusedAppWindow();
  let folder = project;
  if (!folder) {
    const picked = await pickFolder(win);
    if (!picked) return;
    if (!picked.initialized) {
      const words = TEXT[language()].makeWorkspace(picked.path);
      const options = { type: "question" as const, message: words.message, detail: words.detail, buttons: [words.cancel, words.create], defaultId: 1, cancelId: 0 };
      const { response } = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options);
      if (response !== 1) return;
    }
    folder = picked.path;
  }
  try {
    if (await openWorkspace(folder, win)) win?.webContents.send("xsb:event", { workspaceChanged: true } satisfies Event);
  } catch (e) {
    dialog.showErrorBox("xsb", say(e));
  }
}

/** Built again when the recent folders change. */
function buildMenu(): void {
  const words = TEXT[language()].menu;
  const mac = process.platform === "darwin";
  const settings: Electron.MenuItemConstructorOptions = { label: words.settings, accelerator: "CmdOrCtrl+,",
    click: () => focusedAppWindow()?.webContents.send("xsb:event", { openSettings: true } satisfies Event) };
  const recents = recent();
  const template: Electron.MenuItemConstructorOptions[] = [
    ...(mac ? [{ role: "appMenu" as const, submenu: [{ role: "about" as const }, { type: "separator" as const }, settings, { type: "separator" as const },
      { role: "services" as const }, { type: "separator" as const }, { role: "hide" as const }, { role: "hideOthers" as const }, { role: "unhide" as const },
      { type: "separator" as const }, { role: "quit" as const }] }] : []),
    { label: words.file, submenu: [
      { label: words.newWindow, accelerator: "CmdOrCtrl+Shift+N", click: () => void createWindow() },
      { type: "separator" },
      { label: words.openFolder, accelerator: "CmdOrCtrl+O", click: () => void openFolder() },
      { label: words.openRecent, submenu: recents.length
        ? [...recents.map((r) => ({ label: r.path.replace(os.homedir(), "~"), click: () => void openFolder(r.path) })),
           { type: "separator" as const }, { label: words.clearRecent, click: () => { fs.writeFileSync(recentFile(), "[]"); buildMenu(); } }]
        : [{ label: words.noRecent, enabled: false }] },
      { type: "separator" },
      ...(mac ? [] : [settings, { type: "separator" as const }]),
      { label: words.closeTabOrWindow, accelerator: "CmdOrCtrl+W", click: closeTabOrWindow },
      ...(mac ? [] : [{ role: "quit" as const }]),
    ] },
    { label: words.edit, role: "editMenu" },
    { label: words.view, submenu: [
      { label: words.reload, role: "reload" }, { label: words.devTools, role: "toggleDevTools" }, { type: "separator" },
      { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" }, { type: "separator" }, { role: "togglefullscreen" },
    ] },
    { label: words.window, role: "windowMenu" },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---- windows ----------------------------------------------------------------

// ---- one window per workspace -----------------------------------------------

/** A folder as one name: absolute, with links resolved, so two spellings of it are the same workspace. */
function canonical(folder: string): string {
  const resolved = path.resolve(folder);
  try { return fs.realpathSync.native(resolved); } catch { return resolved; }
}

/** The window showing or opening a workspace. A closing window can be replaced. */
function windowShowing(project: string): BrowserWindow | undefined {
  for (const [id, shown] of windows) {
    if (shown !== project || leaving.has(id)) continue;
    const contents = webContents.fromId(id);
    const win = contents && BrowserWindow.fromWebContents(contents);
    if (win && !win.isDestroyed()) return win;
  }
  return undefined;
}

/** Bring a window to the front, the hidden last one included. */
function bringForward(win: BrowserWindow): void {
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

/** Create a welcome window, or start its renderer with the requested workspace already attached. */
async function createWindow(paths?: Paths): Promise<void> {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 600,
    // 没有单独的标题栏，系统的窗口按钮放进界面的头部（renderer/styles.css 的 --bar 52px）：
    // macOS 是左上角的红绿灯，垂直居中；Windows/Linux 是右上角的按钮覆盖层，颜色跟着主题（windowColors）。
    ...(process.platform === "darwin"
      ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 18, y: 20 } }
      : { titleBarStyle: "hidden" as const, titleBarOverlay: { color: "#ffffff", symbolColor: "#474747", height: 52 } }),
    webPreferences: { preload: PRELOAD },
  });
  const id = win.webContents.id;
  const shell = { preload: PRELOAD, overlayUrl: `${APP_SCHEME}://xsb/overlay.html`, editorUrl: `${APP_SCHEME}://xsb/annotation.html`, controlText: TEXT[language()].agentControl };
  const pages = new Pages(new PageHost(win, shell), { ...shell, pageWindowUrl: `${APP_SCHEME}://xsb/page.html`,
    // The same rule as the window's style (renderer/backend-icons.js): a backend named for claude is claude's.
    toneOf: (sessionId) => /claude/i.test((sessionId && workspaceOf(id)?.backendOf(sessionId)) || "") ? "claude" : "default" });
  panels.set(id, pages);
  // A window shows the app and nothing else. A link in what an agent wrote opens as a page of the side panel.
  const follow = (url: string): void => {
    if (/^https?:/.test(url)) pages.open(url);
  };
  win.webContents.setWindowOpenHandler(({ url }) => (follow(url), { action: "deny" }));
  win.webContents.on("will-navigate", (event, url) => {
    event.preventDefault();
    follow(url);
  });
  win.webContents.on("context-menu", (_event, params) => {
    const items: Electron.MenuItemConstructorOptions[] = [];
    if (params.isEditable) items.push({ role: "undo" }, { role: "redo" }, { type: "separator" }, { role: "cut" });
    if (params.selectionText || params.isEditable) items.push({ role: "copy" });
    if (params.isEditable) items.push({ role: "paste" }, { role: "selectAll" });
    if (items.length) Menu.buildFromTemplate(items).popup({ window: win });
  });
  // The last window does not close: it hides, with its workspace as it is, until the app is shown again or quits.
  win.on("close", (event) => {
    if (quitting || panels.size - leaving.size > 1) return void leaving.add(id);
    event.preventDefault();
    win.hide();
  });
  win.on("closed", () => {
    leaving.delete(id);
    const project = windows.get(id);
    windows.delete(id);
    if (project) showing(project);
    pages.dispose();
    panels.delete(id);
  });
  if (paths) await attachWorkspace(win, paths).catch((e) => dialog.showErrorBox("xsb", say(e)));
  if (!win.isDestroyed() && !leaving.has(id)) {
    try { await win.loadURL(`${APP_SCHEME}://xsb/index.html`); }
    catch (e) { if (!win.isDestroyed() && !leaving.has(id)) throw e; }
  }
}

/** The project's workspace, connected: the one there is, or a new connection when there is none or it was lost. */
function connect(paths: Paths): Promise<Workspace> {
  const { project } = paths;
  const current = projects.get(project);
  if (current?.connected) return Promise.resolve(current);
  let pending = connecting.get(project);
  if (!pending) {
    const send = (event: Event): void => {
      for (const [id, shown] of windows) if (shown === project) webContents.fromId(id)?.send("xsb:event", event);
    };
    // The workspace may have been closed and reopened by the time the notification is clicked.
    const notify = (n: Notice): void => {
      const win = windowShowing(project);
      if (!win) return;
      const { title, body } = TEXT[language()].notice(n);
      notice(win, title, body, () => {
        const target = windowShowing(project);
        if (!target) return;
        bringForward(target);
        target.webContents.send("xsb:event", { showAgent: n.agentId, entryId: n.entryId } satisfies Event);
      });
    };
    const shownWindow = () => {
      return windowShowing(project);
    };
    // Include earlier opens still waiting for their Hub. Only a folder claiming this UUID can be its copy.
    const projectId = paths.projectId;
    const siblingRoots = [...new Set([...projects.keys(), ...connecting.keys()])].filter(root => root !== project && new Paths(root).projectId === projectId);
    pending = Workspace.open(paths, clis.env(), language(), say, send, notify, {
      url: async (request, signal) => {
        const win = shownWindow();
        if (!win || signal.aborted) return { action: "cancel" };
        const url = new URL(request.url);
        if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) return { action: "decline" };
        const zh = language() === "zh-CN";
        const choice = await dialog.showMessageBox(win, { type: "question", message: request.message, detail: url.href,
          buttons: zh ? ["取消", "打开授权页面"] : ["Cancel", "Open authorization page"], defaultId: 1, cancelId: 0, signal });
        if (signal.aborted) return { action: "cancel" };
        if (choice.response !== 1) return { action: "decline" };
        await shell.openExternal(url.href);
        return { action: "accept" };
      },
    }, siblingRoots)
      .then((created) => {
        current?.close();
        projects.set(project, created);
        return created;
      })
      .finally(() => connecting.delete(project));
    connecting.set(project, pending);
  }
  return pending;
}

/** Reuse a welcome window, focus the workspace's own window, or open a new one. True asks the caller to redraw. */
async function openWorkspace(project: string, source?: BrowserWindow): Promise<boolean> {
  const paths = new Paths(canonical(project));
  const existing = windowShowing(paths.project);
  if (existing) {
    bringForward(existing);
    // The offline indicator in this workspace also uses open to reconnect its Hub.
    if (existing !== source || projects.get(paths.project)?.connected || connecting.has(paths.project)) return false;
    return attachWorkspace(existing, paths);
  }
  if (source && !source.isDestroyed()) {
    const id = source.webContents.id;
    if (panels.has(id) && !leaving.has(id) && !windows.has(id)) return attachWorkspace(source, paths);
  }
  await createWindow(paths);
  return false;
}

async function attachWorkspace(win: BrowserWindow, paths: Paths): Promise<boolean> {
  const id = win.webContents.id;
  const reconnecting = windows.has(id);
  // Reserve both the folder and the window before waiting on its Hub.
  windows.set(id, paths.project);
  try {
    await connect(paths);
    if (win.isDestroyed() || leaving.has(id)) return false;
    remember(paths.project);
    return true;
  } catch (e) {
    if (!reconnecting) windows.delete(id);
    throw e;
  } finally {
    showing(paths.project);
  }
}

async function pickFolder(win?: BrowserWindow): Promise<{ path: string; initialized: boolean } | null> {
  const options: Electron.OpenDialogOptions = { properties: ["openDirectory", "createDirectory"] };
  const { filePaths } = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
  if (!filePaths[0]) return null;
  return { path: filePaths[0], initialized: fs.existsSync(new Paths(filePaths[0]).dir) };
}

// ---- window.xsb -------------------------------------------------------------

/** Where a window's document laid out a page: a rectangle of numbers, or null for nowhere. */
function boundsOf(given: unknown): Electron.Rectangle | null {
  const r = given as Electron.Rectangle | null | undefined;
  if (!r || typeof r !== "object") return null;
  return [r.x, r.y, r.width, r.height].every((n) => typeof n === "number" && Number.isFinite(n)) ? { x: r.x, y: r.y, width: r.width, height: r.height } : null;
}

/** Read a targeted renderer submission. Malformed or obsolete replies must never turn into chat input. */
function answerOf(given: unknown): Answer {
  const a = given as Answer | undefined;
  if (!a || typeof a !== "object" || typeof a.questionId !== "string" || !a.questionId) throw Error("Missing question identity");
  if (a.skipped === true) return { questionId: a.questionId, skipped: true };
  const text = (v: unknown) => typeof v === "string";
  if (!Array.isArray(a.answers) || !a.answers.every((v) => v === null || text(v) || (Array.isArray(v) && v.every(text)))) throw Error("Invalid form answers");
  return { questionId: a.questionId, answers: a.answers };
}
const WORKSPACE_CALLS = new Set(["composerState","setComposerOption","newSession","renameConversation","setAutoArchive","setConversationArchived","setAvatar","setBackend","conversationFiles","refreshArtifact","stopWorkflow","history","send","resend","cancelMessage","sendMessageNow","migrate","deleteConversation","cleanUp","cancel","cancelBackground","clear","permit"]);

ipcMain.on("xsb:language", (event) => {
  event.returnValue = language();
});

/** What a window asks of main. An error reaches it worded in the user's language. */
ipcMain.handle("xsb", async (event, method: string, ...args: any[]) => {
  try {
    return await call(event, method, args);
  } catch (e) {
    throw new Error(say(e));
  }
});

async function call(event: Electron.IpcMainInvokeEvent, method: string, args: any[]): Promise<unknown> {
  const win = BrowserWindow.fromWebContents(event.sender)!;
  const workspace = workspaceOf(event.sender.id);
  // The caller's pages: those of its window's side panel, or, for a page's own window, those the page is among.
  // The caller is a window's document, or one the window draws over its pages (its overlay, a note's editor).
  const pages = [...panels.values()].find((p) => p.hostOwning(event.sender));
  const host = pages?.hostOwning(event.sender);
  if (!pages || !host) throw new Error("this window is closing");
  switch (method) {
    case "contextMenu": {
      // The renderer supplies labels and enabled state, never native roles or executable actions.
      const [items, x, y] = args;
      if (!Array.isArray(items) || items.length > 64 || !items.every(item => item === null ||
        (item && typeof item.label === "string" && item.label.length <= 1000 &&
          (item.disabled === undefined || typeof item.disabled === "boolean") &&
          (item.hint === undefined || typeof item.hint === "string" && item.hint.length <= 2000))) ||
        typeof x !== "number" || !Number.isFinite(x) || typeof y !== "number" || !Number.isFinite(y)) throw new Error("invalid context menu");
      if (!items.some(Boolean)) return null;
      return new Promise<number | null>((resolve) => {
        const menu = Menu.buildFromTemplate(items.map((item, index) => item === null ? { type: "separator" as const } : {
          label: item.label, enabled: !item.disabled, toolTip: item.hint,
          click: () => { if (!item.disabled) resolve(index); },
        }));
        menu.popup({ window: win, x: Math.round(x), y: Math.round(y), callback: () => resolve(null) });
      });
    }
    case "readClipboardImages": {
      const formats = clipboard.availableFormats();
      const fileUrl = formats.includes("public.file-url") ? clipboard.readBuffer("public.file-url").toString("utf8").replace(/\0+$/, "") : "";
      const images = imagesFromPaths(fileUrl || clipboard.readText(), (file) => nativeImage.createFromPath(file).toPNG());
      if (images) return images;
      // A copied non-image file can include an icon/thumbnail; that is not the attachment.
      if (fileUrl || formats.includes("NSFilenamesPboardType")) return null;
      const image = clipboard.readImage();
      return image.isEmpty() ? null : [{ type: "image", mimeType: "image/png", data: image.toPNG().toString("base64") }];
    }
    case "copyText":
      if (typeof args[0] !== "string") throw new Error("text is required");
      return clipboard.writeText(args[0]);
    case "revealArtifact": {
      if (!workspace) throw new Error("this window has no workspace open");
      const artifact = workspace.artifacts.get(args[0]);
      if (!artifact) throw new Error("unknown artifact");
      if (!fs.statSync(artifact.id, { throwIfNoEntry: false })?.isFile()) throw new Error("file not found");
      return shell.showItemInFolder(artifact.id);
    }
    case "openArtifact":
      if (!workspace) throw new Error("this window has no workspace open");
      return workspace.openArtifact(args[0], args[1], args[2]);
    case "openPage":
      return pages.open(args[0], { embedded: args[1] === true, sessionId: args[2] });
    case "page":
      try {
        if (args[1] === "focus") return pages.present(args[0], event.sender, "focus", args[2] !== false);
        if (args[1] === "bounds") return pages.present(args[0], event.sender, "bounds", boundsOf(args[2]));
        if (["annotate", "annotationSave", "annotationDiscard", "annotationsClear", "annotationsRemove"].includes(args[1])) return pages.annotate(args[0], event.sender, args[1], args[2]);
        return pages.call(args[0], args[1], args[2]);
      } catch (e) {
        throw e instanceof BadAddress ? new Error(TEXT[language()].badAddress) : e;
      }
    case "pageWindow":
      return pages.shownIn(event.sender);
    // Menus over the window, web pages included (overlay.ts): the window's document asks, the overlay answers.
    case "overlay":
      if (event.sender !== host.document) throw new Error("only the window's document opens its overlay");
      if (!args[0] || typeof args[0] !== "object" || typeof args[0].kind !== "string" || JSON.stringify(args[0]).length > 100_000) throw new Error("invalid overlay");
      return host.overlay.show(args[0], event.sender);
    case "overlayDone":
      if (host.overlay.owns(event.sender) && Number.isSafeInteger(args[0])) host.overlay.done(args[0], args[1]);
      return;
    case "load": {
      if (!workspace) return { workspace: null, recent: recent() };
      // The launchers are ready at app startup. Take the workspace snapshot last so live events follow it.
      const available = await backends(workspace);
      return { ...await workspace.load(), backends: available, pages: pages.list() };
    }
    case "pickFolder":
      return pickFolder(win);
    case "open":
      return openWorkspace(args[0], win);
    case "backends":
      await clis.refresh();
      return backends(workspace);
    case "locateProgram":
      return locateProgram(win, args[0]);
    case "cliConfig":
      return agentClis.config(agentCli(args[0]));
    case "revealCliConfig":
      return revealCliConfig(win, agentCli(args[0]));
    case "installCli":
      return agentClis.install(agentCli(args[0]));
    case "checkCli":
      return agentClis.check(agentCli(args[0]));
    // Volcengine Ark (ark.ts): every step that changes something is confirmed here, not in the page.
    case "arkStatus":
      return ark.status();
    case "arkModels":
      return ark.models(String(args[0]));
    case "arkLogin":
      return loginArk(win);
    case "arkCancelLogin":
      return ark.cancelLogin();
    case "arkBind":
      return bindArk(win, agentCli(args[0]), args[1] === null ? null : String(args[1]), args[2]);
    case "newWindow":
      return createWindow();
    case "closeWindow":
      if (panels.has(event.sender.id)) win.close();
      return;
    case "windowColors":
      if (process.platform !== "darwin") win.setTitleBarOverlay({ color: String(args[0]), symbolColor: String(args[1]) });
      return;
    // Plugins (hub's plugins.ts): folders the user puts in place. The machine's reach every open project.
    case "plugins":
      return listPlugins(workspace?.paths);
    case "setPluginEnabled":
      setPluginEnabled(args[0], args[1], args[2] === true, workspace?.paths);
      return toolsChanged(args[0], workspace);
    case "approvePlugin":
      if (!workspace) throw new Error("this window has no workspace open");
      approvePlugin(workspace.paths, args[0]);
      return toolsChanged("project", workspace);
    // Limits are the machine's (~/.xsb2_global/config.json): per backend, and the hub's. The hub reads them on every use.
    case "limitSettings":
      return limitSettings();
    case "setLimit":
      return setLimit(args[0] ?? null, args[1], args[2]);
    // The workspace's working language (.xsb2/config.json).
    case "projectLanguage":
      if (!workspace) throw new Error("this window has no workspace open");
      return projectLanguageSetting(workspace.paths) ?? null;
    case "setProjectLanguage":
      if (!workspace) throw new Error("this window has no workspace open");
      return setProjectLanguage(workspace.paths, args[0]);
    case "consultationSettings":
      return consultationSettings(workspace?.paths);
    case "setConsultation": {
      const settings = setConsultation(args[0], args[1], workspace?.paths);
      await toolsChanged(args[0], workspace);
      return settings;
    }
    case "reloadPlugins":
      return toolsChanged("global", workspace);
    case "revealPlugins":
      return shell.openPath(ensurePluginRoot(args[0], workspace?.paths));
    case "pluginApprovals":
      return pluginApprovals();
    case "revokePluginApproval":
      revokePluginApproval(args[0]);
      return toolsChanged("global", workspace);
  }
  if (!workspace) throw new Error("this window has no workspace open");
  if (method === "showHistory") {
    // The page is sent once as a transcript event, ordered before subsequent live edits.
    await workspace.history(args[0], args[1] === true);
    return;
  }
  // A message's id is the workspace's to choose: the renderer sends content, or names an entry to send again.
  if (method === "answerQuestion" || method === "send" && args[4] !== undefined) return workspace.answerQuestion(args[0], answerOf(method === "send" ? args[4] : args[1]));
  if (method === "send") return workspace.send(args[0], args[1], typeof args[2] === "string" ? args[2] : undefined);
  if (["resend", "cancelMessage", "sendMessageNow"].includes(method) && (typeof args[0] !== "string" || typeof args[1] !== "string")) throw new Error("resend takes an agent and an entry");
  if (method === "cancelBackground" && args.slice(0, 3).some(arg => typeof arg !== "string")) throw new Error("cancelBackground takes an agent, a type and an id");
  if (WORKSPACE_CALLS.has(method)) return (workspace as any)[method](...args);
  throw new Error(`unknown method ${method}`);
}

// ---- app --------------------------------------------------------------------

// Two schemes, two origins. The app's own pages are `app://xsb/…`. Artifacts
// (files agents wrote) are `xsb-artifact://…`: the renderer can show one in
// <img>, <iframe> or fetch() without access to the file system, and what an
// agent wrote never runs in the app's origin.
const web = { standard: true, secure: true, supportFetchAPI: true };
protocol.registerSchemesAsPrivileged([
  { scheme: APP_SCHEME, privileges: web },
  { scheme: ARTIFACT_SCHEME, privileges: { ...web, corsEnabled: true } },
]);

/** Types of the files that are read in ranges. Everything else is read whole, and Chromium names its type. */
const RANGED: Record<string, string> = { ".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm" };

/** A file as the answer to a request. A video is asked for in ranges and plays only if answered in ranges. */
function serveFile(file: string, request: Request): Response | Promise<Response> {
  const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get("range") ?? "");
  if (!range || !(range[1] || range[2])) return net.fetch(pathToFileURL(file).href);
  const size = fs.statSync(file, { throwIfNoEntry: false })?.size;
  if (size === undefined) return new Response(null, { status: 404 });
  // "a-b", "a-" (from a to the end) or "-n" (the last n bytes)
  const start = range[1] ? Number(range[1]) : Math.max(size - Number(range[2]), 0);
  const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
  if (start > end) return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}` } });
  return new Response(Readable.toWeb(fs.createReadStream(file, { start, end })) as ReadableStream, {
    status: 206,
    headers: {
      "content-range": `bytes ${start}-${end}/${size}`,
      "content-length": String(end - start + 1),
      "accept-ranges": "bytes",
      "content-type": RANGED[path.extname(file).toLowerCase()] ?? "application/octet-stream",
    },
  });
}

/** The folder a command line names, if it names one: `xsb <folder>` opens that workspace straight away. */
const folderOf = (argv: string[], cwd: string): string | undefined => {
  const folder = argv.slice(app.isPackaged ? 1 : 2).find((arg) => !arg.startsWith("-"));
  return folder && path.resolve(cwd, folder);
};

/** The app's windows, a page's own window included, the one the user used last first. */
let used: BrowserWindow[] = [];
app.on("browser-window-focus", (_event, win) => { used = [win, ...used.filter((w) => w !== win && !w.isDestroyed())]; });

/**
 * Bring the app in front of the user: the window they used last (the hidden last one included), else a window of it,
 * or a new one when it has none.
 */
function reveal(): void {
  const usable = (w: BrowserWindow): boolean => !w.isDestroyed() && (panels.has(w.webContents.id) ? !leaving.has(w.webContents.id) : w.isVisible());
  const win = used.find(usable) ?? BrowserWindow.getAllWindows().find((w) => panels.has(w.webContents.id) && usable(w));
  if (!win) return void createWindow();
  bringForward(win);
}

// One app. A second start hands over the folder it was asked to open and goes away. The folder travels as data:
// the command line the first one is shown has been rearranged by Chromium, and names the folder no longer.
const first = app.requestSingleInstanceLock({ folder: folderOf(process.argv, process.cwd()) });
if (!first) app.quit();
app.on("second-instance", (_event, _argv, _cwd, asked) => {
  const { folder } = asked as { folder?: string };
  if (folder) void openFolder(folder);
  else reveal();
});

void app.whenReady().then(() => {
  if (!first) return;
  setUpNotices();
  buildMenu();
  const backendsDir = path.join(app.getPath("userData"), "backends");
  // Before the launchers are first written: they carry the Ark plan each of xSB's agents uses, and its key comes from
  // the arkcli shipped with the app (ark.ts), which has also written the program Claude is started through by then.
  ark = new Ark({ resync: () => clis.resync(), env: () => clis.env() }, backendsDir);
  // Make the built-in arkcli available by name to the programs the app starts.
  clis = new Clis(backendsDir, {
    builtins: { arkcli: ark.program },
    launchEnv: (program, windows, locate) =>
      arkLaunch(readArkBindings(path.join(backendsDir, "ark.json"))[program as "claude" | "codex"], program, windows, ark.program, backendsDir, locate(program)),
  });
  agentClis = new AgentClis(clis);
  protocol.handle(APP_SCHEME, (request) => {
    const file = path.join(RENDERER, decodeURIComponent(new URL(request.url).pathname));
    const inside = !path.relative(RENDERER, file).startsWith("..");
    return inside && fs.existsSync(file) ? net.fetch(pathToFileURL(file).href) : new Response(null, { status: 404 });
  });
  // Artifacts are served to the app's own pages and to the previews of HTML artifacts (pages.ts), not to websites.
  for (const served of [protocol, session.fromPartition(PREVIEW_PARTITION).protocol]) {
    served.handle(ARTIFACT_SCHEME, async (request) => {
      const url = new URL(request.url);
      if (url.hostname === "history") {
        const workspace = projects.get(url.searchParams.get("workspace") ?? "");
        if (!workspace) return new Response(null, { status: 404 });
        try {
          const image = await workspace.historyImage(url.searchParams.get("ref") ?? "");
          return new Response(Buffer.from(image.data, "base64"), { headers: { "Content-Type": image.mimeType, "Cache-Control": "private, max-age=3600" } });
        } catch { return new Response(null, { status: 404 }); }
      }
      const file = decodeURIComponent(url.pathname.slice(1));
      const shown = [...projects.values()].some((w) => w.canServeArtifact(file, url.searchParams.get("key")));
      return shown ? serveFile(file, request) : new Response(null, { status: 404 });
    });
  }
  // Agents reach the browser of the side panel here (browser.ts): each the one of the window its workspace is open in.
  const browser = serveBrowser(clis.browserSocket, (cwd, contextSocket) => {
    const workspace = Workspace.forBrowser(projects.values(), cwd, contextSocket);
    if (!workspace) return;
    const win = windowShowing(workspace.paths.project);
    const pages = win && panels.get(win.webContents.id);
    return pages && { pages, project: workspace.paths.project, sessionOf: agentId => workspace.sessionOwner(agentId) };
  });
  app.on("will-quit", () => browser.close());
  const folder = folderOf(process.argv, process.cwd());
  if (folder) void openFolder(folder);
  else void createWindow();
});

app.on("activate", reveal);
// Quitting in the middle of work is the user's to decide, knowing what it costs.
app.on("before-quit", (event) => {
  if (quitting) return;
  const names = [...projects.values()].flatMap((workspace) => workspace.working());
  if (names.length) {
    const text = TEXT[language()].quit(names);
    const stay = dialog.showMessageBoxSync({ type: "warning", message: text.message, detail: text.detail, buttons: [text.quit, text.stay], defaultId: 1, cancelId: 1 }) === 1;
    if (stay) return event.preventDefault();
    abandoning = true;
  }
  quitting = true;
});
// The hubs go with the app. Each stops in its own time. What a hub was in the middle of runs again when it is
// next started, unless the user was asked and quit all the same: then it is given up.
app.on("will-quit", () => {
  for (const [project, workspace] of projects) {
    workspace.close();
    stopHub(new Paths(project), abandoning);
  }
});
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
