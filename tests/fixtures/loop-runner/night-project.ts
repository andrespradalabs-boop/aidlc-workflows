// A small armed project for the runner and CLI tests: a git repo on loop/night, nine units in
// three batches, a loop config, the person's autonomy grant and the arm.json that `arm` writes.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendAuditEntry } from "../../../dist/claude/.claude/tools/aidlc-audit.ts";
import { autonomyGrant } from "../../../dist/claude/.claude/tools/aidlc-loop/arm.ts";
import { armPath, loopConfigPath, loopIntentName } from "../../../dist/claude/.claude/tools/aidlc-loop/paths.ts";
import { loopToolsSha256 } from "../../../dist/claude/.claude/tools/aidlc-loop/tools-digest.ts";
import type { ArmRecord } from "../../../dist/claude/.claude/tools/aidlc-loop/types.ts";
import { createTestProject, seedAidlcMemory, seedBoltDagBatches, seededStateFile } from "../../harness/fixtures.ts";

export const TEST_FILE = "tests/guard.test.ts";
export const BATCHES = [["a1", "a2", "a3"], ["b1", "b2", "b3"], ["c1", "c2", "c3"]];

const STATE = `# AI-DLC State Tracking

## Project Information
- **Scope**: feature
- **Project Type**: Greenfield
- **State Version**: 8
- **Skeleton Stance**: off

## Runtime State
- **Construction Checkpoints**: enabled
- **Construction Iteration**: stage-major
- **Construction Execution**: swarm
- **Construction Verification Command**: git diff --check
- **Construction Autonomy Mode**: autonomous
- **Unit Ownership**: solo
- **Review Override**: none
- **Change Control**: strict
- **Bolt Refs**: [empty list]
- **Worktree Path**: -

## Scope Configuration
- **Stages to Execute**: all
- **Stages to Skip**: none
- **Test Strategy**: Standard

## Stage Progress
### CONSTRUCTION PHASE
- [x] functional-design — EXECUTE
- [x] nfr-requirements — EXECUTE
- [x] nfr-design — EXECUTE
- [x] infrastructure-design — EXECUTE
- [-] code-generation — EXECUTE
- [ ] build-and-test — EXECUTE

## Current Status
- **Lifecycle Phase**: CONSTRUCTION
- **Current Stage**: code-generation
- **Status**: Running
`;

export function git(pd: string, args: string[]): string {
  const run = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], { cwd: pd, encoding: "utf-8" });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stdout}${run.stderr}`);
  return run.stdout.trim();
}

export interface NightOptions {
  /** Merged over the default loop config. */
  config?: Record<string, unknown>;
  /** False leaves the project not armed (the arm.json is not written). */
  armed?: boolean;
}

export function makeNight(opts: NightOptions = {}): string {
  const pd = createTestProject();
  seedAidlcMemory(pd);
  writeFileSync(seededStateFile(pd), STATE);
  seedBoltDagBatches(pd, BATCHES);
  writeFileSync(
    loopConfigPath(pd),
    JSON.stringify({ gateEveryUoW: 3, protectedTests: [TEST_FILE], push: { mode: "never" }, ...opts.config }),
  );
  git(pd, ["init", "-q", "-b", "loop/night"]);
  mkdirSync(join(pd, "tests"), { recursive: true });
  writeFileSync(join(pd, TEST_FILE), "// guard\n");
  git(pd, ["add", "-A"]);
  git(pd, ["commit", "-q", "-m", "base"]);
  appendAuditEntry("AUTONOMY_MODE_SET", { Mode: "autonomous", "Message Id": "msg-1" }, pd);
  if (opts.armed !== false) armNight(pd);
  return pd;
}

/** Writes the arm.json a terminal `arm` would write. */
export function armNight(pd: string): ArmRecord {
  const grant = autonomyGrant(pd);
  if (grant === null) throw new Error("fixture: no autonomy grant");
  const record: ArmRecord = {
    v: 1,
    intent: loopIntentName(pd),
    armedAt: new Date().toISOString(),
    autonomy: grant,
    configSha256: createHash("sha256").update(readFileSync(loopConfigPath(pd))).digest("hex"),
    protectedTestDigests: { [TEST_FILE]: git(pd, ["rev-parse", `HEAD:${TEST_FILE}`]) },
    branch: "loop/night",
    claudePath: process.execPath,
    model: "fable",
    loopToolsSha256: loopToolsSha256(),
  };
  mkdirSync(join(armPath(pd), ".."), { recursive: true });
  writeFileSync(armPath(pd), `${JSON.stringify(record, null, 2)}\n`);
  return record;
}
