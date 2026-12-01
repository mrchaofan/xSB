// 拖动窗口。窗口的文档在 BaseWindow 的一个视图里（../src/app-window.ts），系统不会替它拖动窗口，这里自己来：
// 在可拖动的地方按下指针，主进程让窗口跟着指针走；双击照系统设置缩放窗口。
// 哪里可拖动由 styles.css 的 --window-drag 标出：它会继承，按下处取到 drag 就拖，no-drag 或没有就不拖。

const draggable = (target) => target instanceof Element && getComputedStyle(target).getPropertyValue("--window-drag").trim() === "drag";

document.addEventListener("pointerdown", (event) => {
  if (event.button !== 0 || !event.isPrimary || !draggable(event.target)) return;
  event.preventDefault();
  const el = event.target;
  el.setPointerCapture(event.pointerId);
  xsb.dragWindow("start", event.screenX, event.screenY);
  const move = (e) => xsb.dragWindow("move", e.screenX, e.screenY);
  const end = () => {
    el.removeEventListener("pointermove", move);
    el.removeEventListener("lostpointercapture", end);
    xsb.dragWindow("end");
  };
  el.addEventListener("pointermove", move);
  el.addEventListener("lostpointercapture", end);
});

document.addEventListener("dblclick", (event) => {
  if (draggable(event.target)) xsb.dragWindow("double");
});
