/** Per-agent credentials belong to this desktop installation. Only main can open them. */
import fs from "node:fs";
import path from "node:path";
import { atomicWrite } from "@xsb/hub";
import type { SafeStorage } from "electron";
import type { Language } from "@xsb/protocol";
import type { AgentCli } from "./agent-cli.ts";
import { wrapped } from "./clis.ts";

type Settings = { baseUrl: string; model?: string; auth?: "apiKey" | "bearer" };
export type ByokView = Settings | { unavailable: true };
type Binding = Settings & { apiKey: string };
type Encryption = Pick<SafeStorage, "isEncryptionAvailable" | "getSelectedStorageBackend" | "encryptString" | "decryptString">;
const defaults = { codex: "https://api.openai.com/v1", claude: "https://api.anthropic.com" };
const variables = { codex: "XSB_CODEX_BYOK", claude: "XSB_CLAUDE_BYOK" };

const errors = {
  invalid: ["Invalid BYOK settings.", "BYOK 设置无效。"],
  key: ["Enter a valid API key without whitespace.", "请输入有效的密钥，不能包含空白字符。"],
  changed: ["Re-enter the key for a different API address.", "更换 API 地址时，请重新输入密钥。"],
  address: ["Use an HTTPS base URL without credentials, query or fragment. HTTP is supported on localhost.",
    "请输入 HTTPS 接口地址，不含账号、密码、查询参数或片段。本机地址也支持 HTTP。"],
  model: ["Enter a model ID without spaces, or leave it blank.", "请输入不含空格的模型 ID，或留空。"],
  locked: ["Secure storage is unavailable. Unlock your system keyring and try again.", "安全存储不可用，请解锁系统密钥存储后重试。"],
  unreadable: ["Cannot read the saved BYOK settings. Unlock your system keyring or re-enter the key in xSB settings.",
    "无法读取 BYOK 设置，请解锁系统密钥存储或在 xSB 设置中重新填写密钥。"],
  save: ["Could not save BYOK settings. Check secure storage and file permissions.", "无法保存 BYOK 设置，请检查系统密钥存储和文件权限。"],
};

function address(text: string): string | undefined {
  if (text.length > 2048 || !/^https?:\/\//i.test(text) || /[\s\\?#\x00-\x1f\x7f]/.test(text)) return;
  let url;
  try { url = new URL(text); } catch { return; }
  if (url.username || url.password) return;
  if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return;
  return url.href.replace(/\/+$/, "");
}

export class Byok {
  private dir: string;
  private storage: Encryption;
  private language: Language;

  constructor(dir: string, storage: Encryption, language: Language) {
    this.dir = dir;
    this.storage = storage;
    this.language = language;
  }

  private error(key: keyof typeof errors): Error {
    return new Error(errors[key][this.language === "zh-CN" ? 1 : 0]);
  }

  private file(name: AgentCli): string {
    return path.join(this.dir, "byok", name + ".enc");
  }

  enabled(name: AgentCli): boolean {
    return fs.existsSync(this.file(name));
  }

  private secure(): void {
    if (!this.storage.isEncryptionAvailable() ||
        (process.platform === "linux" && this.storage.getSelectedStorageBackend() === "basic_text")) throw this.error("locked");
  }

  private validate(name: AgentCli, input: unknown): Binding {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw this.error("invalid");
    const { baseUrl = "", model = "", auth, apiKey } = input as Binding;
    if (typeof baseUrl !== "string" || typeof model !== "string" || typeof apiKey !== "string" ||
        (auth !== undefined && (name !== "claude" || (auth !== "apiKey" && auth !== "bearer")))) throw this.error("invalid");
    const endpoint = address(baseUrl.trim() || defaults[name]);
    if (!endpoint) throw this.error("address");
    const id = model.trim();
    if (id && !/^[\w][\w./:@+\[\]-]{0,255}$/.test(id)) throw this.error("model");
    const key = apiKey.trim();
    if (key && !/^[!-~]{1,8192}$/.test(key)) throw this.error("key");
    return { baseUrl: endpoint, ...(id && { model: id }), ...(name === "claude" && { auth: auth ?? "apiKey" }), apiKey: key };
  }

  private read(name: AgentCli): Binding {
    this.secure();
    try {
      const data = JSON.parse(this.storage.decryptString(fs.readFileSync(this.file(name))));
      const binding = this.validate(name, data);
      if (data.name === name && binding.apiKey) return binding;
    } catch { /* A parse or decryption error can include sensitive data. */ }
    throw this.error("unreadable");
  }

  view(name: AgentCli): ByokView | undefined {
    if (!this.enabled(name)) return;
    try {
      const { apiKey: _, ...settings } = this.read(name);
      return settings;
    } catch { return { unavailable: true }; }
  }

  set(name: AgentCli, input: unknown): void {
    const file = this.file(name);
    if (input === null) {
      fs.rmSync(file, { force: true });
      return;
    }
    const binding = this.validate(name, input);
    if (!binding.apiKey) {
      if (!fs.existsSync(file)) throw this.error("key");
      const previous = this.read(name);
      if (binding.baseUrl !== previous.baseUrl) throw this.error("changed");
      binding.apiKey = previous.apiKey;
    }
    this.secure();
    try {
      // Seal the destination with the key so a file edit cannot redirect an existing credential.
      atomicWrite(file, this.storage.encryptString(JSON.stringify({ name, ...binding })));
    } catch { throw this.error("save"); }
  }

  /** Omit the Ark launcher for a configured agent. A missing owner must never silently use another provider. */
  launcher(name: AgentCli, windows: boolean): { lines: string[] } | undefined {
    if (!this.enabled(name)) return;
    const key = variables[name];
    const error = "xSB: BYOK requires the xSB desktop app.";
    return { lines: [windows ? `if not defined ${key} (echo ${error} 1>&2 & exit /b 1)`
      : `[ -n "$${key}" ] || { echo '${error}' >&2; exit 1; }`] };
  }

  /** Only the exact wrapper in the desktop's private bin directory receives its own binding. */
  environment(command: string, executable: string): NodeJS.ProcessEnv | undefined {
    const name = wrapped(command);
    if (name !== "claude" && name !== "codex") return;
    const expected = path.join(this.dir, "bin", command + (process.platform === "win32" ? ".cmd" : ""));
    if (path.relative(expected, executable) || !this.enabled(name)) return;
    return { [variables[name]]: JSON.stringify(this.read(name)) };
  }
}
