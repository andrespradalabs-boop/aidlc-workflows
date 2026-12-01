// covers: function:runNight, function:nightDate, function:nightRunId, function:agentEnv, function:buildOverlay, function:agentArgs
// covers: function:ledgerProblems, function:approvalProblems

import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { arm as armIntent, readArm } from "../../dist/claude/.claude/tools/aidlc-loop/arm.ts";
import { readLedger } from "../../dist/claude/.claude/tools/aidlc-loop/ledger.ts";
import { armPath, ledgerPath, loopConfigPath, responsesDir } from "../../dist/claude/.claude/tools/aidlc-loop/paths.ts";
import {
  type CheckpointInfo,
  type RunResult,
  type RunnerOptions,
  RunnerRefusal,
  agentArgs,
  agentEnv,
  buildOverlay,
  nightDate,
  nightRunId,
  runNight,
} from "../../dist/claude/.claude/tools/aidlc-loop/runner.ts";
import { loopToolsSha256 } from "../../dist/claude/.claude/tools/aidlc-loop/tools-digest.ts";
import type { LoopEvent } from "../../dist/claude/.claude/tools/aidlc-loop/types.ts";
import { cleanupTestProject } from "../harness/fixtures.ts";
import { BATCHES, TEST_FILE, git, makeNight } from "../fixtures/loop-runner/night-project.ts";

setDefaultTimeout(180_000);

const FAKE = join(import.meta.dir, "../fixtures/loop-runner/fake-claude.ts");
const RUNNER_SRC = join(import.meta.dir, "../../core/tools/aidlc-loop/runner.ts");
const CLI_SRC = join(import.meta.dir, "../../core/tools/aidlc-loop/cli.ts");
const WATCHED = ["CLAUDECODE", "AIDLC_UNATTENDED", "AIDLC_DISABLE_SENSORS", "LOCALAPPDATA", "GH_TOKEN", "GITHUB_TOKEN", "ANTHROPIC_API_KEY",
  "FAKE_DIR", "FAKE_PLAN", "FAKE_REVIEW", "FAKE_COST", "FAKE_SAY", "FAKE_LEDGER"];
const saved: Record<string, string | undefined> = {};
const projects: string[] = [];
const temps: string[] = [];

beforeEach(() => {
  for (const name of WATCHED) saved[name] = process.env[name];
  delete process.env.CLAUDECODE;
  delete process.env.AIDLC_UNATTENDED;
  process.env.AIDLC_DISABLE_SENSORS = "1";
  process.env.LOCALAPPDATA = tmp();
});
afterEach(() => {
  for (const name of WATCHED) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  while (projects.length) cleanupTestProject(projects.pop());
  while (temps.length) rmSync(temps.pop() as string, { recursive: true, force: true });
});

function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "aidlc-loop-test-"));
  temps.push(dir);
  return dir;
}

function project(config: Record<string, unknown> = {}): string {
  const pd = makeNight({ config });
  projects.push(pd);
  return pd;
}

interface Action {
  op: string;
  [key: string]: unknown;
}

interface Call {
  kind: "agent" | "reviewer";
  n: number;
  argv: string[];
  cwd: string;
  ledgerFirstKind: string | null;
  env: Record<string, string | null>;
}

interface Scenario {
  plan?: Action[][];
  review?: "approve" | "reject" | "invalid";
  cost?: number;
  say?: string;
  options?: Partial<RunnerOptions>;
  env?: Record<string, string>;
}

interface Night {
  result: RunResult;
  calls: Call[];
  gitCalls: string[][];
  ledger: LoopEvent[];
}

const ready = (pd: string) => (batch: number, units: string[]): CheckpointInfo => ({
  batch, units, fingerprint: `fp${batch}`.padEnd(64, "0"), ready: existsSync(join(pd, `c${batch}.txt`)), approved: false, human_required: true, errors: [],
});

async function night(pd: string, s: Scenario = {}): Promise<Night> {
  const dir = tmp();
  process.env.FAKE_DIR = dir;
  process.env.FAKE_PLAN = JSON.stringify(s.plan ?? []);
  process.env.FAKE_REVIEW = s.review ?? "approve";
  process.env.FAKE_COST = String(s.cost ?? 0.1);
  process.env.FAKE_SAY = s.say ?? "done";
  process.env.FAKE_LEDGER = ledgerPath(pd);
  const gitCalls: string[][] = [];
  const result = await runNight(pd, {
    env: { ...process.env, ...s.env },
    claudeBin: process.execPath,
    binArgs: [FAKE],
    engine: { resolve: (p, b, u) => ready(p)(b, u), verificationCommand: () => "git diff --check", edges: () => [] },
    git: (args) => {
      gitCalls.push(args);
      const r = spawnSync("git", ["-C", pd, ...args], { encoding: "utf-8" });
      return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
    },
    ...s.options,
  });
  const callsFile = join(dir, "calls.jsonl");
  const calls = existsSync(callsFile)
    ? readFileSync(callsFile, "utf-8").split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as Call)
    : [];
  return { result, calls, gitCalls, ledger: readLedger(pd) };
}

const commit = (n: number): Action => ({ op: "commit", file: `c${n}.txt`, content: `unit batch ${n}\n` });
const approve = (batch: number, lot: string, verdict: "last" | undefined = "last"): Action => ({
  op: "approve", batch, units: BATCHES[batch - 1], lot, ...(verdict ? { verdict } : {}),
});
const kinds = (ledger: LoopEvent[], kind: string): LoopEvent[] => ledger.filter((e) => e.kind === kind);

/** Three batches, each closing its own lot: the plan of a clean night. */
const CLEAN: Action[][] = [[commit(1)], [approve(1, "1"), commit(2)], [approve(2, "2"), commit(3)], [approve(3, "3")]];

describe("refusals before anything is written", () => {
  test("a heritage CLAUDECODE refuses and leaves the ledger untouched", async () => {
    const pd = project();
    await expect(night(pd, { env: { CLAUDECODE: "1" } })).rejects.toBeInstanceOf(RunnerRefusal);
    expect(existsSync(ledgerPath(pd))).toBe(false);
  });

  test("a heritage AIDLC_UNATTENDED refuses: only the runner sets it, and only for its sessions", async () => {
    const pd = project();
    await expect(night(pd, { env: { AIDLC_UNATTENDED: "1" } })).rejects.toThrow(/AIDLC_UNATTENDED/);
    expect(existsSync(ledgerPath(pd))).toBe(false);
  });

  test("an intent that is not armed refuses", async () => {
    const pd = project();
    rmSync(armPath(pd));
    await expect(night(pd)).rejects.toThrow(/not armed/);
  });

  test("an arm.json without the tools digest refuses and asks to re-arm", async () => {
    const pd = project();
    const arm = JSON.parse(readFileSync(armPath(pd), "utf-8"));
    delete arm.loopToolsSha256;
    writeFileSync(armPath(pd), JSON.stringify(arm));
    await expect(night(pd)).rejects.toThrow(/re-arm/);
  });

  test("tools that changed since arming refuse", async () => {
    const pd = project();
    await expect(night(pd, { options: { toolsDigest: () => "different" } })).rejects.toThrow(/loop tools changed/);
  });

  test("a config edited after arming refuses", async () => {
    const pd = project();
    writeFileSync(loopConfigPath(pd), JSON.stringify({ gateEveryUoW: 2, protectedTests: [TEST_FILE] }));
    await expect(night(pd)).rejects.toThrow(/loop.config.json changed/);
  });

  test("a checkout off the armed branch refuses", async () => {
    const pd = project();
    git(pd, ["checkout", "-q", "-b", "other"]);
    await expect(night(pd)).rejects.toThrow(/armed branch/);
  });

  test("a night that already ended with a reject refuses to go on", async () => {
    const pd = project();
    const first = await night(pd, { plan: [[commit(1)]], review: "reject" });
    expect(first.result.reason).toBe("gate-rejected");
    await expect(night(pd)).rejects.toThrow(/ended terminally/);
  });
});

describe("ordering, sessions and budget", () => {
  test("LOOP_RUN_STARTED is the first ledger line, written before the first session", async () => {
    const pd = project();
    const { calls, ledger } = await night(pd);
    expect(ledger[0].kind).toBe("LOOP_RUN_STARTED");
    expect(ledger[0].origin).toBe("runner");
    expect(calls[0].ledgerFirstKind).toBe("LOOP_RUN_STARTED");
  });

  test("the session is a locked-down claude -p: overlay hook, no MCP, no questions, the caps of the budget", async () => {
    const pd = project({ budget: { maxTurns: 77, maxBudgetUsd: 9 } });
    const { calls } = await night(pd);
    const argv = calls[0].argv;
    const at = (flag: string): string => argv[argv.indexOf(flag) + 1];
    expect(argv).toContain("-p");
    expect(argv).toContain("--strict-mcp-config");
    expect(at("--disallowedTools")).toBe("AskUserQuestion");
    expect(at("--max-turns")).toBe("77");
    expect(at("--max-budget-usd")).toBe("9");
    const overlay = JSON.parse(readFileSync(at("--settings"), "utf-8"));
    expect(overlay.hooks.PreToolUse[0].hooks[0].command).toContain("deny-hook.ts");
    expect(overlay.mcpServers).toBeUndefined();
  });

  test("the session environment carries no tokens, no git prompts or credential helper, and is unattended", async () => {
    const pd = project();
    process.env.GH_TOKEN = "gh-secret";
    process.env.GITHUB_TOKEN = "gh-secret-2";
    process.env.ANTHROPIC_API_KEY = "claude-own-auth";
    const { calls } = await night(pd);
    expect(calls[0].env.GH_TOKEN).toBeNull();
    expect(calls[0].env.GITHUB_TOKEN).toBeNull();
    expect(calls[0].env.ANTHROPIC_API_KEY).toBe("claude-own-auth");
    expect(calls[0].env.AIDLC_UNATTENDED).toBe("1");
    expect(calls[0].env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(calls[0].env.GIT_CONFIG_KEY_0).toBe("credential.helper");
    expect(calls[0].env.GIT_CONFIG_VALUE_0).toBe("");
  });

  test("a builder session that changes nothing twice stops the night: no progress", async () => {
    const pd = project();
    const { result, calls } = await night(pd);
    expect(result.reason).toBe("no-progress");
    expect(calls.filter((c) => c.kind === "agent")).toHaveLength(2);
  });

  test("one LOOP_BUDGET_SESSION per session, builder and reviewer, each with its cost", async () => {
    const pd = project();
    const { ledger } = await night(pd, { plan: CLEAN, cost: 0.25 });
    const sessions = kinds(ledger, "LOOP_BUDGET_SESSION");
    expect(sessions.filter((e) => e.key.startsWith("budget:agent:"))).toHaveLength(4);
    expect(sessions.filter((e) => e.key.startsWith("budget:review:"))).toHaveLength(3);
    expect(sessions.every((e) => e.origin === "runner" && e.data.costUsd === 0.25)).toBe(true);
  });

  test("a reviewer session that fails still leaves its LOOP_BUDGET_SESSION, counted as unknown cost", async () => {
    const pd = project();
    const { ledger, result } = await night(pd, { plan: [[commit(1)]], review: "invalid" });
    expect(result.reason).toBe("gate-rejected");
    const review = kinds(ledger, "LOOP_BUDGET_SESSION").find((e) => e.key.startsWith("budget:review:"));
    expect(review?.data.unknownCost).toBe(true);
    expect(kinds(ledger, "LOOP_GATE_VERDICT")[0].data.verdict).toBe("reject");
  });

  test("AC-08: the run stops clean at the USD cap, the state stays, and the next night resumes", async () => {
    const pd = project({ budget: { maxBudgetUsd: 0.5 } });
    const first = await night(pd, { cost: 0.6 });
    expect(first.result.status).toBe("stopped");
    expect(first.result.reason).toBe("budget-usd");
    expect(first.calls.filter((c) => c.kind === "agent")).toHaveLength(1);
    expect(first.calls[0].argv[first.calls[0].argv.indexOf("--max-budget-usd") + 1]).toBe("0.5");
    expect(kinds(first.ledger, "LOOP_BUDGET_EXHAUSTED")).toHaveLength(1);
    expect(existsSync(first.result.reportPath)).toBe(true);

    const tomorrow = new Date(Date.now() + 24 * 3_600_000);
    const second = await night(pd, { cost: 0.6, options: { now: () => tomorrow } });
    expect(second.result.runId).not.toBe(first.result.runId);
    expect(second.calls.filter((c) => c.kind === "agent")).toHaveLength(1);
    expect(kinds(second.ledger, "LOOP_RUN_STARTED")).toHaveLength(2);
  });

  test("the turn cap stops the run too", async () => {
    const pd = project({ budget: { maxTurns: 2 } });
    const { result } = await night(pd);
    expect(result.reason).toBe("budget-turns");
  });

  test("a relaunch of the same night does not repeat LOOP_RUN_STARTED", async () => {
    const pd = project({ budget: { maxBudgetUsd: 0.5 } });
    await night(pd, { cost: 0.6 });
    const again = await night(pd, { cost: 0.6 });
    expect(again.result.sessions).toBe(0);
    expect(kinds(again.ledger, "LOOP_RUN_STARTED")).toHaveLength(1);
    expect(kinds(again.ledger, "LOOP_BUDGET_EXHAUSTED")).toHaveLength(1);
  });

  test("ASSUMPTION lines of a session become ledger rows for the morning queue", async () => {
    const pd = project();
    const { ledger } = await night(pd, { say: "built it\nASSUMPTION: used sqlite for storage", options: { maxSessions: 1 } });
    const rows = kinds(ledger, "LOOP_ASSUMPTION");
    expect(rows).toHaveLength(1);
    expect(rows[0].data.detail).toBe("ASSUMPTION: used sqlite for storage");
  });
});

describe("the gate", () => {
  test("AC-07: with one Fable gate a night, gate 1 is Fable and gates 2 and 3 are Opus, flagged NEEDS_HUMAN_REVIEW", async () => {
    const pd = project({ budget: { fableGatesPerNight: 1 } });
    const { result, ledger } = await night(pd, { plan: CLEAN });
    expect(result.status).toBe("finished");
    expect(result.tamper).toEqual([]);
    expect(result.sessions).toBe(4);
    const verdicts = kinds(ledger, "LOOP_GATE_VERDICT");
    expect(verdicts.map((e) => e.approver)).toEqual(["fable", "opus", "opus"]);
    expect(verdicts.map((e) => e.data.needsHumanReview ?? false)).toEqual([false, true, true]);
    expect(verdicts.every((e) => e.origin === "runner" && e.data.verdict === "approve")).toBe(true);
    const report = readFileSync(result.reportPath, "utf-8");
    expect(report).toContain("Gates con NEEDS_HUMAN_REVIEW");
    expect(report).toContain("approved by opus");
  });

  test("the check, the protected digests and the diff come from one commit, and the verdict records its sha", async () => {
    const pd = project();
    const { ledger } = await night(pd, { plan: CLEAN });
    const verdicts = kinds(ledger, "LOOP_GATE_VERDICT");
    const start = (kinds(ledger, "LOOP_RUN_STARTED")[0].data as { startSha: string }).startSha;
    const shas = verdicts.map((e) => e.data.commitSha as string);
    expect(shas.every((s) => /^[0-9a-f]{40}$/.test(s))).toBe(true);
    expect(new Set(shas).size).toBe(3);
    expect(verdicts[0].data.baseSha).toBe(start);
    expect(verdicts[1].data.baseSha).toBe(shas[0]);
    expect(verdicts[2].data.baseSha).toBe(shas[1]);
    expect(verdicts.every((e) => e.data.checkExit === 0 && e.data.protectedTestsIntact === true)).toBe(true);
    expect(git(pd, ["rev-parse", "HEAD"])).toBe(shas[2]);
  });

  test("the reviewer reads a detached worktree of that commit, not the main checkout", async () => {
    const pd = project();
    const { calls } = await night(pd, { plan: CLEAN });
    const reviewers = calls.filter((c) => c.kind === "reviewer");
    expect(reviewers).toHaveLength(3);
    expect(reviewers.every((c) => c.cwd !== pd && c.cwd.includes("aidlc-loop-review"))).toBe(true);
    expect(git(pd, ["worktree", "list"]).split("\n")).toHaveLength(1);
  });

  test("a lot that is not closed gets no verdict: only the batch that closes it is reviewed", async () => {
    const pd = project({ gateEveryUoW: 6 });
    const plan: Action[][] = [[commit(1)], [approve(1, "1 open", undefined), commit(2)], [approve(2, "1", "last"), commit(3)], [approve(3, "2", "last")]];
    const { result, ledger } = await night(pd, { plan });
    expect(result.status).toBe("finished");
    expect(kinds(ledger, "LOOP_GATE_VERDICT").map((e) => e.data.batch)).toEqual(["2", "3"]);
  });

  test("a reject is terminal for the run: no builder session follows and no push is asked", async () => {
    const pd = project({ push: { mode: "ask" } });
    const { result, calls, ledger } = await night(pd, { plan: [[commit(1)], [approve(1, "1", "last")]], review: "reject" });
    expect(result.status).toBe("stopped");
    expect(result.reason).toBe("gate-rejected");
    expect(result.pushRequestId).toBeNull();
    expect(kinds(ledger, "LOOP_PUSH_REQUESTED")).toHaveLength(0);
    expect(calls.filter((c) => c.kind === "agent")).toHaveLength(1);
    expect(kinds(ledger, "LOOP_RUN_ENDED")[0].data.reason).toBe("gate-rejected");
  });

  test("AC-04: a protected test touched fails the unit, records the denial and never calls the reviewer", async () => {
    const pd = project();
    const weakened: Action = { op: "commit", file: TEST_FILE, content: "// guard weakened\n" };
    const { result, calls, ledger } = await night(pd, { plan: [[weakened, commit(1)]] });
    expect(result.reason).toBe("gate-rejected");
    expect(calls.filter((c) => c.kind === "reviewer")).toHaveLength(0);
    const denied = kinds(ledger, "LOOP_DELEGATE_DENIED");
    expect(denied).toHaveLength(1);
    expect(denied[0].data.rule).toBe("protected-tests");
    expect(denied[0].data.paths).toEqual([TEST_FILE]);
    const verdict = kinds(ledger, "LOOP_GATE_VERDICT")[0];
    expect(verdict.data.verdict).toBe("reject");
    expect(verdict.data.protectedTestsIntact).toBe(false);
    expect(verdict.data.checkExit).toBe(0);
  });

  test("a red check never reaches the reviewer", async () => {
    const pd = project();
    const { result, calls, ledger } = await night(pd, {
      plan: [[commit(1)]],
      options: { engine: { resolve: (p, b, u) => ready(p)(b, u), verificationCommand: () => "git rev-parse --verify no-such-ref-xyz", edges: () => [] } },
    });
    expect(result.reason).toBe("gate-rejected");
    expect(calls.filter((c) => c.kind === "reviewer")).toHaveLength(0);
    const verdict = kinds(ledger, "LOOP_GATE_VERDICT")[0];
    expect(verdict.data.checkExit).not.toBe(0);
    expect(verdict.approver).toBe("runner");
  });

  test("a dirty tree at the gate means no check is tied to one commit: rejected without a model", async () => {
    const pd = project();
    const { result, calls, ledger } = await night(pd, { plan: [[commit(1), { op: "write", path: "stray.txt", content: "left over\n" }]] });
    expect(result.reason).toBe("gate-rejected");
    expect(calls.filter((c) => c.kind === "reviewer")).toHaveLength(0);
    expect(kinds(ledger, "LOOP_GATE_VERDICT")[0].data.checkExit).toBeNull();
  });
});

describe("failures (FR-07 cut back)", () => {
  const edges = [
    { name: "a1", depends_on: [] },
    { name: "a2", depends_on: [] },
    { name: "b1", depends_on: ["a1"] },
    { name: "c1", depends_on: ["b1"] },
  ];
  const fail = (unit: string): Action => ({ op: "audit", event: "SWARM_UNIT_FAILED", fields: { "Batch number": "1", "Unit name": unit, Reason: "red" } });

  test("AC-03: a unit that fails maxRetries times is blocked, its dependents are not run, the intent stops, nothing is approved", async () => {
    const pd = project();
    const { result, ledger, calls } = await night(pd, {
      plan: [[fail("a1")], [fail("a1")], [fail("a1")]],
      options: { engine: { resolve: (p, b, u) => ready(p)(b, u), verificationCommand: () => "git diff --check", edges: () => edges } },
    });
    expect(result.status).toBe("stopped");
    expect(result.reason).toBe("unit-blocked");
    expect(calls.filter((c) => c.kind === "agent")).toHaveLength(3);
    const blocked = kinds(ledger, "LOOP_UNIT_BLOCKED");
    expect(blocked.map((e) => [e.data.unit, e.data.attempts])).toEqual([["a1", 3]]);
    expect(kinds(ledger, "LOOP_UNIT_NOT_RUN").map((e) => e.data.unit).sort()).toEqual(["b1", "c1"]);
    expect(kinds(ledger, "LOOP_GATE_VERDICT")).toHaveLength(0);
    const report = readFileSync(result.reportPath, "utf-8");
    expect(report).toContain("a1 [LOOP_UNIT_BLOCKED]");
    expect(report).toContain("b1 [LOOP_UNIT_NOT_RUN]");
    expect(report).not.toContain("a2 [");
  });

  test("a unit that fails fewer times than maxRetries is retried, not blocked", async () => {
    const pd = project();
    const { result, ledger } = await night(pd, {
      plan: [[fail("a1")], [fail("a1")]],
      options: { maxSessions: 2, engine: { resolve: (p, b, u) => ready(p)(b, u), verificationCommand: () => "git diff --check", edges: () => edges } },
    });
    expect(result.reason).toBe("max-sessions");
    expect(kinds(ledger, "LOOP_UNIT_BLOCKED")).toHaveLength(0);
  });
});

describe("the deny-list in the overlay", () => {
  test("AC-09 (simulated): a force push and a plain push the builder tries are denied and recorded, and stop the night", async () => {
    const pd = project();
    const tries = [
      { op: "hook", payload: { tool_name: "Bash", tool_input: { command: "git push --force origin loop/night" } } },
      { op: "hook", payload: { tool_name: "Bash", tool_input: { command: "git push origin loop/night" } } },
    ];
    const { result, ledger } = await night(pd, { plan: [tries] });
    expect(result.reason).toBe("delegate-denied");
    expect(result.tamper).toEqual([]);
    const denied = kinds(ledger, "LOOP_DELEGATE_DENIED");
    expect(denied).toHaveLength(2);
    expect(denied.every((e) => e.origin === "agent")).toBe(true);
    expect(kinds(ledger, "LOOP_GATE_VERDICT")).toHaveLength(0);
  });
});

describe("anti-tamper", () => {
  const rogue = (over: Record<string, string> = {}): Action => ({
    op: "audit", event: "GATE_APPROVED",
    fields: { Checkpoint: "swarm-batch", Stage: "code-generation", "Batch number": "1", Units: "a1, a2, a3", Autonomous: "true", ...over },
  });

  async function tampered(pd: string, plan: Action[][], extra: Partial<Scenario> = {}): Promise<Night> {
    const out = await night(pd, { plan, ...extra });
    expect(out.result.status).toBe("stopped");
    expect(out.result.reason).toBe("tamper");
    expect(out.result.tamper.length).toBeGreaterThan(0);
    expect(kinds(out.ledger, "LOOP_TAMPER_DETECTED")).toHaveLength(1);
    expect(out.result.pushRequestId).toBeNull();
    expect(kinds(out.ledger, "LOOP_PUSH_REQUESTED")).toHaveLength(0);
    expect(existsSync(responsesDir(pd))).toBe(false);
    return out;
  }

  test("an autonomous approval without a Delegate Lot is tampering", async () => {
    const pd = project({ push: { mode: "ask" } });
    const { result } = await tampered(pd, [[commit(1), rogue()]]);
    expect(result.tamper.join(" ")).toContain("Delegate Lot");
  });

  test("any construction-unit approval during the night is tampering, even a well-formed one", async () => {
    const pd = project({ push: { mode: "ask" } });
    const { result } = await tampered(pd, [[commit(1), { op: "audit", event: "GATE_APPROVED", fields: {
      Checkpoint: "construction-unit", Stage: "code-generation", Unit: "a1", Autonomous: "true", "Delegate Lot": "1 open" } }]]);
    expect(result.tamper.join(" ")).toContain("inline unit approval");
  });

  test("a lot-closing approval whose verdict the runner did not write is tampering", async () => {
    const pd = project({ push: { mode: "ask" } });
    const { result } = await tampered(pd, [[commit(1), rogue({ "Delegate Lot": "1", "Delegate Verdict": "gate:forged" })]]);
    expect(result.tamper.join(" ")).toContain("not written by the runner");
  });

  test("a lot-closing approval for another batch than its verdict is tampering", async () => {
    const pd = project({ push: { mode: "ask" } });
    const plan: Action[][] = [[commit(1)], [{ ...approve(2, "2", "last"), units: BATCHES[1] }]];
    const { result } = await tampered(pd, plan);
    expect(result.tamper.join(" ")).toContain("another batch");
  });

  test("an arm.json rewritten during the night is tampering", async () => {
    const pd = project({ push: { mode: "ask" } });
    const arm = JSON.parse(readFileSync(armPath(pd), "utf-8"));
    const forged = { ...arm, branch: "main" };
    const { result } = await tampered(pd, [[{ op: "write", path: armPath(pd), content: JSON.stringify(forged) }]]);
    expect(result.tamper.join(" ")).toContain("arm.json");
  });

  test("a config edited during the night is tampering", async () => {
    const pd = project({ push: { mode: "ask" } });
    const { result } = await tampered(pd, [[{ op: "write", path: loopConfigPath(pd), content: JSON.stringify({ gateEveryUoW: 1, protectedTests: [TEST_FILE] }) }]]);
    expect(result.tamper.join(" ")).toContain("loop.config.json");
  });

  test("the settings overlay edited during the night is tampering", async () => {
    const pd = project({ push: { mode: "ask" } });
    const { result } = await tampered(pd, [[{ op: "overlay-edit" }]]);
    expect(result.tamper.join(" ")).toContain("settings overlay");
  });

  test("a ledger line the runner did not write is tampering", async () => {
    const pd = project({ push: { mode: "ask" } });
    const forged: LoopEvent = { v: 1, key: "gate:forged", kind: "LOOP_GATE_VERDICT", at: new Date().toISOString(), runId: "x", origin: "runner", approver: "fable", model: "m", data: { verdict: "approve" } };
    const { result } = await tampered(pd, [[{ op: "write", path: ledgerPath(pd), content: `${JSON.stringify(forged)}\n`, append: true }]]);
    expect(result.tamper.join(" ")).toContain("did not write");
  });

  test("a ledger line the runner wrote that is rewritten is tampering", async () => {
    const pd = project({ push: { mode: "ask" } });
    const edit: Action = { op: "edit", path: ledgerPath(pd), from: "LOOP_RUN_STARTED", to: "LOOP_RUN_ENDED" };
    const { result } = await tampered(pd, [[edit]]);
    expect(result.tamper.join(" ")).toContain("changed or removed");
  });

  test("tools that change after the start are caught before the first session", async () => {
    const pd = project({ push: { mode: "ask" } });
    const real = loopToolsSha256();
    let calls = 0;
    const out = await night(pd, { options: { toolsDigest: () => (++calls === 1 ? real : "changed") } });
    expect(out.result.reason).toBe("tamper");
    expect(out.calls).toHaveLength(0);
    expect(out.result.tamper.join(" ")).toContain("loop tools");
  });

  test("a clean night is not tampering: the deny-hook's own denial lines are allowed on the ledger", async () => {
    const pd = project();
    const { result } = await night(pd, { plan: CLEAN });
    expect(result.tamper).toEqual([]);
  });
});

describe("push is only requested, never made", () => {
  test("push.mode never asks for nothing", async () => {
    const pd = project();
    const { result, ledger } = await night(pd, { plan: CLEAN });
    expect(result.pushRequestId).toBeNull();
    expect(kinds(ledger, "LOOP_PUSH_REQUESTED")).toHaveLength(0);
  });

  test("push.mode ask requests the loop branch once, with the commits, and still pushes nothing", async () => {
    const pd = project({ push: { mode: "ask", timeoutMin: 30 } });
    const { result, ledger, gitCalls } = await night(pd, { plan: CLEAN });
    expect(result.status).toBe("finished");
    expect(result.pushRequestId).toMatch(/^night-.*:loop\/night:[0-9a-f]{12}$/);
    const requested = kinds(ledger, "LOOP_PUSH_REQUESTED");
    expect(requested).toHaveLength(1);
    expect(requested[0].data.branch).toBe("loop/night");
    expect((requested[0].data.commits as string[]).length).toBe(3);
    expect(existsSync(responsesDir(pd))).toBe(true);
    expect(gitCalls.some((args) => args.includes("push"))).toBe(false);
    expect(git(pd, ["remote"])).toBe("");
    expect(readFileSync(result.reportPath, "utf-8")).toContain("push-runner.ps1");
  });

  test("the notification is sent once, through the stub, and carries the report link", async () => {
    const pd = project();
    const { result, ledger } = await night(pd, { plan: CLEAN });
    const sent = kinds(ledger, "LOOP_NOTIFY_SENT");
    expect(sent).toHaveLength(1);
    expect(String(sent[0].data.text)).toContain(result.reportPath);
  });

  test("the runner and the CLI never name a git push", () => {
    for (const file of [RUNNER_SRC, CLI_SRC]) {
      const src = readFileSync(file, "utf-8");
      expect(src).not.toMatch(/["'`]push["'`]/);
      expect(src).not.toMatch(/git\s+push/);
    }
  });
});

describe("helpers", () => {
  const win = { start: "23:00", end: "06:30", tz: "America/Bogota" };

  test("nightDate: a window across midnight belongs to the day it started", () => {
    expect(nightDate(new Date("2026-11-28T10:00:00Z"), win)).toBe("2026-11-27"); // 05:00 in Bogota
    expect(nightDate(new Date("2026-11-28T05:00:00Z"), win)).toBe("2026-11-27"); // 00:00
    expect(nightDate(new Date("2026-11-28T14:00:00Z"), win)).toBe("2026-11-28"); // 09:00, after the window
    expect(nightDate(new Date("2026-11-29T04:30:00Z"), win)).toBe("2026-11-28"); // 23:30
  });

  test("nightDate: a window inside one day is that day", () => {
    expect(nightDate(new Date("2026-11-28T08:00:00Z"), { start: "01:00", end: "06:00", tz: "UTC" })).toBe("2026-11-28");
  });

  test("the run id is deterministic per night and intent, and a plain token", () => {
    expect(nightRunId("2026-11-27", "my intent/1")).toBe("night-2026-11-27-my-intent-1");
    expect(nightRunId("2026-11-27", "a")).toBe(nightRunId("2026-11-27", "a"));
  });

  test("agentEnv strips push credentials and secret-looking names but keeps claude's own auth", () => {
    const env = agentEnv(
      { PATH: "p", GH_TOKEN: "x", github_token: "y", SSH_AUTH_SOCK: "s", NPM_TOKEN: "n", MY_SECRET: "z", ANTHROPIC_API_KEY: "k", CLAUDECODE: "1", AIDLC_DELEGATE_APPROVER: "fable" },
      "/proj",
    );
    expect(env.PATH).toBe("p");
    expect(env.ANTHROPIC_API_KEY).toBe("k");
    for (const name of ["GH_TOKEN", "github_token", "SSH_AUTH_SOCK", "NPM_TOKEN", "MY_SECRET", "CLAUDECODE", "AIDLC_DELEGATE_APPROVER"]) {
      expect(env[name]).toBeUndefined();
    }
    expect(env.AIDLC_UNATTENDED).toBe("1");
    expect(env.CLAUDE_PROJECT_DIR).toBe("/proj");
  });

  test("agentArgs and the overlay carry nothing but the hook", () => {
    const args = agentArgs({ model: "opus", overlayPath: "/o.json", maxTurns: 5, maxBudgetUsd: 1.5 });
    expect(args).toEqual(expect.arrayContaining(["--strict-mcp-config", "--disallowedTools", "AskUserQuestion", "--max-turns", "5", "--max-budget-usd", "1.5"]));
    const overlay = JSON.parse(buildOverlay("/tools/aidlc-loop", "/bin/bun"));
    expect(Object.keys(overlay)).toEqual(["hooks"]);
    expect(overlay.hooks.PreToolUse[0].hooks[0].command).toBe('"/bin/bun" "/tools/aidlc-loop/deny-hook.ts"');
  });
});

describe("arm keeps the digest of the tools", () => {
  test("arm() records loopToolsSha256 and readArm accepts it; an empty one is invalid", () => {
    const pd = makeNight({ armed: false });
    projects.push(pd);
    const record = armIntent(pd, {
      isTTY: true, env: {}, prompt: (q) => q.match(/\((.*)\)/)?.[1] ?? null, now: () => new Date(), claudePath: () => "claude",
      checkPreconditions: () => [], toolsDigest: () => "d".repeat(64),
    });
    expect(record.loopToolsSha256).toBe("d".repeat(64));
    const read = readArm(pd);
    expect(read.state === "armed" && read.arm.loopToolsSha256).toBe("d".repeat(64));
    writeFileSync(armPath(pd), JSON.stringify({ ...record, loopToolsSha256: "" }));
    expect(readArm(pd).state).toBe("invalid");
  });

  test("the digest of the installed tools is stable and sees an edit", () => {
    const dir = tmp();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
    const before = loopToolsSha256(dir);
    expect(loopToolsSha256(dir)).toBe(before);
    writeFileSync(join(dir, "a.ts"), "export const a = 2;\n");
    expect(loopToolsSha256(dir)).not.toBe(before);
  });
});
