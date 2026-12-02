/**
 * The hub's configuration files, one schema each, read tolerantly and written strictly:
 *
 *   ~/.xsb2_global/config.json   this machine: backends and their limits, plugins turned off, consultation default
 *   ~/.xsb2_global/trust.json    project plugins this machine approved (plugins.ts)
 *   <project>/.xsb3/config.json  this project: language, auto-archive, plugins turned off, consultation override
 *
 * xsb starts backends; it does not install them, sign them in, or decide what they may do.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LANGUAGES, failure } from "@xsb/protocol";
import type { BackendInfo, Language } from "@xsb/protocol";
import { atomicWrite, ensureDirectory } from "@xsb/store";
import { lockFile } from "./lock.ts";
import type { Paths } from "./paths.ts";

/** A command that speaks ACP on stdio: an agent's official entry point and an @xsb/adapter wrapper alike. */
export type BackendSpec = {
  /** Preserve AIR-only suggestions of released Codex adapters; false disables the compatibility handshake. */
  airCompatibility?: boolean;
  /** Looked up on PATH unless it is a path. */
  command: string;
  args?: string[];
};

/** Official entry points that serve ACP v2 (Gemini CLI and Grok serve only v1). The global `backends` replaces or adds by name. */
const BUILTIN_BACKENDS: Record<string, BackendSpec> = {
  claude: { command: "claude-agent-acp" },
  codex: { command: "codex-acp" },
};

/** For the error message only. */
export const INSTALL_HINT: Record<string, string> = {
  "claude-agent-acp": "npm i -g @agentclientprotocol/claude-agent-acp",
  "codex-acp": "npm i -g @agentclientprotocol/codex-acp",
};

export const DEFAULT_BACKEND = "claude";

/**
 * Context limits per backend on this machine (`backendLimits.<backend>`), each a default and a whole-number range.
 *
 *   sessionTokens            a user cap on where a conversation goes on in a new backend session; by default none:
 *                            it renews at 80% of the window its backend reports (budget.ts)
 *   promptTokens             the estimated budget for standing instructions, input and handoff together
 *   contextReserveTokens     headroom within it for output, backend additions and estimation error
 *   contextRecoveryAttempts  safe retries of a context refusal with no observed execution, per input; 0 disables
 */
export const BACKEND_LIMITS = {
  sessionTokens: { default: 2_000_000, min: 10_000, max: 2_000_000 },
  promptTokens: { default: 32_000, min: 4_000, max: 2_000_000 },
  contextReserveTokens: { default: 8_192, min: 1_024, max: 200_000 },
  contextRecoveryAttempts: { default: 1, min: 0, max: 3 },
} as const;
export type BackendLimits = Record<keyof typeof BACKEND_LIMITS, number>;
type Range = { default: number; min: number; max: number };
type PluginSettings = Record<string, { enabled?: boolean }>;

type GlobalConfig = {
  version: 1;
  consultUser?: boolean;
  backends?: Record<string, BackendSpec>;
  backendLimits?: Record<string, Partial<BackendLimits>>;
  plugins?: PluginSettings;
};

type ProjectConfig = {
  version: 2;
  /** Set once from the first client that says which language its user reads; the user's to edit. */
  language?: Language;
  /** Archive main conversations after seven days without messages; on by default. */
  autoArchive?: boolean;
  /** Absence inherits the machine's preference. */
  consultUser?: boolean;
  plugins?: PluginSettings;
};

export type PluginApproval = { fingerprint: string; project: string; plugin: string; approvedAt: string; revokedAt?: string };
type Trust = { version: 1; approvals: PluginApproval[] };

// ---- files -------------------------------------------------------------------

/** Not the project folder's name (`.xsb3`): a workspace may be the home folder itself. */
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

function readJson(file: string, fallback: object): Record<string, any> {
  if (!fs.existsSync(file)) return { ...fallback };
  let value: unknown;
  try { value = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { throw failure("invalid_json", { file, detail: (e as Error).message }); }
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

const bool = (message: string): Check => (value, problem) => typeof value === "boolean" ? value : problem(message);
const plugins: Check = (value) => {
  if (!object(value) || Object.values(value).some((v) => !object(v) || v.enabled !== undefined && typeof v.enabled !== "boolean")) throw new Error("Invalid plugin setting");
  return value;
};

const MACHINE: Schema = {
  versions: [1],
  initial: { version: 1 },
  fields: {
    consultUser: bool("Invalid consultation preference"),
    plugins,
    backends: (value, problem) => object(value)
      ? Object.fromEntries(Object.entries(value).filter(([name, spec]) => isBackendSpec(spec) || problem(`Backend ${name}: invalid command or arguments`)))
      : problem("Invalid backends configuration"),
    backendLimits: (value, problem) => {
      if (!object(value)) return problem("Invalid backend limits");
      return Object.fromEntries(Object.entries(value).flatMap(([backend, limits]) => {
        if (!object(limits)) {
          problem(`Backend ${backend}: invalid limits`);
          return [];
        }
        const valid = Object.fromEntries(Object.entries(limits).filter(([name, v]) => !Object.hasOwn(BACKEND_LIMITS, name)
          ? problem(`Unknown limit ${name} for ${backend}`) : inRange(BACKEND_LIMITS[name as keyof BackendLimits], v) || problem(`Invalid ${name} for ${backend}`)));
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
  versions: [2],
  initial: { version: 2 },
  fields: {
    consultUser: bool("Invalid consultation preference"),
    plugins,
    language: (value, problem) => LANGUAGES.includes(value) ? value : problem("Invalid project language"),
    autoArchive: bool("Invalid auto-archive preference"),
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

/** A file that cannot be read at all is its last valid content (`available`) or empty: it sets nothing and stops nothing. */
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

/** A file that cannot be read is refused, not overwritten: what the user wrote in it is theirs. */
function writeConfig<T>(schema: Schema, file: string, change: (config: T) => T): T {
  return updateJsonFile(file, () => readJson(file, schema.initial) as T, change, (value) => validate(schema, value as Record<string, any>));
}

export const globalConfiguration = () => readConfig<GlobalConfig>(MACHINE, globalConfigPath());
export const updateGlobalConfig = (change: (config: GlobalConfig) => GlobalConfig): GlobalConfig =>
  writeConfig(MACHINE, globalConfigPath(), change);
export const projectConfig = (paths: Paths): ProjectConfig => readConfig<ProjectConfig>(PROJECT, paths.config).config;
export const updateProjectConfig = (paths: Paths, change: (config: ProjectConfig) => ProjectConfig): ProjectConfig =>
  writeConfig(PROJECT, paths.config, change);
export const updateTrust = (change: (trust: Trust) => Trust): Trust => writeConfig(TRUST, trustPath(), change);

/** Make a directory a project; whether that also created the machine's config. */
export function initProject(paths: Paths): boolean {
  if (path.resolve(paths.dir) === globalDir()) throw new Error("The global configuration directory must differ from the project data directory");
  fs.mkdirSync(paths.shared, { recursive: true });
  fs.mkdirSync(paths.run, { recursive: true });
  if (!fs.existsSync(paths.config)) updateProjectConfig(paths, (config) => config);
  fs.writeFileSync(path.join(paths.dir, ".gitignore"), "run/\nprojections/\n");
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
    updateProjectConfig(paths, ({ consultUser: _previous, ...rest }) => value === null ? rest : { ...rest, consultUser: value as boolean });
  }
  return consultationSettings(paths);
}

export function backendLimits(backend: string): BackendLimits {
  const set = globalConfiguration().config.backendLimits?.[backend];
  return Object.fromEntries(Object.entries(BACKEND_LIMITS).map(([name, range]) => [name, set?.[name as keyof BackendLimits] ?? range.default])) as BackendLimits;
}

/** Each limit with its range, default and what this machine sets. */
export function limitSettings() {
  const { config, issues } = globalConfiguration();
  return {
    backends: Object.fromEntries(Object.keys(backends()).map((backend) => [backend, Object.entries(BACKEND_LIMITS)
      .map(([name, range]) => ({ name, ...range, value: config.backendLimits?.[backend]?.[name as keyof BackendLimits] }))])),
    issues,
  };
}

/** A null value goes back to the default. */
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

/** Read on every use, so an edit needs no hub restart. A relative command path is relative to the machine's folder. */
export function backends(): Record<string, BackendSpec> {
  const table = { ...BUILTIN_BACKENDS, ...globalConfiguration().config.backends };
  return Object.fromEntries(Object.entries(table).map(([name, spec]) => [name, { ...spec, command: !path.isAbsolute(spec.command) && /[\\/]/.test(spec.command) ? path.resolve(globalDir(), spec.command) : spec.command }]));
}

export function backendSpec(name: string, agent: string): BackendSpec {
  const table = backends();
  if (!Object.hasOwn(table, name)) throw failure("backend_unknown", { agent, backend: name, known: Object.keys(table), config: globalConfigPath() });
  return table[name];
}

/** `searchPath`: the PATH the hub starts backends with, this process's unless given. */
export function describeBackends(searchPath?: string): BackendInfo[] {
  return Object.entries(backends()).map(([name, { command, args = [] }]) =>
    ({ name, command, args, installed: findCommand(command, searchPath) !== null, installHint: INSTALL_HINT[command] }));
}

/** Absolute path of a command on `searchPath`, or null when it is not installed. */
export function findCommand(command: string, searchPath = process.env.PATH ?? ""): string | null {
  const runnable = (file: string): boolean => {
    try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); } catch { return false; }
  };
  if (/[\\/]/.test(command)) return runnable(command) ? path.resolve(command) : null;
  const exts = process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
  for (const dir of searchPath.split(path.delimiter)) {
    for (const ext of exts) if (dir && runnable(path.join(dir, command + ext))) return path.join(dir, command + ext);
  }
  return null;
}

// ---- plugin trust --------------------------------------------------------------

/** An unreadable trust.json approves nothing: no earlier copy of it stands in. */
export function pluginApprovals(): PluginApproval[] {
  try { return clean(TRUST, readJson(trustPath(), TRUST.initial)).config.approvals ?? []; } catch { return []; }
}

/** trust.json's approvals and revocations, in order. */
export function approvedFingerprints(): Set<string> {
  const approved = new Set<string>();
  for (const record of pluginApprovals()) {
    if (record.revokedAt) approved.delete(record.fingerprint);
    else approved.add(record.fingerprint);
  }
  return approved;
}

const recordTrust = (approval: PluginApproval): void => void updateTrust((trust) =>
  ({ ...trust, approvals: [...(trust.approvals ?? []).filter((a) => a.fingerprint !== approval.fingerprint), approval] }));
export const recordPluginApproval = (project: string, plugin: string, fingerprint: string): void =>
  recordTrust({ project, plugin, fingerprint, approvedAt: new Date().toISOString() });
export const revokePluginApproval = (fingerprint: string): void =>
  recordTrust({ fingerprint, project: "", plugin: "", approvedAt: "", revokedAt: new Date().toISOString() });
