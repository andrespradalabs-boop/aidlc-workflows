// covers: function:lotsOf, function:delegatedGate, function:approveSwarmCheckpoint, audit:GATE_APPROVED

import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import {
  artifactFilename,
  auditBlockField,
  authorizedVerificationCommand,
  currentSwarmSourceMergeChain,
  findStageBySlug,
  gitCommitSourceListing,
  latestMainWorkflowStageRunFloorForProject,
  readAuditShardEvents,
  readUnitSourceManifest,
  reviewArtifactFingerprint,
  serializeSourceListing,
  sourceListingSha256,
  unitSourceFingerprint,
  workspaceSourceFingerprint,
  workspaceSourceListing,
  writeBaselineSourceSnapshot,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { autonomyGrant } from "../../dist/claude/.claude/tools/aidlc-loop/arm.ts";
import { delegatedGate, lotsOf } from "../../dist/claude/.claude/tools/aidlc-loop/gate.ts";
import { appendOnce } from "../../dist/claude/.claude/tools/aidlc-loop/ledger.ts";
import { armPath, ledgerPath, loopConfigPath } from "../../dist/claude/.claude/tools/aidlc-loop/paths.ts";
import type { ArmRecord, LoopEvent } from "../../dist/claude/.claude/tools/aidlc-loop/types.ts";
import {
  approveSwarmCheckpoint,
  resolveSwarmCheckpoint,
} from "../../dist/claude/.claude/tools/aidlc-swarm-checkpoints.ts";
import {
  AIDLC_SRC,
  cleanupTestProject,
  createTestProject,
  resetAidlcEnv,
  seedAidlcMemory,
  seedBoltDagBatches,
  seededRecordDir,
  seededStateFile,
} from "../harness/fixtures.ts";

process.env.AIDLC_DISABLE_SENSORS = "1";
setDefaultTimeout(120_000);
resetAidlcEnv();

const STAGE = "code-generation";
const CHECK = "git diff --check";
const TEST_FILE = "tests/guard.test.ts";
const projects: string[] = [];
let savedClaudeCode: string | undefined;

beforeEach(() => {
  savedClaudeCode = process.env.CLAUDECODE;
  delete process.env.CLAUDECODE;
});
afterEach(() => {
  if (savedClaudeCode === undefined) delete process.env.CLAUDECODE;
  else process.env.CLAUDECODE = savedClaudeCode;
  while (projects.length) cleanupTestProject(projects.pop());
});

function stateText(execution = "swarm", autonomy = "autonomous"): string {
  return `# AI-DLC State Tracking

## Project Information
- **Scope**: feature
- **Project Type**: Greenfield
- **State Version**: 8
- **Skeleton Stance**: off

## Runtime State
- **Construction Checkpoints**: enabled
- **Construction Iteration**: stage-major
- **Construction Execution**: ${execution}
- **Construction Verification Command**: ${CHECK}
- **Construction Autonomy Mode**: ${autonomy}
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
}

function writeConfig(pd: string, gateEveryUoW: number): void {
  writeFileSync(loopConfigPath(pd), JSON.stringify({ gateEveryUoW, protectedTests: [TEST_FILE] }));
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Records the person's grant and writes the arm.json a terminal `arm` would write. */
function armProject(pd: string, messageId = "msg-1"): ArmRecord {
  appendAuditEntry("AUTONOMY_MODE_SET", { Mode: "autonomous", "Message Id": messageId }, pd);
  const grant = autonomyGrant(pd);
  if (grant === null) throw new Error("fixture: no autonomy grant");
  const record: ArmRecord = {
    v: 1, intent: "default", armedAt: "2026-11-27T22:00:00.000Z", autonomy: grant,
    configSha256: sha256(loopConfigPath(pd)), protectedTestDigests: { [TEST_FILE]: "a".repeat(40) },
    branch: "loop/night", claudePath: "claude", model: "fable",
  };
  mkdirSync(join(armPath(pd), ".."), { recursive: true });
  writeFileSync(armPath(pd), `${JSON.stringify(record, null, 2)}\n`);
  return record;
}

function event(key: string, kind: LoopEvent["kind"], over: Partial<LoopEvent> = {}): LoopEvent {
  return { v: 1, key, kind, at: "2026-11-27T23:00:00.000Z", runId: "run-1", origin: "runner", data: {}, ...over };
}

function record(pd: string, ev: LoopEvent): void {
  appendOnce(pd, ev, { writer: ev.origin });
}

interface Bound { batch: number; units: string[]; fingerprint: string }

function approve(pd: string, target: Bound, over: Partial<LoopEvent> = {}, data: Record<string, unknown> = {}): void {
  record(pd, event(`gate-${target.batch}`, "LOOP_GATE_VERDICT", {
    approver: "fable", model: "claude-fable-1", origin: "runner", ...over,
    data: { ...target, verdict: "approve", checkExit: 0, protectedTestsIntact: true, ...data },
  }));
}

/** Nine units in three batches of three; lots of `every` units. */
function light(every = 3, dag = true): { pd: string; units: (n: number) => string[] } {
  const pd = createTestProject();
  projects.push(pd);
  seedAidlcMemory(pd);
  writeFileSync(seededStateFile(pd), stateText());
  if (dag) seedBoltDagBatches(pd, [["a1", "a2", "a3"], ["b1", "b2", "b3"], ["c1", "c2", "c3"]]);
  writeConfig(pd, every);
  const batches = [["a1", "a2", "a3"], ["b1", "b2", "b3"], ["c1", "c2", "c3"]];
  return { pd, units: (n) => batches[n - 1] };
}

const target = (units: string[], batch: number, fingerprint = "f".repeat(64)): Bound => ({ batch, units, fingerprint });

describe("lotsOf", () => {
  test("9 units in 3 batches of 3 close a lot at every batch", () => {
    const batches = [["a1", "a2", "a3"], ["b1", "b2", "b3"], ["c1", "c2", "c3"]];
    expect(lotsOf(batches, 3)).toEqual([[1], [2], [3]]);
  });

  test("never splits a batch: a larger batch closes the lot by itself", () => {
    expect(lotsOf([["a", "b", "c", "d", "e"], ["f"]], 3)).toEqual([[1], [2]]);
  });

  test("accumulates batches until the unit count is reached", () => {
    const batches = [["a", "b"], ["c", "d"], ["e", "f"]];
    expect(lotsOf(batches, 3)).toEqual([[1, 2], [3]]);
    expect(lotsOf(batches, 6)).toEqual([[1, 2, 3]]);
  });

  test("the last batch closes a partial lot", () => {
    expect(lotsOf([["a", "b", "c"], ["d", "e", "f"], ["g", "h"]], 3)).toEqual([[1], [2], [3]]);
    expect(lotsOf([["a", "b", "c"], ["d"], ["e"]], 3)).toEqual([[1], [2, 3]]);
  });

  test("a lot size that is not a positive integer throws", () => {
    expect(() => lotsOf([["a"]], 0)).toThrow();
    expect(() => lotsOf([["a"]], 1.5)).toThrow();
  });
});

describe("delegatedGate: not armed", () => {
  test("allows and adds nothing, whatever the environment says", () => {
    const { pd, units } = light();
    const before = { a: process.env.AIDLC_DELEGATE_APPROVER, b: process.env.AIDLC_UNATTENDED };
    process.env.AIDLC_DELEGATE_APPROVER = "fable";
    process.env.AIDLC_UNATTENDED = "1";
    try {
      const gate = delegatedGate(pd, stateText(), target(units(1), 1));
      expect(gate).toEqual({ allows: true, reason: expect.any(String), fields: {} });
      expect(Object.keys(gate).sort()).toEqual(["allows", "fields", "reason"]);
    } finally {
      if (before.a === undefined) delete process.env.AIDLC_DELEGATE_APPROVER; else process.env.AIDLC_DELEGATE_APPROVER = before.a;
      if (before.b === undefined) delete process.env.AIDLC_UNATTENDED; else process.env.AIDLC_UNATTENDED = before.b;
    }
  });

  test("does not look at the DAG, the ledger or the config", () => {
    const { pd } = light(3, false);
    writeFileSync(loopConfigPath(pd), "not json");
    expect(delegatedGate(pd, stateText(), target(["x"], 7)).allows).toBe(true);
  });
});

describe("delegatedGate: fail-closed", () => {
  test("an unreadable arm.json refuses", () => {
    const { pd, units } = light();
    armProject(pd);
    writeFileSync(armPath(pd), "{ not json");
    const gate = delegatedGate(pd, stateText(), target(units(1), 1));
    expect(gate.allows).toBe(false);
    expect(gate.fields).toEqual({});
  });

  test("an arm.json that is not a complete record refuses", () => {
    const { pd, units } = light();
    const arm = armProject(pd);
    writeFileSync(armPath(pd), JSON.stringify({ ...arm, configSha256: "" }));
    expect(delegatedGate(pd, stateText(), target(units(1), 1)).allows).toBe(false);
  });

  test("a config that changed since arming refuses", () => {
    const { pd, units } = light();
    armProject(pd);
    writeConfig(pd, 2);
    const gate = delegatedGate(pd, stateText(), target(units(1), 1));
    expect(gate.allows).toBe(false);
    expect(gate.reason).toContain("loop.config.json");
  });

  test("a config that is gone refuses", () => {
    const { pd, units } = light();
    armProject(pd);
    writeFileSync(loopConfigPath(pd), "");
    expect(delegatedGate(pd, stateText(), target(units(1), 1)).allows).toBe(false);
  });

  test("a config that matches the arm hash but does not parse refuses", () => {
    const { pd, units } = light();
    writeFileSync(loopConfigPath(pd), "not json");
    armProject(pd);
    expect(delegatedGate(pd, stateText(), target(units(1), 1)).allows).toBe(false);
  });

  test("an autonomy grant other than the armed one refuses", () => {
    const { pd, units } = light();
    armProject(pd, "msg-1");
    appendAuditEntry("AUTONOMY_MODE_SET", { Mode: "autonomous", "Message Id": "msg-2" }, pd);
    const gate = delegatedGate(pd, stateText(), target(units(1), 1));
    expect(gate.allows).toBe(false);
    expect(gate.reason).toContain("autonomy grant");
  });

  test("a withdrawn grant refuses", () => {
    const { pd, units } = light();
    armProject(pd);
    appendAuditEntry("AUTONOMY_MODE_SET", { Mode: "gated", "Message Id": "msg-9" }, pd);
    expect(delegatedGate(pd, stateText(), target(units(1), 1)).allows).toBe(false);
  });

  test("an execution other than swarm refuses", () => {
    const { pd, units } = light();
    armProject(pd);
    const gate = delegatedGate(pd, stateText("serial"), target(units(1), 1));
    expect(gate.allows).toBe(false);
    expect(gate.reason).toContain("swarm");
  });

  test("a corrupt ledger refuses", () => {
    const { pd, units } = light();
    armProject(pd);
    approve(pd, target(units(1), 1));
    expect(delegatedGate(pd, stateText(), target(units(1), 1)).allows).toBe(true);
    appendFileSync(ledgerPath(pd), "{ torn\n");
    expect(delegatedGate(pd, stateText(), target(units(1), 1)).allows).toBe(false);
  });

  test("a reject verdict on this batch refuses even beside an approval", () => {
    const { pd, units } = light();
    armProject(pd);
    approve(pd, target(units(1), 1));
    record(pd, event("gate-1-retry", "LOOP_GATE_VERDICT", {
      approver: "fable", model: "claude-fable-1", data: { ...target(units(1), 1), verdict: "reject", checkExit: 0, protectedTestsIntact: true },
    }));
    expect(delegatedGate(pd, stateText(), target(units(1), 1)).allows).toBe(false);
  });

  test("a reject verdict on an earlier batch of the run refuses the later ones", () => {
    const { pd, units } = light();
    armProject(pd);
    record(pd, event("run", "LOOP_RUN_STARTED"));
    record(pd, event("gate-1", "LOOP_GATE_VERDICT", {
      approver: "fable", model: "claude-fable-1", data: { ...target(units(1), 1), verdict: "reject" },
    }));
    approve(pd, target(units(2), 2));
    const gate = delegatedGate(pd, stateText(), target(units(2), 2));
    expect(gate.allows).toBe(false);
    expect(gate.reason).toContain("did not approve batch 1");
  });

  test("a reject verdict whose batch cannot be read refuses", () => {
    const { pd, units } = light();
    armProject(pd);
    approve(pd, target(units(1), 1));
    record(pd, event("odd", "LOOP_GATE_VERDICT", { approver: "fable", model: "m", data: { verdict: "reject" } }));
    expect(delegatedGate(pd, stateText(), target(units(1), 1)).allows).toBe(false);
  });

  test("a denied delegate action in the run refuses, a denial of an older run does not", () => {
    const { pd, units } = light();
    armProject(pd);
    record(pd, event("old-deny", "LOOP_DELEGATE_DENIED", { origin: "agent", at: "2026-11-26T23:00:00.000Z", runId: "sess-0", data: { rule: "force-push" } }));
    record(pd, event("run", "LOOP_RUN_STARTED"));
    approve(pd, target(units(1), 1));
    expect(delegatedGate(pd, stateText(), target(units(1), 1)).allows).toBe(true);
    record(pd, event("deny", "LOOP_DELEGATE_DENIED", { origin: "agent", at: "2026-11-27T23:30:00.000Z", runId: "sess-1", data: { rule: "force-push" } }));
    const gate = delegatedGate(pd, stateText(), target(units(1), 1));
    expect(gate.allows).toBe(false);
    expect(gate.reason).toContain("denied");
  });

  test("a denied action with no run on record refuses", () => {
    const { pd, units } = light();
    armProject(pd);
    record(pd, event("deny", "LOOP_DELEGATE_DENIED", { origin: "agent", runId: "sess-1", data: { rule: "force-push" } }));
    approve(pd, target(units(1), 1));
    expect(delegatedGate(pd, stateText(), target(units(1), 1)).allows).toBe(false);
  });

  test("a batch that closes a lot without a verdict refuses", () => {
    const { pd, units } = light();
    armProject(pd);
    const gate = delegatedGate(pd, stateText(), target(units(1), 1));
    expect(gate.allows).toBe(false);
    expect(gate.fields).toEqual({});
  });

  test("a verdict bound to another fingerprint, batch or unit set does not count", () => {
    const { pd, units } = light();
    armProject(pd);
    approve(pd, target(units(1), 1, "e".repeat(64)));
    expect(delegatedGate(pd, stateText(), target(units(1), 1)).allows).toBe(false);
    record(pd, event("other-batch", "LOOP_GATE_VERDICT", {
      approver: "fable", model: "m", data: { ...target(units(1), 2), verdict: "approve", checkExit: 0, protectedTestsIntact: true },
    }));
    expect(delegatedGate(pd, stateText(), target(units(1), 1)).allows).toBe(false);
    record(pd, event("other-units", "LOOP_GATE_VERDICT", {
      approver: "fable", model: "m", data: { ...target(["a1", "a2"], 1), verdict: "approve", checkExit: 0, protectedTestsIntact: true },
    }));
    expect(delegatedGate(pd, stateText(), target(units(1), 1)).allows).toBe(false);
  });

  test("a verdict with a red or missing check refuses", () => {
    for (const checkExit of [1, undefined, "0"]) {
      const { pd, units } = light();
      armProject(pd);
      approve(pd, target(units(1), 1), {}, { checkExit });
      expect(delegatedGate(pd, stateText(), target(units(1), 1)).allows).toBe(false);
    }
  });

  test("a verdict without intact protected tests refuses", () => {
    for (const protectedTestsIntact of [false, undefined, "true"]) {
      const { pd, units } = light();
      armProject(pd);
      approve(pd, target(units(1), 1), {}, { protectedTestsIntact });
      expect(delegatedGate(pd, stateText(), target(units(1), 1)).allows).toBe(false);
    }
  });

  test("a verdict from an unknown approver or without a model refuses", () => {
    const { pd, units } = light();
    armProject(pd);
    approve(pd, target(units(1), 1), { approver: "sonnet" });
    expect(delegatedGate(pd, stateText(), target(units(1), 1)).allows).toBe(false);
    const other = light();
    armProject(other.pd);
    approve(other.pd, target(other.units(1), 1), { model: "" });
    expect(delegatedGate(other.pd, stateText(), target(other.units(1), 1)).allows).toBe(false);
  });

  test("a project without a readable DAG refuses", () => {
    const { pd } = light(3, false);
    armProject(pd);
    expect(delegatedGate(pd, stateText(), target(["a1"], 1)).allows).toBe(false);
  });

  test("a batch outside the DAG refuses", () => {
    const { pd } = light();
    armProject(pd);
    const gate = delegatedGate(pd, stateText(), target(["z"], 9));
    expect(gate.allows).toBe(false);
  });

  test("a pd with no active intent refuses instead of throwing", () => {
    const pd = createTestProject();
    projects.push(pd);
    expect(() => delegatedGate(pd, stateText(), target(["x"], 1))).not.toThrow();
  });
});

describe("delegatedGate: the batch must be the DAG's own", () => {
  test("B: a batch whose units differ from dag.batches[batch-1] is refused, even beside a bound approval", () => {
    const { pd, units } = light();
    armProject(pd);
    const wrongs: string[][] = [["a1", "a2"], units(2), [...units(1), "z9"], []];
    wrongs.forEach((wrong, index) => {
      const bound = target(wrong, 1, `${index}`.repeat(64));
      record(pd, event(`gate-wrong-${index}`, "LOOP_GATE_VERDICT", {
        approver: "fable", model: "claude-fable-1",
        data: { ...bound, verdict: "approve", checkExit: 0, protectedTestsIntact: true },
      }));
      const gate = delegatedGate(pd, stateText(), bound);
      expect(gate.allows, `case ${index}`).toBe(false);
      expect(gate.reason).toContain("unit DAG");
      expect(gate.fields).toEqual({});
    });
  });

  test("B: an open-lot batch with foreign units is refused too (no verdict is needed to be refused)", () => {
    const { pd } = light(6);
    armProject(pd);
    expect(delegatedGate(pd, stateText(), target(["intruder"], 1)).allows).toBe(false);
  });

  test("the DAG's units in another order are the same batch", () => {
    const { pd, units } = light(6);
    armProject(pd);
    expect(delegatedGate(pd, stateText(), target([...units(1)].reverse(), 1)).allows).toBe(true);
  });
});

describe("delegatedGate: Construction Checkpoints", () => {
  test("an armed night whose checkpoints are off or do not apply refuses, even beside an approval", () => {
    const { pd, units } = light();
    armProject(pd);
    approve(pd, target(units(1), 1));
    expect(delegatedGate(pd, stateText(), target(units(1), 1)).allows).toBe(true);
    const off = stateText().replace("**Construction Checkpoints**: enabled", "**Construction Checkpoints**: disabled");
    expect(off).not.toBe(stateText());
    const gate = delegatedGate(pd, off, target(units(1), 1));
    expect(gate.allows).toBe(false);
    expect(gate.reason).toContain("Construction Checkpoints");
    expect(gate.fields).toEqual({});
    const missing = stateText().replace("- **Construction Checkpoints**: enabled\n", "");
    expect(delegatedGate(pd, missing, target(units(1), 1)).allows).toBe(false);
  });

  test("not armed, the checkpoints setting changes nothing", () => {
    const { pd, units } = light();
    const off = stateText().replace("**Construction Checkpoints**: enabled", "**Construction Checkpoints**: disabled");
    expect(delegatedGate(pd, off, target(units(1), 1)).allows).toBe(true);
  });
});

describe("delegatedGate: a reject is terminal for the run", () => {
  function fourBatches() {
    const pd = createTestProject();
    projects.push(pd);
    seedAidlcMemory(pd);
    writeFileSync(seededStateFile(pd), stateText());
    const batches = [["a1", "a2", "a3"], ["b1", "b2", "b3"], ["c1", "c2", "c3"], ["d1", "d2", "d3"]];
    seedBoltDagBatches(pd, batches);
    writeConfig(pd, 3);
    return { pd, units: (n: number) => batches[n - 1] };
  }

  test("a reject of batch 3 (fingerprint A) and a later approval of batch 3 (fingerprint B) still leave batch 4 refused", () => {
    const { pd, units } = fourBatches();
    armProject(pd);
    record(pd, event("run", "LOOP_RUN_STARTED"));
    record(pd, event("gate-3-a", "LOOP_GATE_VERDICT", {
      approver: "fable", model: "claude-fable-1", data: { ...target(units(3), 3, "a".repeat(64)), verdict: "reject", checkExit: 0, protectedTestsIntact: true },
    }));
    record(pd, event("gate-3-b", "LOOP_GATE_VERDICT", {
      approver: "fable", model: "claude-fable-1", data: { ...target(units(3), 3, "b".repeat(64)), verdict: "approve", checkExit: 0, protectedTestsIntact: true },
    }));
    approve(pd, target(units(4), 4));
    const gate = delegatedGate(pd, stateText(), target(units(4), 4));
    expect(gate.allows).toBe(false);
    expect(gate.reason).toContain("did not approve batch 3");
  });

  test("the same approval of batch 4 passes when no reject came before it", () => {
    const { pd, units } = fourBatches();
    armProject(pd);
    record(pd, event("run", "LOOP_RUN_STARTED"));
    approve(pd, target(units(4), 4));
    expect(delegatedGate(pd, stateText(), target(units(4), 4)).allows).toBe(true);
  });
});

describe("delegatedGate: armed and approved", () => {
  test("a batch inside a lot is allowed and marked open", () => {
    const { pd, units } = light(6);
    armProject(pd);
    const gate = delegatedGate(pd, stateText(), target(units(1), 1));
    expect(gate.allows).toBe(true);
    expect(gate.fields).toEqual({ "Delegate Lot": "1 open" });
  });

  test("the batch that closes the lot needs the verdict, and then carries every Delegate field", () => {
    const { pd, units } = light(6);
    armProject(pd);
    expect(delegatedGate(pd, stateText(), target(units(2), 2)).allows).toBe(false);
    approve(pd, target(units(2), 2));
    const gate = delegatedGate(pd, stateText(), target(units(2), 2));
    expect(gate.allows).toBe(true);
    expect(gate.fields).toEqual({
      "Delegate Approver": "fable", "Delegate Model": "claude-fable-1", "Delegate Verdict": "gate-2",
      "Delegate Lot": "1", "Loop Run": "run-1",
    });
    expect(Object.values(gate.fields).every((v) => typeof v === "string")).toBe(true);
  });

  test("an Opus verdict, or one flagged for review, adds Needs Human Review", () => {
    const opus = light();
    armProject(opus.pd);
    approve(opus.pd, target(opus.units(1), 1), { approver: "opus", model: "claude-opus-4" });
    expect(delegatedGate(opus.pd, stateText(), target(opus.units(1), 1)).fields).toMatchObject({
      "Delegate Approver": "opus", "Needs Human Review": "true",
    });
    const flagged = light();
    armProject(flagged.pd);
    approve(flagged.pd, target(flagged.units(1), 1), {}, { needsHumanReview: true });
    expect(delegatedGate(flagged.pd, stateText(), target(flagged.units(1), 1)).fields["Needs Human Review"]).toBe("true");
    const plain = light();
    armProject(plain.pd);
    approve(plain.pd, target(plain.units(1), 1));
    expect(delegatedGate(plain.pd, stateText(), target(plain.units(1), 1)).fields).not.toHaveProperty("Needs Human Review");
  });
});

// The same checkpoint flow upstream tests drive, with the engine's real snapshot.
const BATCH = ["alpha", "beta"];

function git(pd: string, args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], { cwd: pd, stdout: "pipe", stderr: "pipe" });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return result.stdout.toString().trim();
}

function tool(pd: string, name: string, args: string[]) {
  const result = spawnSync(process.execPath, [join(AIDLC_SRC, `tools/aidlc-${name}.ts`), ...args, "--project-dir", pd], {
    timeout: 120_000, cwd: pd, encoding: "utf-8",
    env: { ...process.env, AIDLC_PROJECT_DIR: pd, CLAUDE_PROJECT_DIR: pd },
  });
  return { code: result.status, out: `${result.stdout}${result.stderr}` };
}

/** The person approves the verification command: their decision, their turn, then the state records it. */
function recordCommand(pd: string, command: string): void {
  const identity = ["--stage", STAGE, "--checkpoint", "verification-command", "--command", command, "--session", "t-loop-gate"];
  const decision = tool(pd, "log", ["decision", ...identity, "--decision", "Use this command?", "--options", "Approve,Request Changes"]);
  expect(decision.code, decision.out).toBe(0);
  const turn = spawnSync(process.execPath, [join(AIDLC_SRC, "tools/aidlc.ts"), "engine", "hook", "record-human-turn"], {
    timeout: 120_000, cwd: pd, encoding: "utf-8", env: { ...process.env, AIDLC_PROJECT_DIR: pd, CLAUDE_PROJECT_DIR: pd },
    input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "t-loop-gate", prompt: "Approve" }),
  });
  expect(turn.status, `${turn.stdout}${turn.stderr}`).toBe(0);
  const answer = tool(pd, "log", ["answer", ...identity, "--details", "Approve"]);
  expect(answer.code, answer.out).toBe(0);
  const applied = tool(pd, "state", ["set-construction-verification-command", command]);
  expect(applied.code, applied.out).toBe(0);
}

function swarmFixture(autonomous: boolean): string {
  const pd = createTestProject();
  projects.push(pd);
  seedAidlcMemory(pd);
  writeFileSync(seededStateFile(pd), stateText("swarm", autonomous ? "autonomous" : "gated"));
  seedBoltDagBatches(pd, [BATCH, ["gamma"]]);
  writeFileSync(join(pd, ".gitignore"), [
    ".aidlc/", "aidlc/.aidlc-*", "aidlc/active-space",
    "aidlc/spaces/*/intents/active-intent", "aidlc/spaces/*/intents/*/audit/",
    "aidlc/spaces/*/intents/*/runtime-graph.json", "aidlc/spaces/*/intents/*/.aidlc-*", "",
  ].join("\n"));
  const definition = findStageBySlug(STAGE)!;
  for (const unit of [...BATCH, "gamma"]) {
    mkdirSync(join(pd, "src"), { recursive: true });
    writeFileSync(join(pd, "src", `${unit}.ts`), `export const ${unit} = 1;\n`);
    const dir = join(seededRecordDir(pd), "construction", unit, STAGE);
    mkdirSync(dir, { recursive: true });
    for (const name of definition.produces ?? []) writeFileSync(join(dir, artifactFilename(name)), `# ${STAGE} ${unit} ${name}\n`);
    if (definition.workspace_requires) {
      writeFileSync(join(dir, "source-manifest.json"), JSON.stringify({ stage: STAGE, unit, version: 1, writes: [{ path: `src/${unit}.ts` }] }));
    }
  }
  for (const args of [
    ["init", "-q"], ["config", "user.name", "AI-DLC Tests"],
    ["config", "user.email", "tests@example.com"], ["add", "-A"], ["commit", "-qm", "baseline"],
  ]) git(pd, args);
  const baseline = writeBaselineSourceSnapshot(pd, STAGE, workspaceSourceListing(pd)!);
  appendAuditEntry("WORKFLOW_STARTED", { Scope: "feature", "Source Baseline": baseline }, pd);
  appendAuditEntry("STAGE_STARTED", { Stage: STAGE, "Source Baseline": baseline }, pd);
  recordCommand(pd, CHECK);
  return pd;
}

/** The batch's units converged and merged, as the native swarm leaves them. */
function converge(pd: string): void {
  const floor = latestMainWorkflowStageRunFloorForProject(pd, STAGE);
  const listing = workspaceSourceListing(pd)!;
  const fingerprint = workspaceSourceFingerprint(pd)!;
  const chain = currentSwarmSourceMergeChain(pd, STAGE);
  let previous = chain.state === "ready" ? chain.fingerprint : sourceListingSha256(serializeSourceListing(listing));
  appendAuditEntry("SWARM_STARTED", {
    Stage: STAGE, "Run floor": floor, "Batch number": "1", "Unit obligations": "alpha, beta, gamma",
  }, pd);
  const command = authorizedVerificationCommand(pd, readFileSync(seededStateFile(pd), "utf-8"))!;
  for (const unit of BATCH) {
    const commit = git(pd, ["rev-parse", "HEAD"]);
    const committed = gitCommitSourceListing(pd, commit, true)!;
    const manifest = readUnitSourceManifest(pd, STAGE, unit);
    if (!manifest.ok) throw new Error(manifest.reason);
    appendAuditEntry("REVIEW_COMPLETED", {
      Stage: STAGE, Unit: unit, Verdict: "approved",
      "Artifact Fingerprint": reviewArtifactFingerprint(pd, findStageBySlug(STAGE)!, unit, { requireRequiredArtifacts: true })!,
      "Source Fingerprint": workspaceSourceFingerprint(pd)!,
      "Unit Source Fingerprint": unitSourceFingerprint(committed, manifest, manifest.rawBytesSha256),
    }, pd);
    appendAuditEntry("SWARM_UNIT_CONVERGED", {
      Stage: STAGE, "Run floor": floor, "Batch number": "1", "Unit name": unit,
      "Command SHA-256": command.sha256, "Source Commit": commit, "Source Fingerprint": workspaceSourceFingerprint(pd)!,
    }, pd);
    appendAuditEntry("SWARM_SOURCE_MERGED", {
      Stage: STAGE, "Run floor": floor, "Batch number": "1", "Unit name": unit,
      "Source Commit": commit, "Merge commit": commit, Repo: "-",
      "Previous Source Fingerprint": previous, "Source Fingerprint": fingerprint,
    }, pd);
    previous = fingerprint;
  }
}

function gateRows(pd: string) {
  return readAuditShardEvents(pd).filter((row) => row.event === "GATE_APPROVED" && auditBlockField(row.block, "Checkpoint") === "swarm-batch");
}

describe("the swarm checkpoint with Loop Mode", () => {
  test("unarmed: the engine decides as upstream and GATE_APPROVED carries no Delegate field", () => {
    for (const autonomous of [true, false]) {
      const pd = swarmFixture(autonomous);
      if (autonomous) appendAuditEntry("AUTONOMY_MODE_SET", { Mode: "autonomous" }, pd);
      converge(pd);
      expect(resolveSwarmCheckpoint(pd, 1, BATCH).human_required).toBe(!autonomous);
      if (!autonomous) continue;
      expect(approveSwarmCheckpoint(pd, 1, BATCH).approved).toBe(true);
      const [row] = gateRows(pd);
      expect(auditBlockField(row.block, "Autonomous")).toBe("true");
      expect(row.block).not.toContain("Delegate ");
    }
  });

  test("armed without a verdict: the batch waits for the person", () => {
    const pd = swarmFixture(true);
    writeConfig(pd, 2);
    armProject(pd);
    converge(pd);
    expect(resolveSwarmCheckpoint(pd, 1, BATCH).human_required).toBe(true);
    expect(() => approveSwarmCheckpoint(pd, 1, BATCH)).toThrow();
    expect(gateRows(pd)).toEqual([]);
  });

  test("armed with a rejecting verdict: the batch keeps waiting for the person", () => {
    const pd = swarmFixture(true);
    writeConfig(pd, 2);
    armProject(pd);
    converge(pd);
    const checkpoint = resolveSwarmCheckpoint(pd, 1, BATCH);
    record(pd, event("gate-1", "LOOP_GATE_VERDICT", {
      approver: "fable", model: "claude-fable-1",
      data: { batch: 1, units: checkpoint.units, fingerprint: checkpoint.fingerprint, verdict: "reject", checkExit: 0, protectedTestsIntact: true },
    }));
    expect(resolveSwarmCheckpoint(pd, 1, BATCH).human_required).toBe(true);
  });

  test("R1: a checkpoint left waiting is approved by the engine once the verdict is written, with the Delegate fields", () => {
    const pd = swarmFixture(true);
    writeConfig(pd, 2);
    armProject(pd);
    converge(pd);
    const waiting = resolveSwarmCheckpoint(pd, 1, BATCH);
    expect(waiting.human_required).toBe(true);
    expect(waiting.approved).toBe(false);

    approve(pd, { batch: 1, units: waiting.units, fingerprint: waiting.fingerprint });
    const resumed = resolveSwarmCheckpoint(pd, 1, BATCH);
    expect(resumed.human_required).toBe(false);
    expect(resumed.fingerprint).toBe(waiting.fingerprint);

    const turns = readAuditShardEvents(pd).filter((r) => r.event === "HUMAN_TURN").length;
    expect(approveSwarmCheckpoint(pd, 1, BATCH).approved).toBe(true);
    const [row] = gateRows(pd);
    expect(auditBlockField(row.block, "Autonomous")).toBe("true");
    expect(auditBlockField(row.block, "User Input")).toBeNull();
    expect(auditBlockField(row.block, "Person Reply")).toBeNull();
    expect(auditBlockField(row.block, "Delegate Approver")).toBe("fable");
    expect(auditBlockField(row.block, "Delegate Model")).toBe("claude-fable-1");
    expect(auditBlockField(row.block, "Delegate Verdict")).toBe("gate-1");
    expect(auditBlockField(row.block, "Delegate Lot")).toBe("1");
    expect(auditBlockField(row.block, "Loop Run")).toBe("run-1");
    expect(readAuditShardEvents(pd).filter((r) => r.event === "HUMAN_TURN").length).toBe(turns);
  });
});

describe("the construction-unit checkpoint is not reachable once armed", () => {
  test("C: under the swarm referee `state unit` refuses to start or complete an inline unit, armed or not", () => {
    const pd = swarmFixture(true);
    appendAuditEntry("AUTONOMY_MODE_SET", { Mode: "autonomous", "Message Id": "msg-c" }, pd);
    writeConfig(pd, 2);
    armProject(pd, "msg-c");
    for (const action of ["start", "complete"]) {
      const run = tool(pd, "state", ["unit", action, "--stage", STAGE, "--unit", "alpha"]);
      expect(run.code, run.out).not.toBe(0);
      expect(run.out).toContain("swarm referee");
    }
    const emitted = readAuditShardEvents(pd).filter((row) => row.event === "UNIT_STARTED" || row.event === "UNIT_COMPLETED");
    expect(emitted).toEqual([]);
  });

  test("D: the happy path still works: converge, verdict, then the engine approves the batch with the Delegate fields", () => {
    const pd = swarmFixture(true);
    writeConfig(pd, 2);
    armProject(pd);
    converge(pd);
    const waiting = resolveSwarmCheckpoint(pd, 1, BATCH);
    expect(waiting.human_required).toBe(true);
    approve(pd, { batch: 1, units: waiting.units, fingerprint: waiting.fingerprint });
    expect(resolveSwarmCheckpoint(pd, 1, BATCH).human_required).toBe(false);
    expect(approveSwarmCheckpoint(pd, 1, BATCH).approved).toBe(true);
    const [row] = gateRows(pd);
    expect(auditBlockField(row.block, "Delegate Verdict")).toBe("gate-1");
    expect(readAuditShardEvents(pd).filter((r) => r.event === "GATE_APPROVED" &&
      auditBlockField(r.block, "Checkpoint") === "construction-unit")).toEqual([]);
  });

  test("a checkpoint whose units differ from the DAG's keeps the batch waiting for the person", () => {
    const pd = swarmFixture(true);
    writeConfig(pd, 2);
    armProject(pd);
    converge(pd);
    const waiting = resolveSwarmCheckpoint(pd, 1, BATCH);
    approve(pd, { batch: 1, units: waiting.units, fingerprint: waiting.fingerprint });
    seedBoltDagBatches(pd, [["alpha"], ["beta", "gamma"]]);
    expect(delegatedGate(pd, readFileSync(seededStateFile(pd), "utf-8"), { batch: 1, units: BATCH, fingerprint: waiting.fingerprint }).allows).toBe(false);
  });
});
