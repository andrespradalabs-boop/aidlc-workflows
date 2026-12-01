// Where Loop Mode keeps its files. The per-intent files live under the record's
// engine folder, the config and the reports under the workspace roof `aidlc/`,
// and the push answers outside the project, where the person's own tool writes them.

import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { recordDir } from "../aidlc-lib.ts";
import { ENGINE_DIR, workspaceRoot } from "../aidlc-locks.ts";

/** The environment variable that, inside the agent's process, names a delegated approver. The agent may never set it. */
export const HARNESS_CONTROL_NAME = "AIDLC_DELEGATE_APPROVER";

/** Loop folder under the record, in posix form (the form `writeRecordFileNoFollow` takes). */
export const LOOP_RECORD_REL = `${ENGINE_DIR}/loop`;

/** What the runtime-integrity hook protects from the agent, relative to the project root (or the install, for the tools folder). */
export const LOOP_PROTECTED_RELATIVE: readonly string[] = [
  "aidlc/loop.config.json",
  "aidlc/loop-runs",
  `${ENGINE_DIR}/loop`,
  "tools/aidlc-loop",
];

/** True when the process runs inside Claude Code: any non-empty value counts. */
export function insideClaudeCode(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.CLAUDECODE ?? "") !== "";
}

/** The active intent's record folder; throws when no single intent resolves. */
export function loopRecordRoot(pd: string): string {
  const root = recordDir(pd);
  if (root === null) throw new Error("Loop Mode needs one active intent: none resolves for this project.");
  return root;
}

export function loopIntentName(pd: string): string {
  return basename(loopRecordRoot(pd));
}

export function loopDir(pd: string): string {
  return join(loopRecordRoot(pd), ENGINE_DIR, "loop");
}

export function ledgerPath(pd: string): string {
  return join(loopDir(pd), "ledger.jsonl");
}

export function ledgerLockPath(pd: string): string {
  return join(loopDir(pd), "ledger.lock");
}

export function armPath(pd: string): string {
  return join(loopDir(pd), "arm.json");
}

export function loopConfigPath(pd: string): string {
  return join(workspaceRoot(pd), "loop.config.json");
}

/** `date` is the run's local date, YYYY-MM-DD. */
export function loopRunsDir(pd: string, date: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`Invalid loop-run date: ${date}`);
  return join(workspaceRoot(pd), "loop-runs", date);
}

export function projectHash(pd: string): string {
  let identity = pd;
  try {
    identity = realpathSync.native(pd);
  } catch {
    // An unresolvable folder keeps its given spelling; the hash only names a folder.
  }
  if (process.platform === "win32") identity = identity.toLowerCase();
  return createHash("sha256").update(identity, "utf-8").digest("hex").slice(0, 16);
}

/** Where the person's answers to push requests land: `%LOCALAPPDATA%\aidlc-loop\<projectHash>\responses`. */
export function responsesDir(pd: string, env: NodeJS.ProcessEnv = process.env): string {
  const base = env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
  return join(base, "aidlc-loop", projectHash(pd), "responses");
}

/** Absolute protected paths of one project, for the runtime-integrity hook. */
export function loopProtectedPaths(pd: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const root = loopRecordRoot(pd);
  return [
    loopConfigPath(pd),
    join(workspaceRoot(pd), "loop-runs"),
    join(root, ENGINE_DIR, "loop"),
    responsesDir(pd, env),
  ];
}
