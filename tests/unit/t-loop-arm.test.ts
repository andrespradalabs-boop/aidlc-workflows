// covers: function:arm, function:disarm, function:readArm, function:armPreconditions, function:armRefusal
// covers: function:autonomyGrant

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import {
  type ArmIo,
  arm,
  armPreconditions,
  armRefusal,
  autonomyGrant,
  disarm,
  readArm,
} from "../../dist/claude/.claude/tools/aidlc-loop/arm.ts";
import { armPath } from "../../dist/claude/.claude/tools/aidlc-loop/paths.ts";
import { cleanupTestProject, createTestProject, seedBoltDagBatches, seededStateFile } from "../harness/fixtures.ts";

const projects: string[] = [];
const SAVED = { CLAUDECODE: process.env.CLAUDECODE, AIDLC_UNATTENDED: process.env.AIDLC_UNATTENDED };
beforeEach(() => {
  delete process.env.CLAUDECODE;
  delete process.env.AIDLC_UNATTENDED;
});
afterEach(() => {
  for (const [name, value] of Object.entries(SAVED)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  while (projects.length) cleanupTestProject(projects.pop());
});

const TEST_FILE = "tests/protected.test.ts";

function git(pd: string, args: string[]): void {
  const run = spawnSync("git", args, { cwd: pd, encoding: "utf-8" });
  expect(run.status, `${run.stdout}${run.stderr}`).toBe(0);
}

function state(): string {
  return `# AI-DLC State Tracking

## Project Information
- **Scope**: feature
- **Project Type**: Greenfield
- **State Version**: 8

## Runtime State
- **Construction Checkpoints**: enabled
- **Construction Iteration**: stage-major
- **Construction Execution**: swarm
- **Construction Autonomy Mode**: autonomous

## Current Status
- **Lifecycle Phase**: CONSTRUCTION
`;
}

/** A project with a valid config, a committed protected test on a loop branch and a recorded autonomy grant. */
function fixture(): string {
  const pd = createTestProject();
  projects.push(pd);
  mkdirSync(join(pd, "tests"), { recursive: true });
  writeFileSync(join(pd, TEST_FILE), "export {};\n");
  writeFileSync(join(pd, "aidlc", "loop.config.json"), JSON.stringify({ protectedTests: [TEST_FILE] }));
  writeFileSync(seededStateFile(pd), state());
  for (const args of [
    ["init", "-q"], ["config", "user.name", "AI-DLC Tests"], ["config", "user.email", "tests@example.com"],
    ["add", "-A"], ["commit", "-qm", "baseline"], ["checkout", "-qb", "loop/night"],
  ]) git(pd, args);
  appendAuditEntry("AUTONOMY_MODE_SET", { Mode: "autonomous", "Message Id": "msg-123" }, pd);
  return pd;
}

function io(over: Partial<ArmIo> = {}, answer: string | null = "default"): ArmIo {
  return {
    isTTY: true,
    env: {},
    prompt: () => answer,
    now: () => new Date("2026-11-27T20:00:00.000Z"),
    claudePath: () => "C:/tools/claude.exe",
    checkPreconditions: () => [],
    ...over,
  };
}

function intentName(pd: string): string {
  return seededStateFile(pd).replaceAll("\\", "/").split("/").at(-2)!;
}

describe("readArm", () => {
  test("tells absent, armed and invalid apart", () => {
    const pd = fixture();
    expect(readArm(pd)).toEqual({ state: "absent" });
    const record = arm(pd, io({}, intentName(pd)));
    const read = readArm(pd);
    expect(read.state).toBe("armed");
    expect(read.state === "armed" && read.arm).toEqual(record);

    writeFileSync(armPath(pd), "{broken");
    expect(readArm(pd).state).toBe("invalid");
    writeFileSync(armPath(pd), JSON.stringify({ ...record, configSha256: "" }));
    const bad = readArm(pd);
    expect(bad.state === "invalid" && bad.reason).toMatch(/configSha256/);
    writeFileSync(armPath(pd), JSON.stringify({ ...record, v: 2 }));
    expect(readArm(pd).state).toBe("invalid");
  });
});

describe("arm", () => {
  test("records the grant, the config digest, the test digests, branch, claude and model", () => {
    const pd = fixture();
    const record = arm(pd, io({}, intentName(pd)));
    expect(record.autonomy.messageId).toBe("msg-123");
    expect(record.autonomy.timestamp).not.toBe("");
    expect(record.configSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.keys(record.protectedTestDigests)).toEqual([TEST_FILE]);
    expect(record.protectedTestDigests[TEST_FILE]).toMatch(/^[0-9a-f]{40,64}$/);
    expect(record.branch).toBe("loop/night");
    expect(record.claudePath).toBe("C:/tools/claude.exe");
    expect(record.model).toBe("fable");
    expect(record.armedAt).toBe("2026-11-27T20:00:00.000Z");
  });

  test("refuses inside Claude Code and writes nothing", () => {
    const pd = fixture();
    expect(() => arm(pd, io({ env: { CLAUDECODE: "1" } }, intentName(pd)))).toThrow(/inside Claude Code/);
    expect(existsSync(armPath(pd))).toBe(false);
  });

  test("refuses with AIDLC_UNATTENDED set", () => {
    const pd = fixture();
    expect(() => arm(pd, io({ env: { AIDLC_UNATTENDED: "1" } }, intentName(pd)))).toThrow(/AIDLC_UNATTENDED/);
    expect(existsSync(armPath(pd))).toBe(false);
  });

  test("refuses without a terminal", () => {
    const pd = fixture();
    expect(() => arm(pd, io({ isTTY: false }, intentName(pd)))).toThrow(/no interactive terminal/);
    expect(existsSync(armPath(pd))).toBe(false);
  });

  test("refuses while a precondition is missing and lists it", () => {
    const pd = fixture();
    expect(() => arm(pd, io({ checkPreconditions: () => ["the thing is missing"] }, intentName(pd))))
      .toThrow(/the thing is missing/);
    expect(existsSync(armPath(pd))).toBe(false);
  });

  test("refuses when the person types another name", () => {
    const pd = fixture();
    expect(() => arm(pd, io({}, "not-the-intent"))).toThrow(/did not match/);
    expect(() => arm(pd, io({}, null))).toThrow(/did not match/);
    expect(existsSync(armPath(pd))).toBe(false);
  });

  test("refuses when claude is not found or the config is invalid", () => {
    const pd = fixture();
    expect(() => arm(pd, io({ claudePath: () => null }, intentName(pd)))).toThrow(/claude executable/);
    writeFileSync(join(pd, "aidlc", "loop.config.json"), JSON.stringify({ protectedTests: [TEST_FILE], push: { mode: "auto" } }));
    expect(() => arm(pd, io({}, intentName(pd)))).toThrow(/"auto" is never allowed/);
  });

  test("refuses a protected test that is not committed", () => {
    const pd = fixture();
    writeFileSync(join(pd, "aidlc", "loop.config.json"), JSON.stringify({ protectedTests: ["tests/nowhere.test.ts"] }));
    expect(() => arm(pd, io({}, intentName(pd)))).toThrow(/not committed at HEAD/);
  });

  test("disarm removes the file, and refuses inside Claude Code", () => {
    const pd = fixture();
    arm(pd, io({}, intentName(pd)));
    expect(() => disarm(pd, { isTTY: true, env: { CLAUDECODE: "1" } })).toThrow(/inside Claude Code/);
    expect(readArm(pd).state).toBe("armed");
    disarm(pd, { isTTY: true, env: {} });
    expect(readArm(pd)).toEqual({ state: "absent" });
  });
});

describe("armRefusal", () => {
  test("is null only for an attended terminal outside Claude Code", () => {
    expect(armRefusal({ isTTY: true, env: {} })).toBeNull();
    expect(armRefusal({ isTTY: true, env: { CLAUDECODE: "1" } })).not.toBeNull();
    expect(armRefusal({ isTTY: true, env: { AIDLC_UNATTENDED: "1" } })).not.toBeNull();
    expect(armRefusal({ isTTY: false, env: {} })).not.toBeNull();
  });
});

describe("armPreconditions", () => {
  test("lists what is missing on a prepared-but-incomplete project, and not what holds", () => {
    const pd = fixture();
    const problems = armPreconditions(pd);
    const text = problems.join("\n");
    expect(text).toContain("verification command");
    expect(text).not.toContain("granted autonomy");
    expect(text).not.toContain("swarm and stage-major");
    expect(text).not.toContain("Construction Checkpoints must be enabled");
    expect(text).not.toContain("protected tests not committed");
    expect(text).not.toContain("loop.config");
    expect(text).not.toContain("branch must not be");
    expect(text).not.toContain("working tree");
  });

  test("requires Construction Checkpoints to be enabled: without them no gate runs and the night has no reviewer", () => {
    const pd = fixture();
    writeFileSync(seededStateFile(pd), state().replace("**Construction Checkpoints**: enabled", "**Construction Checkpoints**: disabled"));
    expect(armPreconditions(pd).join("\n")).toContain("Construction Checkpoints must be enabled");
    writeFileSync(seededStateFile(pd), state().replace("- **Construction Checkpoints**: enabled\n", ""));
    expect(armPreconditions(pd).join("\n")).toContain("Construction Checkpoints must be enabled");
  });

  test("flags main as a branch, a dirty tree, and a missing autonomy grant", () => {
    const pd = fixture();
    git(pd, ["checkout", "-q", "-B", "main"]);
    writeFileSync(join(pd, "stray.txt"), "x");
    const text = armPreconditions(pd).join("\n");
    expect(text).toContain("branch must not be main");
    expect(text).toContain("working tree must be clean");

    const bare = createTestProject();
    projects.push(bare);
    expect(armPreconditions(bare).join("\n")).toMatch(/state file cannot be read/);
  });

  test("a gated project fails the autonomy and swarm preconditions", () => {
    const pd = fixture();
    writeFileSync(seededStateFile(pd), state()
      .replace("autonomous", "gated").replace("swarm", "serial").replace("stage-major", "unit-major"));
    const text = armPreconditions(pd).join("\n");
    expect(text).toContain("granted autonomy");
    expect(text).toContain("swarm and stage-major");
  });
});

describe("armPreconditions: units built inline before arming", () => {
  const INLINE = "built or approved inline before arming";

  test("a clean record does not trip it", () => {
    const pd = fixture();
    expect(armPreconditions(pd).join("\n")).not.toContain(INLINE);
  });

  test("a code-generation UNIT_STARTED or UNIT_COMPLETED of a unit refuses arming and names the unit", () => {
    for (const event of ["UNIT_STARTED", "UNIT_COMPLETED"]) {
      const pd = fixture();
      appendAuditEntry(event, { Stage: "code-generation", Unit: "beta" }, pd);
      const text = armPreconditions(pd).join("\n");
      expect(text).toContain(INLINE);
      expect(text).toContain(`beta (${event})`);
      expect(() => arm(pd, io({ checkPreconditions: armPreconditions }, intentName(pd)))).toThrow(INLINE);
      expect(existsSync(armPath(pd))).toBe(false);
    }
  });

  test("an inline approved construction-unit checkpoint refuses arming", () => {
    const pd = fixture();
    appendAuditEntry("GATE_APPROVED", { Checkpoint: "construction-unit", Unit: "beta", Stage: "code-generation" }, pd);
    const text = armPreconditions(pd).join("\n");
    expect(text).toContain(INLINE);
    expect(text).toContain("beta (GATE_APPROVED)");
  });

  test("other stages' UNIT_STARTED and the skeleton checkpoint do not count", () => {
    const pd = fixture();
    appendAuditEntry("UNIT_STARTED", { Stage: "functional-design", Unit: "beta" }, pd);
    appendAuditEntry("GATE_APPROVED", { Checkpoint: "walking-skeleton", Unit: "alpha", Stage: "code-generation" }, pd);
    expect(armPreconditions(pd).join("\n")).not.toContain(INLINE);
  });

  test("with the walking skeleton on, the skeleton's own receipts pass and any other unit still refuses", () => {
    const pd = fixture();
    writeFileSync(seededStateFile(pd), state().replace("## Runtime State", "## Runtime State\n- **Skeleton Stance**: on"));
    seedBoltDagBatches(pd, [["alpha"], ["beta", "gamma"]]);
    appendAuditEntry("UNIT_STARTED", { Stage: "code-generation", Unit: "alpha" }, pd);
    appendAuditEntry("UNIT_COMPLETED", { Stage: "code-generation", Unit: "alpha" }, pd);
    expect(armPreconditions(pd).join("\n")).not.toContain(INLINE);
    appendAuditEntry("UNIT_STARTED", { Stage: "code-generation", Unit: "beta" }, pd);
    expect(armPreconditions(pd).join("\n")).toContain("beta (UNIT_STARTED)");
  });

  test("with the skeleton off, even the first DAG unit refuses", () => {
    const pd = fixture();
    writeFileSync(seededStateFile(pd), state().replace("## Runtime State", "## Runtime State\n- **Skeleton Stance**: off"));
    seedBoltDagBatches(pd, [["alpha"], ["beta"]]);
    appendAuditEntry("UNIT_STARTED", { Stage: "code-generation", Unit: "alpha" }, pd);
    expect(armPreconditions(pd).join("\n")).toContain("alpha (UNIT_STARTED)");
  });
});

describe("autonomyGrant", () => {
  test("needs the Message Id of an autonomous grant", () => {
    const pd = createTestProject();
    projects.push(pd);
    expect(autonomyGrant(pd)).toBeNull();
    appendAuditEntry("AUTONOMY_MODE_SET", { Mode: "autonomous" }, pd);
    expect(autonomyGrant(pd)).toBeNull();
  });
});
