// covers: function:reviewBatch, function:requestPush, function:buildSnapshot, function:nextSessionCaps, function:approverFor

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approverFor, nextSessionCaps } from "../../dist/claude/.claude/tools/aidlc-loop/budget.ts";
import { parseLoopConfig } from "../../dist/claude/.claude/tools/aidlc-loop/config.ts";
import { readLedger } from "../../dist/claude/.claude/tools/aidlc-loop/ledger.ts";
import { requestPush } from "../../dist/claude/.claude/tools/aidlc-loop/push-gate.ts";
import { buildSnapshot } from "../../dist/claude/.claude/tools/aidlc-loop/report.ts";
import { reviewBatch } from "../../dist/claude/.claude/tools/aidlc-loop/reviewer.ts";
import type { BudgetSessionData, GateVerdictData, LoopEvent, PushRequestedData } from "../../dist/claude/.claude/tools/aidlc-loop/types.ts";
import { cleanupTestProject, createTestProject, seededStateFile } from "../harness/fixtures.ts";

// One schema per event: the producers (reviewer, push gate) write it and the
// consumers (budget, report) read it. Each test builds the events with the real
// producers and reads them with the real consumers.

const RUN = "night-1";
const SHA = "a".repeat(40);
const BASE = "b".repeat(40);
const cfg = parseLoopConfig({ protectedTests: ["tests/p.test.ts"], budget: { maxBudgetUsd: 10, maxTurns: 100, fableGatesPerNight: 2 }, push: { mode: "ask" } });

const projects: string[] = [];
const temps: string[] = [];
let savedClaudeCode: string | undefined;
beforeEach(() => {
  savedClaudeCode = process.env.CLAUDECODE;
  delete process.env.CLAUDECODE;
});
afterEach(() => {
  if (savedClaudeCode === undefined) delete process.env.CLAUDECODE;
  else process.env.CLAUDECODE = savedClaudeCode;
  while (projects.length) cleanupTestProject(projects.pop());
  while (temps.length) rmSync(temps.pop() as string, { recursive: true, force: true });
});

async function reviewed() {
  return reviewBatch(
    { runId: RUN, batch: "1", units: ["u1"], fingerprint: "fp1", checkExit: 0, protectedTestsIntact: true, diff: "d", unitSpecs: [{ name: "u1", spec: "s" }] },
    {
      cfg, ledger: [], claudeBin: "unused", cwd: ".", timeoutMs: 1000,
      run: async () => ({
        verdict: { verdict: "approve", reasons: ["fine"], risks: [] },
        costUsd: 1.5, numTurns: 4, sessionId: "sess-1", raw: "",
      }),
    },
  );
}

describe("the events the producers write are the ones the consumers read", () => {
  test("a reviewer session's budget event feeds the report's usage and the next caps with the same numbers", async () => {
    const out = await reviewed();
    const data = out.budgetEvent?.data as unknown as BudgetSessionData;
    expect(Object.keys(data).sort()).toEqual(["costUsd", "durationMs", "numTurns", "sessionId"]);
    const ledger = [out.event, out.budgetEvent as LoopEvent];

    const snap = buildSnapshot(ledger, { date: "2026-11-27", projectDir: "C:/p", reportPath: "r.md", fableGatesQuota: 2 });
    expect(snap.usage.usd).toBe(1.5);
    expect(snap.usage.turns).toBe(4);
    expect(snap.usage.fableGatesUsed).toBe(1);

    expect(nextSessionCaps(cfg, ledger, RUN)).toEqual({ maxBudgetUsd: 8.5, maxTurns: 96 });
    expect(approverFor(cfg, ledger, RUN, "gate:other").approver).toBe("fable");
  });

  test("the verdict event has every field the gate and the report read", async () => {
    const out = await reviewed();
    const data = out.event.data as unknown as GateVerdictData;
    expect(data).toMatchObject({ verdict: "approve", batch: "1", units: ["u1"], fingerprint: "fp1", checkExit: 0, protectedTestsIntact: true });
    expect(data.gate).toBe(out.event.key);
    expect(data.reasons).toEqual(["fine"]);
    const snap = buildSnapshot([out.event], { date: "2026-11-27", projectDir: "C:/p", reportPath: "r.md", fableGatesQuota: 2 });
    expect(snap.approvedByFable).toEqual([{ gate: out.event.key, reason: "fine" }]);
  });

  test("a push request's commits and diff link reach the report's pending pushes", () => {
    const pd = createTestProject();
    projects.push(pd);
    writeFileSync(seededStateFile(pd), "# AI-DLC State Tracking\n\n## Project Information\n- **Scope**: feature\n");
    const root = mkdtempSync(join(tmpdir(), "loop-contract-"));
    temps.push(root);
    const env = { ...process.env, LOCALAPPDATA: root };
    const git = (args: string[]) => {
      expect(args).toContain(`${BASE}..${SHA}`);
      return { status: 0, stdout: "abc1234 add login\ndef5678 add logout\n", stderr: "" };
    };
    const req = requestPush(pd, cfg, { runId: RUN, branch: "loop/night", headSha: SHA, baseSha: BASE }, new Date("2026-11-28T02:00:00Z"), { env, git });
    const row = readLedger(pd).find((ev) => ev.kind === "LOOP_PUSH_REQUESTED") as LoopEvent;
    const data = row.data as unknown as PushRequestedData;
    expect(data.requestId).toBe(req?.requestId as string);
    expect(data.commits).toEqual(["abc1234 add login", "def5678 add logout"]);
    expect(data.diffLink).not.toBe("");

    const snap = buildSnapshot([row], { date: "2026-11-28", projectDir: pd, reportPath: "r.md", fableGatesQuota: 2 });
    expect(snap.pushes).toEqual([{ requestId: data.requestId, branch: "loop/night", commits: data.commits, diffLink: data.diffLink }]);
  });
});
