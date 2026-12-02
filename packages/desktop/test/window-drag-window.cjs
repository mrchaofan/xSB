// Dragging a window by its document (renderer/window-drag.js → app-window.ts) up to the left edge of the screen.
// A pointer just short of a whole pixel there puts the window at -0.x, which rounds to -0; Electron takes -0 for
// no integer and the main process threw, showing its error dialog while the user dragged.
const assert = require("node:assert/strict");

require("./window-harness.cjs").windowTest(__filename, async ({ win, js }) => {
  const thrown = [];
  const record = (error) => thrown.push(error);
  process.on("uncaughtException", record);
  try {
    const drag = (phase, x, y) => js(`xsb.dragWindow(${JSON.stringify(phase)}, ${x}, ${y})`);
    const settled = () => js("new Promise((done) => setTimeout(done, 200))");
    const top = win.getPosition()[1];
    win.setPosition(0, top);
    const zoom = win.webContents.getZoomFactor();
    await drag("start", 500, 400);
    // Left by a fraction of a pixel, then back right: the window goes to -0.x, then to 0.x.
    await drag("move", 500 - 0.3 / zoom, 400);
    await drag("move", 500 + 0.3 / zoom, 400);
    await drag("move", 500 + 40 / zoom, 400);
    await drag("end");
    await settled();
    assert.deepEqual(thrown.map(String), [], "dragging never throws in the main process");
    assert.equal(win.getPosition()[0], 40, "the window followed the pointer");
  } finally {
    process.off("uncaughtException", record);
  }
});
