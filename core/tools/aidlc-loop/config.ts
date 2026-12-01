// Strict loader of `aidlc/loop.config.json`. Unknown keys, unsupported values and
// a missing file all refuse: Loop Mode does not start on a config it half understands.

import { createHash } from "node:crypto";
import { readRegularFileNoFollowOrThrow } from "../aidlc-locks.ts";
import { loopConfigPath } from "./paths.ts";
import type { LoopConfig } from "./types.ts";

export class LoopConfigError extends Error {
  constructor(message: string) {
    super(`loop.config.json: ${message}`);
    this.name = "LoopConfigError";
  }
}

const CLAUDE_ALIAS = /^(fable|opus|sonnet|haiku)$/i;
const CLAUDE_FULL_NAME = /^claude-[a-z0-9][a-z0-9.\-[\]]*$/i;
const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;

type Obj = Record<string, unknown>;

function isObj(value: unknown): value is Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function section(parent: Obj, key: string, allowed: readonly string[]): Obj {
  const value = parent[key];
  if (value === undefined) return {};
  if (!isObj(value)) throw new LoopConfigError(`"${key}" must be an object.`);
  for (const name of Object.keys(value)) {
    if (!allowed.includes(name)) throw new LoopConfigError(`unknown key "${key}.${name}".`);
  }
  return value;
}

/** Upper bound of `gateEveryUoW`: a lot larger than this would hold too much unreviewed work. */
export const MAX_GATE_EVERY_UOW = 20;

function integer(obj: Obj, key: string, path: string, fallback: number, min: number, max = Number.POSITIVE_INFINITY): number {
  const value = obj[key];
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new LoopConfigError(max === Number.POSITIVE_INFINITY
      ? `"${path}" must be an integer >= ${min}.`
      : `"${path}" must be an integer from ${min} to ${max}.`);
  }
  return value;
}

function positive(obj: Obj, key: string, path: string, fallback: number): number {
  const value = obj[key];
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new LoopConfigError(`"${path}" must be a number > 0.`);
  }
  return value;
}

function claudeModel(obj: Obj, key: string, path: string, fallback: string): string {
  const value = obj[key];
  if (value === undefined) return fallback;
  if (typeof value !== "string" || value.trim() === "") throw new LoopConfigError(`"${path}" must be a model name.`);
  if (/glm/i.test(value)) {
    throw new LoopConfigError(`"${path}" is "${value}": GLM no soportado en el MVP; use a Claude model (fable, opus, sonnet, haiku or a claude-* name).`);
  }
  if (!CLAUDE_ALIAS.test(value) && !CLAUDE_FULL_NAME.test(value)) {
    throw new LoopConfigError(`"${path}" is "${value}": only Claude models are supported in the MVP (fable, opus, sonnet, haiku or a claude-* name).`);
  }
  return value;
}

function clock(obj: Obj, key: string, path: string, fallback: string): string {
  const value = obj[key];
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !CLOCK.test(value)) throw new LoopConfigError(`"${path}" must be HH:MM (24 h).`);
  return value;
}

function timeZone(obj: Obj, fallback: string): string {
  const value = obj.tz;
  if (value === undefined) return fallback;
  if (typeof value !== "string" || value === "") throw new LoopConfigError(`"window.tz" must be an IANA time zone.`);
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
  } catch {
    throw new LoopConfigError(`"window.tz" is not a known time zone: "${value}".`);
  }
  return value;
}

const NOTIFY_CHANNELS = ["whatsapp", "push"];

/** Validates parsed JSON into a LoopConfig with the defaults filled in; throws LoopConfigError otherwise. */
export function parseLoopConfig(raw: unknown): LoopConfig {
  if (!isObj(raw)) throw new LoopConfigError("the file must hold a JSON object.");
  const top = [
    "gateEveryUoW", "approver", "stageAnswerer", "budget", "failure", "push",
    "stopHookBlockCap", "window", "protectedTests",
  ];
  for (const name of Object.keys(raw)) {
    if (!top.includes(name)) throw new LoopConfigError(`unknown key "${name}".`);
  }

  const approver = section(raw, "approver", ["model", "fallbackModel"]);
  const answerer = section(raw, "stageAnswerer", ["model"]);
  const budget = section(raw, "budget", ["fableGatesPerNight", "maxBudgetUsd", "maxTurns", "maxUsdPerGate"]);
  const failure = section(raw, "failure", ["maxRetries", "onBlocked"]);
  const push = section(raw, "push", ["mode", "timeoutMin", "onTimeout", "notify"]);
  const win = section(raw, "window", ["start", "end", "tz"]);

  const onBlocked = failure.onBlocked ?? "stop-intent";
  if (onBlocked === "skip-dependents") {
    throw new LoopConfigError(`"failure.onBlocked": "skip-dependents" is not supported in the MVP; the only value is "stop-intent" (a failed unit stops its intent's line).`);
  }
  if (onBlocked !== "stop-intent") throw new LoopConfigError(`"failure.onBlocked" must be "stop-intent".`);

  const mode = push.mode ?? "never";
  if (mode === "auto") {
    throw new LoopConfigError(`"push.mode": "auto" is never allowed; a push needs the person ("ask") or does not happen ("never").`);
  }
  if (mode !== "never" && mode !== "ask") throw new LoopConfigError(`"push.mode" must be "never" or "ask".`);
  const onTimeout = push.onTimeout ?? "deny";
  if (onTimeout !== "deny") throw new LoopConfigError(`"push.onTimeout" must be "deny".`);
  const notify = push.notify ?? [];
  if (!Array.isArray(notify) || notify.some((item) => typeof item !== "string" || !NOTIFY_CHANNELS.includes(item))) {
    throw new LoopConfigError(`"push.notify" must be a list of: ${NOTIFY_CHANNELS.join(", ")}.`);
  }

  const tests = raw.protectedTests;
  if (!Array.isArray(tests) || tests.length === 0) {
    throw new LoopConfigError(`"protectedTests" is required and must list at least one test file.`);
  }
  for (const item of tests) {
    if (typeof item !== "string" || item.trim() === "" || item.startsWith("/") || /^[A-Za-z]:/.test(item) ||
      item.split(/[\\/]/).includes("..")) {
      throw new LoopConfigError(`"protectedTests" entries must be project-relative paths, without "..".`);
    }
  }

  return {
    gateEveryUoW: integer(raw, "gateEveryUoW", "gateEveryUoW", 3, 1, MAX_GATE_EVERY_UOW),
    approver: {
      model: claudeModel(approver, "model", "approver.model", "fable"),
      fallbackModel: claudeModel(approver, "fallbackModel", "approver.fallbackModel", "opus"),
    },
    stageAnswerer: { model: claudeModel(answerer, "model", "stageAnswerer.model", "opus") },
    budget: {
      fableGatesPerNight: integer(budget, "fableGatesPerNight", "budget.fableGatesPerNight", 3, 0),
      maxBudgetUsd: positive(budget, "maxBudgetUsd", "budget.maxBudgetUsd", 40),
      maxTurns: integer(budget, "maxTurns", "budget.maxTurns", 600, 1),
      maxUsdPerGate: positive(budget, "maxUsdPerGate", "budget.maxUsdPerGate", 3),
    },
    failure: { maxRetries: integer(failure, "maxRetries", "failure.maxRetries", 3, 0), onBlocked: "stop-intent" },
    push: {
      mode,
      timeoutMin: integer(push, "timeoutMin", "push.timeoutMin", 30, 1),
      onTimeout: "deny",
      notify: notify as string[],
    },
    stopHookBlockCap: integer(raw, "stopHookBlockCap", "stopHookBlockCap", 40, 1),
    window: {
      start: clock(win, "start", "window.start", "23:00"),
      end: clock(win, "end", "window.end", "06:30"),
      tz: timeZone(win, "America/Bogota"),
    },
    protectedTests: tests as string[],
  };
}

function readConfigBytes(pd: string): Buffer {
  try {
    return readRegularFileNoFollowOrThrow(loopConfigPath(pd), "loop.config.json");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new LoopConfigError("not found at aidlc/loop.config.json; Loop Mode does not start without it.");
    throw new LoopConfigError(`cannot be read: ${(e as Error).message}`);
  }
}

export function loadLoopConfig(pd: string): LoopConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readConfigBytes(pd).toString("utf-8"));
  } catch (e) {
    if (e instanceof LoopConfigError) throw e;
    throw new LoopConfigError(`is not valid JSON: ${(e as Error).message}`);
  }
  return parseLoopConfig(parsed);
}

/** SHA-256 of the config file's bytes, the digest `arm` records. */
export function loopConfigSha256(pd: string): string {
  return createHash("sha256").update(readConfigBytes(pd)).digest("hex");
}
