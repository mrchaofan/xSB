/**
 * The hub's configuration files, one schema each, read tolerantly and written strictly:
 *
 *   ~/.xsb2_global/config.json   this machine: its backends and their limits, plugins turned off, consultation default
 *   ~/.xsb2_global/trust.json    project plugins this machine approved (plugins.ts)
 *   <project>/.xsb2/config.json  this project: its language, auto-archive, plugins turned off, consultation override
 *
 * xsb starts backends; it does not install them, sign them in, or decide what they may do. Credentials and permission
 * modes are each backend's own settings, and a backend process simply inherits the hub's environment.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LANGUAGES, failure } from "@xsb/protocol";
import type { BackendInfo, Language } from "@xsb/protocol";
import { atomicWrite, ensureDirectory } from "@xsb/store";
import { lockFile } from "./lock.ts";
import type { Paths } from "./paths.ts";

/**
 * A backend is a command that speaks ACP on stdio. That is the whole contract: the hub runs an agent's official ACP
 * entry point and a wrapper written for an agent without one (@xsb/adapter) through the same code.
 */
export type BackendSpec = {
  /** Preserve AIR-only suggestions of released Codex adapters; false disables the compatibility handshake. */
  airCompatibility?: boolean;
  /** Executable, looked up on PATH unless it is a path. */
  command: string;
  args?: string[];
};

/**
 * The official ACP entry point of each agent that serves ACP v2 (the hub speaks nothing older). Gemini CLI and Grok
 * serve ACP v1 only. `backends` in the global config replaces entries by name or adds others, which must serve v2.
 */
const BUILTIN_BACKENDS: Record<string, BackendSpec> = {
  claude: { command: "claude-agent-acp" },
  codex: { command: "codex-acp" },
};

/** How to get a built-in backend, for the error message only. */
export const INSTALL_HINT: Record<string, string> = {
  "claude-agent-acp": "npm i -g @agentclientprotocol/claude-agent-acp",
  "codex-acp": "npm i -g @agentclientprotocol/codex-acp",
};

/** Agents whose spec names no backend get this one. */
export const DEFAULT_BACKEND = "claude";

/**
 * Context limits, per backend on this machine (`backendLimits.<backend>`): xSB has no per-project or
 * per-conversation ones. Each has a default and the range a client may set (whole numbers).
 *
 *   sessionTokens            a cap the user sets on where a conversation goes on in a new backend session; by default
 *                            none: it renews at 80% of the window its backend reports (budget.ts, `limit`)
 *   promptTokens             the hub's estimated budget for standing instructions, input and handoff together
 *   contextReserveTokens     headroom kept within it for output, backend additions and estimation error
 *   toolOutputTokens         the estimated budget of one tool response or result the hub controls
 *   contextRecoveryAttempts  safe retries of a context refusal with no observed execution, per input; 0 disables
 */
export const BACKEND_LIMITS = {
  sessionTokens: { default: 2_000_000, min: 10_000, max: 2_000_000 },
  promptTokens: { default: 32_000, min: 4_000, max: 2_000_000 },
  contextReserveTokens: { default: 8_192, min: 1_024, max: 200_000 },
  toolOutputTokens: { default: 4_000, min: 500, max: 200_000 },
  contextRecoveryAttempts: { default: 1, min: 0, max: 3 },
} as const;
export type BackendLimits = Record<keyof typeof BACKEND_LIMITS, number>;
type Range = { default: number; min: number; max: number };
type PluginSettings = Record<string, { enabled?: boolean }>;

type GlobalConfig = {
  version: 1;
  /** Invite user input at consequential decisions in complex work. Defaults to false. */
  consultUser?: boolean;
  backends?: Record<string, BackendSpec>;
  backendLimits?: Record<string, Partial<BackendLimits>>;
  /** Plugins turned off on this machine (plugins.ts). */
  plugins?: PluginSettings;
  /** Fingerprints of project plugins approved before trust.json (plugins.ts). */
  approvedPlugins?: string[];
};

type ProjectConfig = {
  version: 1 | 2;
  /** Set once from the first client that says which language its user reads (`LanguageExt`); the user's to edit. */
  language?: Language;
  /** Archive main conversations after seven days without messages. Enabled by default. */
  autoArchive?: boolean;
  /** Overrides the machine preference; absence inherits it. */
  consultUser?: boolean;
  plugins?: PluginSettings;
};

export type PluginApproval = { fingerprint: string; project: string; plugin: string; approvedAt: string; revokedAt?: string };
type Trust = { version: 1; approvals: PluginApproval[] };

// ---- files -------------------------------------------------------------------

/**
 * The machine's own folder in the user's home. Its name is not the project folder's (`.xsb2`, paths.ts): a workspace
 * may be the home folder itself, and the two must not be one folder. Nor is it the earlier layout's `.xsb`.
 */
export const GLOBAL_DIR = ".xsb2_global";
export const globalDir = (): string => {
  const override = process.env.XSB_HOME;
  if (override !== undefined && (!override.trim() || !path.isAbsolute(override))) throw new Error("XSB_HOME must be a nonempty absolute directory path");
  return path.resolve(override ?? path.join(os.homedir(), GLOBAL_DIR));
};
export const globalConfigPath = (): string => path.join(globalDir(), "config.json");
const trustPath = (): string => path.join(globalDir(), "trust.json");

/** Every program writer, including first creation, shares this read/modify/publish lock. */
export function updateJsonFile<T>(file: string, read: () => T, change: (value: T) => T, validate: (value: T) => void): T {
  ensureDirectory(path.dirname(file));
  const release = lockFile(`${file}.lock`, 5000);
  if (!release) throw new Error(`Configuration is busy: ${file}`);
  try {
    const value = change(read());
    validate(value);
    atomicWrite(file, JSON.stringify(value, null, 2) + "\n");
    atomicWrite(`${file}.last-good`, JSON.stringify(value) + "\n");
    return value;
  } finally { release(); }
}

/** A config file's object; missing is `fallback`. Throws `invalid_json` when it is not a JSON object. */
function readJson(file: string, fallback: object): Record<string, any> {
  if (!fs.existsSync(file)) return { ...fallback };
  let value: unknown;
  try {
    value = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw failure("invalid_json", { file, detail: (e as Error).message });
  }
  if (!object(value)) throw failure("invalid_json", { file, detail: "not a JSON object" });
  return value;
}

// ---- schema ------------------------------------------------------------------

/**
 * A field's check returns its value with what is invalid left out, and tells `problem` what that was. A check that
 * throws makes the whole file unreadable: plugin settings, where a dropped entry would turn a plugin back on.
 */
type Check = (value: any, problem: (message: string) => void) => unknown;
type Schema = { versions: number[]; initial: object; fields: Record<string, Check> };

const object = (value: unknown): value is Record<string, any> => !!value && typeof value === "object" && !Array.isArray(value);
const inRange = (range: Range, value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= range.min && value <= range.max;
const isBackendSpec = (value: unknown): value is BackendSpec => object(value) && typeof value.command === "string" && !!value.command.trim() &&
  (value.airCompatibility === undefined || typeof value.airCompatibility === "boolean") &&
  (value.args === undefined || Array.isArray(value.args) && value.args.every((arg: unknown) => typeof arg === "string"));

const consultUser: Check = (value, problem) => typeof value === "boolean" ? value : problem("Invalid consultation preference");
const plugins: Check = (value) => {
  if (!object(value) || Object.values(value).some((v) => !object(v) || v.enabled !== undefined && typeof v.enabled !== "boolean")) throw new Error("Invalid plugin setting");
  return value;
};

const MACHINE: Schema = {
  versions: [1],
  initial: { version: 1 },
  fields: {
    consultUser,
    plugins,
    backends: (value, problem) => object(value)
      ? Object.fromEntries(Object.entries(value).filter(([name, spec]) => isBackendSpec(spec) || problem(`Backend ${name}: invalid command or arguments`)))
      : problem("Invalid backends configuration"),
    // Names that are no limit are not the hub's to judge, and are left as they are.
    backendLimits: (value, problem) => {
      if (!object(value)) return problem("Invalid backend limits");
      return Object.fromEntries(Object.entries(value).flatMap(([backend, limits]) => {
        if (!object(limits)) {
          problem(`Backend ${backend}: invalid limits`);
          return [];
        }
        const valid = Object.fromEntries(Object.entries(limits).filter(([name, v]) =>
          !Object.hasOwn(BACKEND_LIMITS, name) || inRange(BACKEND_LIMITS[name as keyof BackendLimits], v) || problem(`Invalid ${name} for ${backend}`)));
        if ((valid.contextReserveTokens ?? BACKEND_LIMITS.contextReserveTokens.default) >= (valid.promptTokens ?? BACKEND_LIMITS.promptTokens.default)) {
          delete valid.contextReserveTokens;
          delete valid.promptTokens;
          problem(`contextReserveTokens must be smaller than promptTokens for ${backend}`);
        }
        return [[backend, valid]];
      }));
    },
  },
};

const PROJECT: Schema = {
  versions: [1, 2],
  initial: { version: 2 },
  fields: {
    consultUser,
    plugins,
    language: (value, problem) => LANGUAGES.includes(value) ? value : problem("Invalid project language"),
    autoArchive: (value, problem) => typeof value === "boolean" ? value : problem("Invalid auto-archive preference"),
  },
};

const TRUST: Schema = {
  versions: [1],
  initial: { version: 1, approvals: [] },
  fields: {
    approvals: (value) => {
      if (!Array.isArray(value) || value.some((a) => !object(a) || typeof a.fingerprint !== "string" || typeof a.project !== "string" ||
        typeof a.plugin !== "string" || typeof a.approvedAt !== "string")) throw new Error("Invalid plugin trust records");
      return value;
    },
  },
};

/** The config with what is invalid left out, and what that was. Throws when the whole file is unreadable. */
function clean(schema: Schema, raw: Record<string, any>): { config: Record<string, any>; issues: string[] } {
  if (!schema.versions.includes(raw.version)) throw new Error(`Unsupported configuration version: ${raw.version}`);
  const issues: string[] = [];
  const config = { ...raw };
  for (const [key, check] of Object.entries(schema.fields)) {
    if (raw[key] === undefined) continue;
    const value = check(raw[key], (message) => void issues.push(message));
    if (value === undefined) delete config[key];
    else config[key] = value;
  }
  return { config, issues };
}

function validate(schema: Schema, value: Record<string, any>): void {
  const [issue] = clean(schema, value).issues;
  if (issue) throw new Error(issue);
}

const lastRead = new Map<string, Record<string, any>>();

/**
 * A config for reading: what is invalid in it is left out and reported. A file that cannot be read at all is its
 * last valid content (`available`) or, failing that, empty: a broken file sets nothing and stops nothing.
 */
function readConfig<T>(schema: Schema, file: string): { config: T; available: boolean; issues: string[] } {
  try {
    const { config, issues } = clean(schema, readJson(file, schema.initial));
    lastRead.set(file, structuredClone(config));
    return { config: config as T, available: true, issues };
  } catch (error) {
    let saved = lastRead.get(file);
    if (!saved) try { saved = JSON.parse(fs.readFileSync(`${file}.last-good`, "utf8")); } catch { /* none kept */ }
    try { if (saved) validate(schema, saved); } catch { saved = undefined; /* an invalid backup never restores permissions */ }
    return { config: (saved ?? { ...schema.initial }) as T, available: !!saved,
      issues: [`${file}: ${(error as Error).message}${saved ? " (using last valid configuration)" : ""}`] };
  }
}

/**
 * Change a config: read as written, change, refuse anything the schema does not take, write atomically. A file that
 * cannot be read is refused, not overwritten: what the user wrote in it is theirs, and an empty stand-in would wipe it.
 */
function writeConfig<T>(schema: Schema, file: string, change: (config: T) => T): T {
  return updateJsonFile(file, () => readJson(file, schema.initial) as T, change, (value) => validate(schema, value as Record<string, any>));
}

export const globalConfiguration = () => readConfig<GlobalConfig>(MACHINE, globalConfigPath());
export const updateGlobalConfig = (change: (config: GlobalConfig) => GlobalConfig): GlobalConfig =>
  writeConfig(MACHINE, globalConfigPath(), change);
export const projectConfig = (paths: Paths): ProjectConfig => readConfig<ProjectConfig>(PROJECT, paths.config).config;
export const updateProjectConfig = (paths: Paths, change: (config: ProjectConfig) => ProjectConfig): ProjectConfig =>
  writeConfig(PROJECT, paths.config, change);

/** Make a directory a project. Returns whether that also created the machine's config. */
export function initProject(paths: Paths): boolean {
  if (path.resolve(paths.dir) === globalDir()) throw new Error("The global configuration directory must differ from the project data directory");
  fs.mkdirSync(paths.shared, { recursive: true });
  fs.mkdirSync(paths.run, { recursive: true });
  if (!fs.existsSync(paths.config)) updateProjectConfig(paths, (config) => config);
  fs.writeFileSync(path.join(paths.dir, ".gitignore"), "run/\n");
  if (fs.existsSync(globalConfigPath())) return false;
  let created = false;
  updateGlobalConfig((config) => {
    if (fs.existsSync(globalConfigPath())) return config;
    created = true;
    return { version: 1, backends: {} };
  });
  return created;
}

// ---- settings ------------------------------------------------------------------

/** The project's working language, if a client or the user has set one. */
export const projectLanguage = (paths: Paths): Language | undefined => projectConfig(paths).language;

export function setProjectLanguage(paths: Paths, language: unknown): Language {
  if (!LANGUAGES.includes(language as Language)) throw new Error(`language must be one of ${LANGUAGES.join(", ")}`);
  updateProjectConfig(paths, (config) => ({ ...config, language: language as Language }));
  return language as Language;
}

/** The project works in the language of the first client that says which one its user reads. */
export function adoptProjectLanguage(paths: Paths, language: unknown): void {
  if (!LANGUAGES.includes(language as Language) || projectLanguage(paths)) return;
  updateProjectConfig(paths, (config) => config.language ? config : { ...config, language: language as Language });
}

/** Model behavior belongs in durable Hub configuration, shared by every client and backend. */
export function consultationSettings(paths?: Paths): { global: boolean; project: boolean | null; effective: boolean } {
  const global = globalConfiguration().config.consultUser === true;
  const project = paths ? projectConfig(paths).consultUser ?? null : null;
  return { global, project, effective: project ?? global };
}

export function setConsultation(scope: "global" | "project", value: unknown, paths?: Paths): ReturnType<typeof consultationSettings> {
  if (scope !== "global" && scope !== "project") throw new Error("Invalid consultation scope");
  if (typeof value !== "boolean" && !(scope === "project" && value === null)) throw new Error("Consultation preference must be a boolean; null inherits the global preference for a project");
  if (scope === "global") updateGlobalConfig((config) => ({ ...config, consultUser: value as boolean }));
  else {
    if (!paths) throw new Error("No workspace is open");
    updateProjectConfig(paths, (config) => {
      const { consultUser: _previous, ...rest } = config;
      return value === null ? rest : { ...rest, consultUser: value as boolean };
    });
  }
  return consultationSettings(paths);
}

/** Every limit of a backend, from one read of the machine's config. */
export function backendLimits(backend: string): BackendLimits {
  const set = globalConfiguration().config.backendLimits?.[backend];
  return Object.fromEntries(Object.entries(BACKEND_LIMITS).map(([name, range]) => [name, set?.[name as keyof BackendLimits] ?? range.default])) as BackendLimits;
}

/** The limits as a client shows them: each with its range, default and what this machine sets. */
export function limitSettings() {
  const { config, issues } = globalConfiguration();
  return {
    backends: Object.fromEntries(Object.keys(backends()).map((backend) => [backend, Object.entries(BACKEND_LIMITS)
      .map(([name, range]) => ({ name, ...range, value: config.backendLimits?.[backend]?.[name as keyof BackendLimits] }))])),
    issues,
  };
}

/** Set a backend's context limit. A null value goes back to the default. */
export function setLimit(backend: string | null, name: string, value: unknown): ReturnType<typeof limitSettings> {
  const table: Record<string, Range> = BACKEND_LIMITS;
  if (!backend || !Object.hasOwn(table, name)) throw new Error(`unknown limit ${name}`);
  if (value !== null && !inRange(table[name], value)) throw new Error(`${name} must be a whole number from ${table[name].min} to ${table[name].max}`);
  if (!Object.hasOwn(backends(), backend)) throw new Error(`unknown backend ${backend}`);
  updateGlobalConfig((config) => {
    const { [name]: _old, ...rest }: Record<string, number> = config.backendLimits?.[backend] ?? {};
    return { ...config, backendLimits: { ...config.backendLimits, [backend]: value === null ? rest : { ...rest, [name]: value as number } } };
  });
  return limitSettings();
}

// ---- backends ------------------------------------------------------------------

/** The backends of this machine. Read on every use, so an edit needs no hub restart. */
export function backends(): Record<string, BackendSpec> {
  const table = { ...BUILTIN_BACKENDS, ...globalConfiguration().config.backends };
  return Object.fromEntries(Object.entries(table).map(([name, spec]) => [name, { ...spec, command: !path.isAbsolute(spec.command) && /[\\/]/.test(spec.command) ? path.resolve(globalDir(), spec.command) : spec.command }]));
}

/** How to start the backend `name` for the agent `agent`. Throws `backend_unknown`. */
export function backendSpec(name: string, agent: string): BackendSpec {
  const table = backends();
  if (!Object.hasOwn(table, name)) throw failure("backend_unknown", { agent, backend: name, known: Object.keys(table), config: globalConfigPath() });
  return table[name];
}

/**
 * The backends as a client is told of them: each with whether its command is found on `searchPath`, the PATH the hub
 * starts them with (this process's unless given).
 */
export function describeBackends(searchPath?: string): BackendInfo[] {
  return Object.entries(backends()).map(([name, spec]) => ({
    name,
    command: spec.command,
    args: spec.args ?? [],
    installed: findCommand(spec.command, searchPath) !== null,
    installHint: INSTALL_HINT[spec.command],
  }));
}

/** Absolute path of a command on `searchPath` (the process's PATH unless given), or null when it is not installed. */
export function findCommand(command: string, searchPath = process.env.PATH ?? ""): string | null {
  const runnable = (file: string): boolean => {
    try {
      fs.accessSync(file, fs.constants.X_OK);
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  };
  if (/[\\/]/.test(command)) return runnable(command) ? path.resolve(command) : null;
  const exts = process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
  for (const dir of searchPath.split(path.delimiter)) {
    for (const ext of exts) {
      const file = path.join(dir, command + ext);
      if (dir && runnable(file)) return file;
    }
  }
  return null;
}

// ---- plugin trust --------------------------------------------------------------

export const pluginApprovals = (): PluginApproval[] => readConfig<Trust>(TRUST, trustPath()).config.approvals ?? [];

/** Fingerprints approved now: the machine's older `approvedPlugins`, then trust.json's approvals and revocations in order. */
export function approvedFingerprints(legacy: Iterable<string>): Set<string> {
  const approved = new Set(legacy);
  for (const record of pluginApprovals()) {
    if (record.revokedAt) approved.delete(record.fingerprint);
    else approved.add(record.fingerprint);
  }
  return approved;
}

const recordTrust = (approval: PluginApproval): void => void writeConfig<Trust>(TRUST, trustPath(), (trust) =>
  ({ version: 1, approvals: [...(trust.approvals ?? []).filter((a) => a.fingerprint !== approval.fingerprint), approval] }));
export const recordPluginApproval = (project: string, plugin: string, fingerprint: string): void =>
  recordTrust({ project, plugin, fingerprint, approvedAt: new Date().toISOString() });
export const revokePluginApproval = (fingerprint: string): void =>
  recordTrust({ fingerprint, project: "", plugin: "", approvedAt: "", revokedAt: new Date().toISOString() });
