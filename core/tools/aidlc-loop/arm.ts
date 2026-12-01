// Arming: the one act that lets a night run proceed. `arm.json` is written only
// from a person's terminal, outside Claude Code, after the day-time preconditions
// hold and the person types the intent's name. The engine never reads the
// environment for this; it reads the file.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  auditBlockField,
  authorizedVerificationCommand,
  constructionCheckpointsApply,
  constructionSkeletonOn,
  getField,
  isAutonomousMode,
  maximalAttemptEvents,
  readAuditShardEvents,
  readStateFile,
  removeRecordFileNoFollow,
  resolveBoltDag,
  resolveCeremony,
  resolveGuardPolicy,
  writeRecordFileNoFollow,
} from "../aidlc-lib.ts";
import { readRegularFileNoFollowOrThrow } from "../aidlc-locks.ts";
import { loadLoopConfig, loopConfigSha256 } from "./config.ts";
import { LOOP_RECORD_REL, armPath, insideClaudeCode, loopIntentName, loopRecordRoot } from "./paths.ts";
import { loopToolsSha256 } from "./tools-digest.ts";
import type { ArmRecord } from "./types.ts";

export type ArmState =
  | { state: "absent" }
  | { state: "armed"; arm: ArmRecord }
  | { state: "invalid"; reason: string };

export class LoopArmError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LoopArmError";
  }
}

export interface ArmIo {
  isTTY: boolean;
  env: NodeJS.ProcessEnv;
  /** Shows `question` and returns what the person typed; null when there is no answer. */
  prompt(question: string): string | null;
  now(): Date;
  /** Absolute path of the claude executable, or null when it is not found. */
  claudePath(): string | null;
  /** Digest of the installed tools folder; defaults to the real one. For tests. */
  toolsDigest?: () => string;
  /** Replaces armPreconditions; for tests that stand in for a fully prepared record. */
  checkPreconditions?: (pd: string) => string[];
}

export function defaultArmIo(): ArmIo {
  return {
    isTTY: process.stdin.isTTY === true && process.stdout.isTTY === true,
    env: process.env,
    prompt: (question) => (typeof prompt === "function" ? prompt(question) : null),
    now: () => new Date(),
    claudePath: () => Bun.which("claude"),
  };
}

const PROTECTED_BRANCHES = ["main", "master", "develop"];

function shape(value: unknown): ArmRecord | string {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "arm.json is not an object";
  const r = value as Record<string, unknown>;
  const text = (v: unknown): v is string => typeof v === "string" && v !== "";
  const autonomy = r.autonomy as Record<string, unknown> | undefined;
  const digests = r.protectedTestDigests as Record<string, unknown> | undefined;
  if (r.v !== 1) return "unknown arm.json version";
  for (const field of ["intent", "armedAt", "configSha256", "branch", "claudePath", "model"]) {
    if (!text(r[field])) return `arm.json field "${field}" is missing`;
  }
  if (typeof autonomy !== "object" || autonomy === null || !text(autonomy.timestamp) || !text(autonomy.messageId)) {
    return 'arm.json field "autonomy" is incomplete';
  }
  if (typeof digests !== "object" || digests === null || Array.isArray(digests) ||
    Object.keys(digests).length === 0 || Object.values(digests).some((d) => !text(d))) {
    return 'arm.json field "protectedTestDigests" is incomplete';
  }
  if (r.loopToolsSha256 !== undefined && !text(r.loopToolsSha256)) return 'arm.json field "loopToolsSha256" is empty';
  return value as ArmRecord;
}

/** absent: no file; armed: a well-formed record; invalid: anything else (never treated as armed). */
export function readArm(pd: string): ArmState {
  let path: string;
  try {
    path = armPath(pd);
  } catch (e) {
    return { state: "invalid", reason: (e as Error).message };
  }
  if (!existsSync(path)) return { state: "absent" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readRegularFileNoFollowOrThrow(path, "arm.json").toString("utf-8"));
  } catch (e) {
    return { state: "invalid", reason: `arm.json cannot be read: ${(e as Error).message}` };
  }
  const checked = shape(parsed);
  return typeof checked === "string" ? { state: "invalid", reason: checked } : { state: "armed", arm: checked };
}

function git(pd: string, args: string[]): { ok: boolean; out: string } {
  const run = spawnSync("git", args, { cwd: pd, encoding: "utf-8", timeout: 30_000 });
  return { ok: run.status === 0, out: (run.stdout ?? "").trim() };
}

/** The person's current autonomy grant: the one frontier AUTONOMY_MODE_SET, autonomous, naming its message. */
export function autonomyGrant(pd: string): { timestamp: string; messageId: string } | null {
  const unreadable: string[] = [];
  const rows = readAuditShardEvents(pd, undefined, undefined, unreadable).filter((row) =>
    (row.event === "AUTONOMY_MODE_SET" || row.event === "WORKFLOW_STARTED") &&
    !auditBlockField(row.block, "Workflow")?.startsWith("single-stage:"));
  if (unreadable.length > 0) return null;
  const frontier = maximalAttemptEvents(rows);
  if (frontier.length !== 1 || frontier[0].event !== "AUTONOMY_MODE_SET") return null;
  const row = frontier[0];
  const messageId = auditBlockField(row.block, "Message Id");
  if (auditBlockField(row.block, "Mode") !== "autonomous" || messageId === null || messageId.trim() === "") return null;
  return { timestamp: row.timestamp, messageId: messageId.trim() };
}

function protectedTestDigests(pd: string, tests: readonly string[]): { digests: Record<string, string>; missing: string[] } {
  const digests: Record<string, string> = {};
  const missing: string[] = [];
  for (const path of tests) {
    const found = git(pd, ["rev-parse", "--verify", `HEAD:${path}`]);
    if (found.ok && /^[0-9a-f]{40,64}$/.test(found.out)) digests[path] = found.out;
    else missing.push(path);
  }
  return { digests, missing };
}

/** Units with inline receipts (approved checkpoint, UNIT_STARTED/COMPLETED of code-generation) other than the walking skeleton. */
function inlineUnitsBeforeArming(pd: string, state: string): string[] {
  const dag = resolveBoltDag(pd);
  const skeleton = constructionSkeletonOn(state) && dag.state === "ok" ? dag.batches.flat()[0] : undefined;
  const stray = new Set<string>();
  for (const row of readAuditShardEvents(pd)) {
    const unit = auditBlockField(row.block, "Unit");
    if (unit === null || unit === skeleton) continue;
    const approved = row.event === "GATE_APPROVED" && auditBlockField(row.block, "Checkpoint") === "construction-unit";
    const lifecycle = (row.event === "UNIT_STARTED" || row.event === "UNIT_COMPLETED") &&
      auditBlockField(row.block, "Stage") === "code-generation";
    if (approved || lifecycle) stray.add(`${unit} (${row.event})`);
  }
  return [...stray];
}

/** What still stands between this project and being armed; empty means ready. Each check fails closed. */
export function armPreconditions(pd: string): string[] {
  const problems: string[] = [];
  const check = (message: string, test: () => boolean): void => {
    try {
      if (!test()) problems.push(message);
    } catch (e) {
      problems.push(`${message} (could not be checked: ${(e as Error).message})`);
    }
  };

  let state = "";
  try {
    state = readStateFile(pd);
  } catch (e) {
    return [`the intent's state file cannot be read: ${(e as Error).message}`];
  }
  const scope = getField(state, "Scope");

  check("the person has not granted autonomy on record (set-autonomy with a Message Id)", () =>
    isAutonomousMode(state) && autonomyGrant(pd) !== null);
  check("Construction must be swarm and stage-major", () =>
    getField(state, "Construction Execution")?.trim() === "swarm" &&
    getField(state, "Construction Iteration")?.trim() === "stage-major");
  check("Construction Checkpoints must be enabled and apply (without them no gate runs and no reviewer is called)", () =>
    constructionCheckpointsApply(state));
  check("no human-authorized verification command is on record", () =>
    authorizedVerificationCommand(pd, state) !== null);
  check("plan approval per unit must be off", () => resolveCeremony("plan_approval", scope, state).value === "off");
  check("summary confirmation must be off", () => resolveCeremony("summary_confirmation", scope, state).value === "off");
  check("the walking skeleton is on but not approved", () => {
    if (!constructionSkeletonOn(state)) return true;
    return readAuditShardEvents(pd).some((row) => row.event === "GATE_APPROVED" &&
      auditBlockField(row.block, "Checkpoint") === "walking-skeleton");
  });
  try {
    const stray = inlineUnitsBeforeArming(pd, state);
    if (stray.length > 0) {
      problems.push(`units were built or approved inline before arming: ${stray.join(", ")}; ` +
        "only the walking skeleton may precede the night, and the engine could approve such units without the reviewer");
    }
  } catch (e) {
    problems.push(`units built or approved inline before arming could not be checked: ${(e as Error).message}`);
  }
  check("Guard Policy must be strict", () => resolveGuardPolicy(pd, state).value === "strict");

  check("the branch must not be main, master or develop, nor detached", () => {
    const branch = git(pd, ["rev-parse", "--abbrev-ref", "HEAD"]);
    return branch.ok && branch.out !== "" && branch.out !== "HEAD" && !PROTECTED_BRANCHES.includes(branch.out);
  });
  check("the working tree must be clean (outside aidlc/)", () => {
    const status = git(pd, ["status", "--porcelain", "--untracked-files=all", "--", ".", ":(exclude)aidlc"]);
    return status.ok && status.out === "";
  });

  try {
    const { missing } = protectedTestDigests(pd, loadLoopConfig(pd).protectedTests);
    if (missing.length > 0) problems.push(`protected tests not committed at HEAD: ${missing.join(", ")}`);
  } catch (e) {
    problems.push((e as Error).message);
  }
  return problems;
}

/** Why this process may not arm or disarm, or null. */
export function armRefusal(io: Pick<ArmIo, "isTTY" | "env">): string | null {
  if (insideClaudeCode(io.env)) return "refused: this runs inside Claude Code; arm from your own terminal.";
  if ((io.env.AIDLC_UNATTENDED ?? "") !== "") return "refused: AIDLC_UNATTENDED is set; arm from an attended terminal.";
  if (!io.isTTY) return "refused: no interactive terminal; arm needs the person at the keyboard.";
  return null;
}

export function arm(pd: string, io: ArmIo): ArmRecord {
  const refusal = armRefusal(io);
  if (refusal !== null) throw new LoopArmError(refusal);

  const cfg = loadLoopConfig(pd);
  const problems = (io.checkPreconditions ?? armPreconditions)(pd);
  if (problems.length > 0) throw new LoopArmError(`cannot arm yet:\n- ${problems.join("\n- ")}`);

  const intent = loopIntentName(pd);
  const typed = io.prompt(`Type the intent name to arm it (${intent}): `);
  if (typed === null || typed.trim() !== intent) throw new LoopArmError("refused: the intent name did not match; nothing was armed.");

  const grant = autonomyGrant(pd);
  const claude = io.claudePath();
  const branch = git(pd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const { digests, missing } = protectedTestDigests(pd, cfg.protectedTests);
  if (grant === null) throw new LoopArmError("refused: the autonomy grant is not on record.");
  if (claude === null || claude === "") throw new LoopArmError("refused: the claude executable was not found.");
  if (!branch.ok || branch.out === "") throw new LoopArmError("refused: the branch cannot be read.");
  if (missing.length > 0) throw new LoopArmError(`refused: protected tests not committed at HEAD: ${missing.join(", ")}`);

  const record: ArmRecord = {
    v: 1,
    intent,
    armedAt: io.now().toISOString(),
    autonomy: grant,
    configSha256: loopConfigSha256(pd),
    protectedTestDigests: digests,
    branch: branch.out,
    claudePath: claude,
    model: cfg.approver.model,
    loopToolsSha256: (io.toolsDigest ?? loopToolsSha256)(),
  };
  writeRecordFileNoFollow(loopRecordRoot(pd), `${LOOP_RECORD_REL}/arm.json`, `${JSON.stringify(record, null, 2)}\n`);
  return record;
}

export function disarm(pd: string, io: Pick<ArmIo, "isTTY" | "env">): void {
  const refusal = armRefusal(io);
  if (refusal !== null) throw new LoopArmError(refusal);
  removeRecordFileNoFollow(loopRecordRoot(pd), `${LOOP_RECORD_REL}/arm.json`);
}
