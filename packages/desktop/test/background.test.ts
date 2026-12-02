import assert from "node:assert/strict";
import test from "node:test";

class Element {
  attrs = new Map<string, string>();
  children: (Element | string)[] = [];
  onclick?: () => void;
  textContent = "";
  get dataset() { return { terminal: this.attrs.get("data-terminal") }; }
  setAttribute(name: string, value: string) { this.attrs.set(name, value); }
  append(...nodes: (Element | string)[]) { this.children.push(...nodes); }
  replaceChildren(...nodes: (Element | string)[]) { this.children = nodes; }
  querySelectorAll() { return []; }
  find(className: string): Element | undefined {
    if (this.attrs.get("class") === className) return this;
    for (const child of this.children) if (child instanceof Element) {
      const found = child.find(className);
      if (found) return found;
    }
  }
}

test("a pending stop, its late error and its retry belong to the originating conversation", async () => {
  const panel = new Element();
  const calls: string[] = [];
  const result = Promise.withResolvers<void>();
  const xsb = { language: "en", cancelBackground(agent: string) { calls.push(agent); return agent === "A" ? result.promise : Promise.resolve(); } };
  Object.assign(globalThis, { xsb, window: { xsb }, document: { documentElement: {}, querySelectorAll: () => [], querySelector: () => panel, createElement: () => new Element() } });
  const { trackBackground, renderBackground } = await import("../renderer/background.js");
  const item = { type: "terminal", id: "terminal-1", cancellable: true };
  const stop = () => panel.find("btn sm")!;
  for (const agent of ["A", "B"]) trackBackground(agent, [{ ...item, title: agent }]);
  renderBackground("A"); stop().onclick!();
  trackBackground("B", []);
  renderBackground("A");
  assert.ok(stop().attrs.has("disabled"));
  trackBackground("B", [{ ...item, title: "B" }]);
  renderBackground("B");
  assert.ok(!stop().attrs.has("disabled"));
  result.reject(Error("A failed")); await Promise.resolve();
  assert.deepEqual(panel.find("background-title")?.children, ["B"]);
  assert.ok(!panel.find("background-error"));
  stop().onclick!();
  assert.deepEqual(calls, ["A", "B"]);
  renderBackground("A");
  assert.match(String(panel.find("background-error")?.children), /A failed/);
  assert.ok(!stop().attrs.has("disabled"));
});

test("an already open terminal gets its own output when its tool card arrives later", async () => {
  const panel = new Element();
  Object.assign(globalThis, { window: { xsb: { language: "en" } }, document: {
    documentElement: {}, querySelector: () => panel, createElement: () => new Element(),
    querySelectorAll: (selector: string) => selector === "#side-background .background-output" ? [panel.find("background-output")] : [],
  } });
  const { trackBackground, renderBackground, refreshBackgroundOutput } = await import("../renderer/background.js");
  trackBackground("late", [{ type: "terminal", id: "build" }]);
  renderBackground("late"); panel.find("background-toggle")!.onclick!();
  const output = panel.find("background-output")!;
  const entry = { terminals: [{ id: "lint", text: "other command" }, { id: "build", text: "building" }] };
  refreshBackgroundOutput(entry);
  assert.equal(output.textContent, "building");
  entry.terminals[1].text += "\nnext line";
  refreshBackgroundOutput(entry);
  assert.equal(output.textContent, "building\nnext line");
  assert.equal(panel.find("background-output"), output);
  renderBackground("late", [entry]);
  assert.deepEqual(panel.find("background-output")?.children, ["building\nnext line"]);
});
