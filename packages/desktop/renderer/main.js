// 入口：其余文件只定义，这里让窗口开始工作。
import { start } from "./app.js";
import { shieldPopovers } from "./form.js";
import "./window-drag.js";

shieldPopovers();
start();
