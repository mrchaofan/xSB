/**
 * A window of the app: a BaseWindow whose document (index.html, page.html) is a view of its own, with a
 * transparent background, in the window's stack of views (view-stack.ts).
 *
 * A BrowserWindow always draws its child views over its own document. Here the document is one view among the
 * others, so a web page can go under it too (page-host.ts): while the document shows a dialog or a popover over
 * the page, the page goes under the document and shows through the hole the document leaves for it
 * (renderer/page-slot.js), dimmed by the dialog's backdrop like the rest of the window.
 *
 * The system does not move a window by the draggable regions of such a document. The document reports the pointer
 * pressed on one (renderer/window-drag.js) and the window follows it.
 */
import { BaseWindow, WebContentsView, ipcMain, systemPreferences } from "electron";
import type { BaseWindowConstructorOptions, WebContents, WebPreferences } from "electron";
import { ViewStack } from "./view-stack.ts";

/** By the id of their document, the one the user used last at the end. */
const windows = new Map<number, AppWindow>();

/** Where a window and the pointer were when the user pressed on a draggable region of it. */
const drags = new WeakMap<AppWindow, { x: number; y: number; pointer: [number, number] }>();

/** Whole pixels for Electron. Just left of zero Math.round gives -0, which Electron refuses as an integer and throws. */
const pixels = (value: number): number => Math.round(value) || 0;

/** `x`, `y`: the pointer on the screen, in the document's CSS pixels (renderer/window-drag.js). */
ipcMain.on("xsb:drag", (event, phase: unknown, x: unknown, y: unknown) => {
  const win = AppWindow.of(event.sender);
  if (!win || win.isDestroyed()) return;
  if (phase === "double") return win.titleDoubleClick();
  if (phase === "end") return void drags.delete(win);
  if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) return;
  if (phase === "start") {
    if (win.isFullScreen()) return;
    const [left, top] = win.getPosition();
    return void drags.set(win, { x: left, y: top, pointer: [x, y] });
  }
  const drag = drags.get(win);
  if (phase !== "move" || !drag) return;
  const zoom = event.sender.getZoomFactor();
  win.setPosition(pixels(drag.x + (x - drag.pointer[0]) * zoom), pixels(drag.y + (y - drag.pointer[1]) * zoom));
});

export class AppWindow extends BaseWindow {
  /** The window whose document `contents` is. */
  static of(contents: WebContents): AppWindow | undefined {
    return windows.get(contents.id);
  }

  static focused(): AppWindow | undefined {
    const win = BaseWindow.getFocusedWindow();
    return win instanceof AppWindow ? win : undefined;
  }

  /** The app's windows, the one the user used last first. */
  static all(): AppWindow[] {
    return [...windows.values()].reverse();
  }

  readonly document: WebContentsView;
  readonly stack: ViewStack;

  constructor(options: BaseWindowConstructorOptions & { webPreferences: WebPreferences }) {
    const { webPreferences, ...window } = options;
    super(window);
    this.document = new WebContentsView({ webPreferences });
    this.document.setBackgroundColor("#00000000");
    this.stack = new ViewStack(this.contentView);
    this.stack.put(this.document, "document");
    const id = this.webContents.id;
    windows.set(id, this);
    const fit = (): void => {
      const { width, height } = this.getContentBounds();
      this.document.setBounds({ x: 0, y: 0, width, height });
    };
    fit();
    this.on("resize", fit);
    // A BrowserWindow gives its document the keyboard and takes its title; this window does so itself. A view that
    // has the keyboard (a page, a menu) keeps it.
    const focus = (): void => {
      if (!this.contentView.children.some((view) => view instanceof WebContentsView && view.webContents.isFocused())) this.webContents.focus();
    };
    this.on("focus", () => {
      windows.delete(id);
      windows.set(id, this);
      focus();
    });
    this.webContents.once("did-finish-load", () => { if (this.isFocused()) focus(); });
    this.webContents.on("page-title-updated", (_event, title) => this.setTitle(title));
    this.on("closed", () => {
      windows.delete(id);
      if (!this.webContents.isDestroyed()) this.webContents.close();
    });
  }

  /** A double click on the title bar: what macOS is set to do (zoom, minimize or nothing); elsewhere, maximize. */
  titleDoubleClick(): void {
    const action = process.platform === "darwin" ? systemPreferences.getUserDefault("AppleActionOnDoubleClick", "string") : "Maximize";
    if (action === "Minimize") this.minimize();
    else if (action !== "None") this.isMaximized() ? this.unmaximize() : this.maximize();
  }

  get webContents(): WebContents {
    return this.document.webContents;
  }

  loadURL(url: string): Promise<void> {
    return this.webContents.loadURL(url);
  }
}
