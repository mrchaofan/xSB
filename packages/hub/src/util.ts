import { randomBytes } from "node:crypto";
import pkg from "../package.json" with { type: "json" };

export const VERSION: string = pkg.version;

/**
 * `env` without what xSB does not hand down, changed in place. `NODE_OPTIONS` would load into every Node program it
 * and its agents start; `ELECTRON_RUN_AS_NODE`, which each xSB start that needs it sets itself, would make any
 * Electron app an agent starts run as Node. BYOK variables are set only for a particular desktop wrapper at launch.
 */
export function withhold<T extends Record<string, string | undefined>>(env: T): T {
  for (const name of ["NODE_OPTIONS", "ELECTRON_RUN_AS_NODE", "XSB_CLAUDE_BYOK", "XSB_CODEX_BYOK", "XSB_CODEX_API_KEY"]) delete env[name];
  return env;
}

export const now = (): string => new Date().toISOString();

export const newId = (prefix: string): string => `${prefix}_${randomBytes(6).toString("hex")}`;

export type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void };

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // A turn nobody awaits (a detached steer) must not crash the hub.
  promise.catch(() => {});
  return { promise, resolve, reject };
}
