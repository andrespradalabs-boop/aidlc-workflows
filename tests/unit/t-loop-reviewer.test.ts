// covers: function:buildReviewerPrompt, function:runReviewer, function:parseVerdict, function:reviewBatch, function:reviewerArgs, function:reviewerEnv

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseLoopConfig } from "../../dist/claude/.claude/tools/aidlc-loop/config.ts";
import {
  buildReviewerPrompt,
  parseVerdict,
  reviewBatch,
  reviewerEnv,
  runReviewer,
  type ReviewBatchDeps,
  type ReviewBatchInput,
} from "../../dist/claude/.claude/tools/aidlc-loop/reviewer.ts";
import type { LoopEvent } from "../../dist/claude/.claude/tools/aidlc-loop/types.ts";

const FAKE = resolve(import.meta.dir, "../fixtures/loop-reviewer/fake-claude.ts");
const cfg = parseLoopConfig({ protectedTests: ["tests/p.test.ts"] });

let tmp: string;
let dumpFile: string;
const saved: Record<string, string | undefined> = {};
const ENV_KEYS = ["FAKE_MODE", "FAKE_DUMP", "GH_TOKEN", "GITHUB_TOKEN", "GIT_ASKPASS", "SSH_AUTH_SOCK"];

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "loop-reviewer-"));
  dumpFile = join(tmp, "dump.json");
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.FAKE_DUMP = dumpFile;
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(tmp, { recursive: true, force: true });
});

const okEnvelope = (inner: unknown) => JSON.stringify({ type: "result", subtype: "success", structured_output: inner });
const good = { verdict: "approve" as const, reasons: ["fine"], risks: [] as string[] };

function deps(over: Partial<ReviewBatchDeps> = {}): ReviewBatchDeps {
  return { cfg, ledger: [], claudeBin: process.execPath, binArgs: [FAKE], cwd: tmp, timeoutMs: 20_000, ...over };
}

function batch(over: Partial<ReviewBatchInput> = {}): ReviewBatchInput {
  return {
    runId: "run-1", batch: "2", units: ["u1", "u2"], fingerprint: "abc123", checkExit: 0,
    protectedTestsIntact: true, diff: "diff --git a/x b/x\n+hello", unitSpecs: [{ name: "u1", spec: "do x" }], ...over,
  };
}

function dumped(): { argv: string[]; env: Record<string, string>; cwd: string; stdin: string } {
  return JSON.parse(readFileSync(dumpFile, "utf-8"));
}

describe("parseVerdict", () => {
  test("accepts approve and reject from structured output", () => {
    expect(parseVerdict(okEnvelope(good))).toEqual(good);
    const rej = { verdict: "reject" as const, reasons: ["bad"], risks: ["r"] };
    expect(parseVerdict(okEnvelope(rej))).toEqual(rej);
  });
  test("accepts the verdict as a JSON string in result", () => {
    expect(parseVerdict(JSON.stringify({ type: "result", result: JSON.stringify(good) }))).toEqual(good);
  });
  test("takes the result entry from an array output", () => {
    expect(parseVerdict(JSON.stringify([{ type: "system" }, { type: "result", structured_output: good }]))).toEqual(good);
  });
  test("anything else is null", () => {
    expect(parseVerdict("")).toBeNull();
    expect(parseVerdict("not json")).toBeNull();
    expect(parseVerdict("null")).toBeNull();
    expect(parseVerdict("[]")).toBeNull();
    expect(parseVerdict(JSON.stringify({ type: "result" }))).toBeNull();
    expect(parseVerdict(JSON.stringify({ type: "result", result: "approve" }))).toBeNull();
    expect(parseVerdict(okEnvelope({ ...good, extra: 1 }))).toBeNull();
    expect(parseVerdict(okEnvelope({ verdict: "approve", reasons: [] }))).toBeNull();
    expect(parseVerdict(okEnvelope({ ...good, verdict: "maybe" }))).toBeNull();
    expect(parseVerdict(okEnvelope({ ...good, reasons: [1] }))).toBeNull();
    expect(parseVerdict(okEnvelope({ ...good, risks: "none" }))).toBeNull();
  });
  test("an error result is null even with a verdict inside", () => {
    expect(parseVerdict(JSON.stringify({ type: "result", is_error: true, structured_output: good }))).toBeNull();
    expect(parseVerdict(JSON.stringify({ type: "result", subtype: "error_max_turns", structured_output: good }))).toBeNull();
  });
});

describe("buildReviewerPrompt", () => {
  test("uses the installed persona body, the contract and the batch inputs", () => {
    const persona = join(tmp, "persona.md");
    writeFileSync(persona, "---\nname: x\n---\n\nPERSONA-BODY-LINE\n");
    const out = buildReviewerPrompt({
      batch: "7", units: [{ name: "unit-a", spec: "SPEC-A" }], diff: "DIFF-TEXT", checkExit: 0, checkOutput: "CHECK-OUT", personaPath: persona,
    });
    expect(out.usedFallbackPersona).toBe(false);
    expect(out.prompt).toContain("PERSONA-BODY-LINE");
    expect(out.prompt).not.toContain("name: x");
    for (const needle of ["SPEC-A", "unit-a", "DIFF-TEXT", "CHECK-OUT", "exited with code 0", '"verdict":"approve"|"reject"', "Do NOT approve if you have any doubt"]) {
      expect(out.prompt).toContain(needle);
    }
  });
  test("the real installed persona is found beside the tools folder", () => {
    const out = buildReviewerPrompt({ batch: "1", units: [], diff: "d", checkExit: 0 });
    expect(out.usedFallbackPersona).toBe(false);
    expect(out.prompt).toContain("Architecture Reviewer");
  });
  test("a missing persona falls back and says so", () => {
    const out = buildReviewerPrompt({ batch: "1", units: [], diff: "d", checkExit: 0, personaPath: join(tmp, "nope.md") });
    expect(out.usedFallbackPersona).toBe(true);
    expect(out.prompt).toContain("senior reviewer");
  });
  test("a long diff is cut and marked", () => {
    const out = buildReviewerPrompt({ batch: "1", units: [], diff: "x".repeat(500), checkExit: 0, maxDiffChars: 100 });
    expect(out.prompt).toContain("TRUNCATED");
    expect(out.prompt).not.toContain("x".repeat(101));
  });
});

describe("runReviewer with a fake claude", () => {
  const opts = () => ({ claudeBin: process.execPath, binArgs: [FAKE], model: "fable", maxUsd: 1.5, cwd: tmp, timeoutMs: 20_000 });

  test("approve and reject parse, with cost, turns and session", async () => {
    process.env.FAKE_MODE = "approve";
    const a = await runReviewer("PROMPT", opts());
    expect(a.verdict?.verdict).toBe("approve");
    expect([a.costUsd, a.numTurns, a.sessionId]).toEqual([0.42, 3, "fake-session"]);
    process.env.FAKE_MODE = "reject";
    expect((await runReviewer("PROMPT", opts())).verdict?.verdict).toBe("reject");
  });

  test("invalid output is a null verdict", async () => {
    process.env.FAKE_MODE = "invalid";
    const r = await runReviewer("PROMPT", opts());
    expect(r.verdict).toBeNull();
    expect(r.error).toBeDefined();
  });

  test("a non-zero exit is a null verdict even with a valid body", async () => {
    process.env.FAKE_MODE = "exit1";
    const r = await runReviewer("PROMPT", opts());
    expect(r.verdict).toBeNull();
    expect(r.error).toContain("code 1");
  });

  test("a timeout is a null verdict", async () => {
    process.env.FAKE_MODE = "hang";
    const r = await runReviewer("PROMPT", { ...opts(), timeoutMs: 600 });
    expect(r.verdict).toBeNull();
    expect(r.error).toContain("timed out");
  });

  test("a missing binary is a null verdict, not a throw", async () => {
    const r = await runReviewer("PROMPT", { ...opts(), claudeBin: join(tmp, "no-such-bin"), binArgs: [] });
    expect(r.verdict).toBeNull();
  });

  test("arguments are read-only, no questions, no fallback model; prompt goes on stdin", async () => {
    process.env.FAKE_MODE = "approve";
    await runReviewer("THE-PROMPT", opts());
    const seen = dumped();
    const argv = seen.argv;
    const at = (flag: string) => argv[argv.indexOf(flag) + 1];
    expect(argv).toContain("-p");
    expect(at("--tools")).toBe("Read,Grep,Glob");
    expect(at("--disallowedTools")).toBe("AskUserQuestion");
    expect(at("--model")).toBe("fable");
    expect(at("--max-budget-usd")).toBe("1.5");
    expect(at("--permission-mode")).toBe("dontAsk");
    expect(at("--output-format")).toBe("json");
    expect(Number(at("--max-turns"))).toBeGreaterThan(0);
    expect(JSON.parse(at("--json-schema")).required).toEqual(["verdict", "reasons", "risks"]);
    expect(argv).toContain("--no-session-persistence");
    expect(argv).not.toContain("--fallback-model");
    expect(argv).not.toContain("--bare");
    expect(seen.stdin).toBe("THE-PROMPT");
    expect(seen.cwd.toLowerCase()).toBe(tmp.toLowerCase());
  });

  test("the child environment has no push credentials", async () => {
    process.env.GH_TOKEN = "gh-secret";
    process.env.GITHUB_TOKEN = "gh-secret-2";
    process.env.GIT_ASKPASS = "askpass";
    process.env.SSH_AUTH_SOCK = "/tmp/agent.sock";
    process.env.FAKE_MODE = "approve";
    await runReviewer("P", opts());
    const env = dumped().env;
    for (const name of ["GH_TOKEN", "GITHUB_TOKEN", "GIT_ASKPASS", "SSH_AUTH_SOCK"]) expect(env[name]).toBeUndefined();
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.GCM_INTERACTIVE).toBe("Never");
  });

  test("reviewerEnv strips names case-insensitively and keeps the rest", () => {
    const out = reviewerEnv({ gh_token: "x", Github_Token: "y", KEEP: "1" });
    expect(out.gh_token).toBeUndefined();
    expect(out.Github_Token).toBeUndefined();
    expect(out.KEEP).toBe("1");
  });
});

describe("reviewBatch (FR-03)", () => {
  test("a red check does not invoke the binary and rejects", async () => {
    process.env.FAKE_MODE = "approve";
    const out = await reviewBatch(batch({ checkExit: 1 }), deps());
    expect(existsSync(dumpFile)).toBe(false);
    expect(out.invoked).toBe(false);
    expect(out.event.data.verdict).toBe("reject");
    expect(out.event.data.checkExit).toBe(1);
  });

  test("a check that did not run does not invoke the binary", async () => {
    const out = await reviewBatch(batch({ checkExit: null }), deps());
    expect(existsSync(dumpFile)).toBe(false);
    expect(out.event.data.verdict).toBe("reject");
  });

  test("a touched protected test does not invoke the binary and rejects", async () => {
    const out = await reviewBatch(batch({ protectedTestsIntact: false }), deps());
    expect(existsSync(dumpFile)).toBe(false);
    expect(out.invoked).toBe(false);
    expect(out.event.data.verdict).toBe("reject");
    expect(out.event.data.protectedTestsIntact).toBe(false);
  });

  test("a rejection without a model does not count against the Fable quota", async () => {
    const out = await reviewBatch(batch({ checkExit: 2 }), deps());
    expect(out.event.approver).toBe("runner");
    const tight = parseLoopConfig({ protectedTests: ["tests/p.test.ts"], budget: { fableGatesPerNight: 1 } });
    process.env.FAKE_MODE = "approve";
    const next = await reviewBatch(batch({ fingerprint: "other" }), deps({ cfg: tight, ledger: [out.event] }));
    expect(next.event.approver).toBe("fable");
  });

  test("a valid approve builds the verdict event with the T7 data convention", async () => {
    process.env.FAKE_MODE = "approve";
    const out = await reviewBatch(batch(), deps({ now: () => new Date("2026-11-27T23:00:00Z") }));
    expect(out.invoked).toBe(true);
    const ev = out.event;
    expect(ev.kind).toBe("LOOP_GATE_VERDICT");
    expect(ev.key).toBe("gate:run-1:2:abc123");
    expect(ev.origin).toBe("runner");
    expect(ev.approver).toBe("fable");
    expect(ev.model).toBe(cfg.approver.model);
    expect(ev.at).toBe("2026-11-27T23:00:00.000Z");
    expect(ev.data).toMatchObject({
      gate: "gate:run-1:2:abc123", verdict: "approve", checkExit: 0, protectedTestsIntact: true,
      batch: "2", units: ["u1", "u2"], fingerprint: "abc123",
    });
    expect(ev.data.needsHumanReview).toBeUndefined();
    const argv = dumped().argv;
    expect(argv[argv.indexOf("--model") + 1]).toBe(cfg.approver.model);
  });

  test("a reviewer reject is recorded as reject with its reasons", async () => {
    process.env.FAKE_MODE = "reject";
    const out = await reviewBatch(batch(), deps());
    expect(out.event.data.verdict).toBe("reject");
    expect(out.event.data.reasons).toEqual(["test weakened"]);
  });

  test("no valid verdict, a bad exit or a timeout all end as reject", async () => {
    for (const mode of ["invalid", "exit1"]) {
      process.env.FAKE_MODE = mode;
      const out = await reviewBatch(batch({ fingerprint: mode }), deps());
      expect(out.invoked).toBe(true);
      expect(out.event.data.verdict).toBe("reject");
    }
    process.env.FAKE_MODE = "hang";
    const out = await reviewBatch(batch({ fingerprint: "hang" }), deps({ timeoutMs: 600 }));
    expect(out.event.data.verdict).toBe("reject");
  });

  test("past the Fable quota Opus reviews and flags human review", async () => {
    const tight = parseLoopConfig({ protectedTests: ["tests/p.test.ts"], budget: { fableGatesPerNight: 1 } });
    const used: LoopEvent = {
      v: 1, key: "gate:run-1:1:zzz", kind: "LOOP_GATE_VERDICT", at: "2026-11-27T22:00:00Z", runId: "run-1", origin: "runner", approver: "fable", data: {},
    };
    process.env.FAKE_MODE = "approve";
    const out = await reviewBatch(batch(), deps({ cfg: tight, ledger: [used] }));
    expect(out.event.approver).toBe("opus");
    expect(out.event.model).toBe(tight.approver.fallbackModel);
    expect(out.event.data.needsHumanReview).toBe(true);
  });

  test("a gate already in the ledger is returned as is, with no new run", async () => {
    process.env.FAKE_MODE = "approve";
    const first = await reviewBatch(batch(), deps());
    rmSync(dumpFile);
    const again = await reviewBatch(batch(), deps({ ledger: [first.event] }));
    expect(again.alreadyRecorded).toBe(true);
    expect(again.event).toEqual(first.event);
    expect(existsSync(dumpFile)).toBe(false);
  });

  test("a spent run budget does not invoke the binary", async () => {
    const spent: LoopEvent = {
      v: 1, key: "b:1", kind: "LOOP_BUDGET_SESSION", at: "2026-11-27T22:00:00Z", runId: "run-1", origin: "runner",
      data: { sessionId: "s", costUsd: 1e6, numTurns: 1 },
    };
    const out = await reviewBatch(batch(), deps({ ledger: [spent] }));
    expect(existsSync(dumpFile)).toBe(false);
    expect(out.event.data.verdict).toBe("reject");
  });
});

describe("reviewBatch records what the session cost (F5)", () => {
  test("a valid review carries the real cost, turns and session id in a budget event", async () => {
    process.env.FAKE_MODE = "approve";
    const out = await reviewBatch(batch(), deps());
    const ev = out.budgetEvent as LoopEvent;
    expect(ev.kind).toBe("LOOP_BUDGET_SESSION");
    expect(ev.runId).toBe("run-1");
    expect(ev.key).toBe("budget:review:gate:run-1:2:abc123");
    expect(ev.data).toMatchObject({ costUsd: 0.42, numTurns: 3, sessionId: "fake-session" });
    expect(typeof ev.data.durationMs).toBe("number");
    expect(ev.data.unknownCost).toBeUndefined();
  });

  test("a reviewer that exits badly but printed its cost keeps the real figures", async () => {
    process.env.FAKE_MODE = "exit1";
    const out = await reviewBatch(batch(), deps());
    expect(out.event.data.verdict).toBe("reject");
    expect(out.budgetEvent?.data).toMatchObject({ costUsd: 0.42, numTurns: 3 });
    expect(out.budgetEvent?.data.unknownCost).toBeUndefined();
  });

  test("a reviewer that prints no readable result or times out is a session of unknown cost", async () => {
    for (const mode of ["invalid", "hang"]) {
      process.env.FAKE_MODE = mode;
      const out = await reviewBatch(batch({ fingerprint: mode }), deps({ timeoutMs: mode === "hang" ? 600 : 20_000 }));
      expect(out.invoked).toBe(true);
      expect(out.budgetEvent?.data).toMatchObject({ costUsd: 0, unknownCost: true });
    }
  });

  test("an unknown-cost session counts at the per-gate maximum when the next caps are computed", async () => {
    process.env.FAKE_MODE = "invalid";
    const tight = parseLoopConfig({ protectedTests: ["tests/p.test.ts"], budget: { maxBudgetUsd: 4, maxUsdPerGate: 3 } });
    const first = await reviewBatch(batch(), deps({ cfg: tight }));
    const ledger = [first.budgetEvent as LoopEvent];
    delete process.env.FAKE_MODE;
    rmSync(dumpFile, { force: true });
    process.env.FAKE_MODE = "approve";
    await reviewBatch(batch({ fingerprint: "next" }), deps({ cfg: tight, ledger }));
    const argv = dumped().argv;
    expect(Number(argv[argv.indexOf("--max-budget-usd") + 1])).toBe(1);
  });

  test("a gate that spent no model has no budget event", async () => {
    const out = await reviewBatch(batch({ checkExit: 1 }), deps());
    expect(out.budgetEvent).toBeNull();
  });

  test("the night's Fable quota and spend ignore the verdicts and sessions of another run", async () => {
    const tight = parseLoopConfig({ protectedTests: ["tests/p.test.ts"], budget: { fableGatesPerNight: 1, maxBudgetUsd: 5 } });
    const old: LoopEvent[] = [
      { v: 1, key: "gate:old:1:z", kind: "LOOP_GATE_VERDICT", at: "2026-11-26T22:00:00Z", runId: "old", origin: "runner", approver: "fable", data: {} },
      { v: 1, key: "b:old", kind: "LOOP_BUDGET_SESSION", at: "2026-11-26T22:00:00Z", runId: "old", origin: "runner", data: { sessionId: "s", costUsd: 99, numTurns: 999, durationMs: 1 } },
    ];
    process.env.FAKE_MODE = "approve";
    const out = await reviewBatch(batch(), deps({ cfg: tight, ledger: old }));
    expect(out.invoked).toBe(true);
    expect(out.event.approver).toBe("fable");
  });
});
