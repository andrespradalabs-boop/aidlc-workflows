// covers: function:renderReport, function:summary3, function:buildSnapshot, function:writeReport, function:reportPath

import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  buildSnapshot,
  renderReport,
  reportPath,
  summary3,
  writeReport,
} from "../../dist/claude/.claude/tools/aidlc-loop/report.ts";
import type { LoopEvent } from "../../dist/claude/.claude/tools/aidlc-loop/types.ts";
import { cleanupTestProject, createTestProject } from "../harness/fixtures.ts";

const projects: string[] = [];
afterEach(() => {
  while (projects.length) cleanupTestProject(projects.pop());
});

function ev(key: string, kind: LoopEvent["kind"], data: Record<string, unknown>, extra: Partial<LoopEvent> = {}): LoopEvent {
  return { v: 1, key, kind, at: "2026-11-27T23:00:00.000Z", runId: "run-1", origin: "runner", data, ...extra };
}

const EVENTS: LoopEvent[] = [
  ev("g1", "LOOP_GATE_VERDICT", { gate: "gate-1", verdict: "approve", reasons: ["Tests cover the new branch.\nClean diff.", "second"] }, { approver: "fable", origin: "agent" }),
  ev("g2", "LOOP_GATE_VERDICT", { gate: "gate-2", verdict: "approve", reasons: ["quota spent"], needsHumanReview: true }, { approver: "opus", origin: "agent" }),
  ev("g3", "LOOP_GATE_VERDICT", { gate: "gate-3", verdict: "reject", reasons: ["weak tests"] }, { approver: "fable", origin: "agent" }),
  ev("a1", "LOOP_ASSUMPTION", { unit: "uow-2", detail: "ASSUMPTION: soft delete over hard delete" }, { origin: "agent" }),
  ev("a2", "LOOP_ASSUMPTION", { unit: "uow-2", detail: "plain note, not an assumption" }, { origin: "agent" }),
  ev("b1", "LOOP_UNIT_BLOCKED", { unit: "uow-4", error: "expected 3 got 2", attempts: 3 }),
  ev("n1", "LOOP_UNIT_NOT_RUN", { unit: "uow-5", blockedBy: "uow-4" }),
  ev("p1", "LOOP_PUSH_REQUESTED", { requestId: "req-1", branch: "loop/a", commits: ["abc123 add login"], diffLink: "https://example.test/diff/1" }),
  ev("p2", "LOOP_PUSH_REQUESTED", { requestId: "req-2", branch: "loop/b", commits: ["def456 add logout"], diffLink: "https://example.test/diff/2" }),
  ev("p3", "LOOP_PUSH_DONE", { requestId: "req-2" }),
  ev("u1", "LOOP_BUDGET_SESSION", { costUsd: 1.5, numTurns: 20, durationMs: 600000, sessionId: "s1" }),
  ev("u2", "LOOP_BUDGET_SESSION", { costUsd: 0.25, numTurns: 5, durationMs: 120000, sessionId: "s2" }),
];

const EXTRA = { date: "2026-11-27", projectDir: "C:/proj", reportPath: "C:/proj/aidlc/loop-runs/2026-11-27/loop-report.md", fableGatesQuota: 3 };

const EXPECTED = `# Loop report 2026-11-27

## Push pendientes

- Branch \`loop/a\` (request req-1)
  - abc123 add login
  - Diff: https://example.test/diff/1
  - Approve: \`powershell -NoProfile -File scripts/loop/push-runner.ps1 -Project "C:/proj" -RequestId "req-1" -Approve\`

## Gates con NEEDS_HUMAN_REVIEW

- gate-2: approved by opus without Fable (quota spent)

## Supuestos de producto

- uow-2: ASSUMPTION: soft delete over hard delete

## Unidades bloqueadas y omitidas

- uow-4 [LOOP_UNIT_BLOCKED], attempts: 3, error: expected 3 got 2
- uow-5 [LOOP_UNIT_NOT_RUN], error: depends on uow-4

## Unidades aprobadas por Fable

- gate-1: Tests cover the new branch. Clean diff.

## Consumo

- Fable gates: 2 of 3
- USD: 1.75
- Turns: 25
- Duration: 12 min
`;

describe("report", () => {
  test("renders the six sections in order with the expected text", () => {
    expect(renderReport(buildSnapshot(EVENTS, EXTRA))).toBe(EXPECTED);
  });

  test("a push with a settled request is not pending, and only ASSUMPTION rows count", () => {
    const snap = buildSnapshot(EVENTS, EXTRA);
    expect(snap.pushes.map((p) => p.requestId)).toEqual(["req-1"]);
    expect(snap.assumptions).toHaveLength(1);
  });

  test("an empty ledger renders every section as None", () => {
    const text = renderReport(buildSnapshot([], EXTRA));
    expect(text.match(/^None\.$/gm)?.length).toBe(5);
    expect(text).toContain("- Fable gates: 0 of 3");
  });

  test("buildSnapshot is pure: it does not touch its input", () => {
    const copy = structuredClone(EVENTS);
    buildSnapshot(EVENTS, EXTRA);
    expect(EVENTS).toEqual(copy);
  });

  test("summary3 is three lines and ends with the report link", () => {
    const lines = summary3(buildSnapshot(EVENTS, EXTRA)).split("\n");
    expect(lines).toEqual([
      "Loop 2026-11-27: 1 gates approved by Fable, 1 need human review.",
      "Units blocked: 1, not run: 1. Pending pushes: 1. Assumptions: 1.",
      `Report: ${EXTRA.reportPath}`,
    ]);
  });

  test("writeReport lands in loop-runs/<date>/ and a rewrite keeps the same bytes", () => {
    const pd = createTestProject();
    projects.push(pd);
    const snap = buildSnapshot(EVENTS, { ...EXTRA, projectDir: pd });
    const path = writeReport(pd, snap);
    expect(path).toBe(reportPath(pd, "2026-11-27"));
    expect(path.replaceAll("\\", "/")).toContain("/aidlc/loop-runs/2026-11-27/loop-report.md");
    const first = readFileSync(path, "utf-8");
    expect(first).toBe(renderReport(snap));
    expect(writeReport(pd, snap)).toBe(path);
    expect(readFileSync(path, "utf-8")).toBe(first);
  });

  test("a malformed date is refused before anything is written", () => {
    const pd = createTestProject();
    projects.push(pd);
    expect(() => writeReport(pd, buildSnapshot([], { ...EXTRA, date: "../x" }))).toThrow(/Invalid loop-run date/);
  });

  test("the approve command quotes -Project and the id for PowerShell 5.1, never pwsh", () => {
    const snap = buildSnapshot(EVENTS, { ...EXTRA, projectDir: "C:\\My Projects\\app $x" });
    const text = renderReport(snap);
    expect(text).toContain('powershell -NoProfile -File scripts/loop/push-runner.ps1 -Project "C:\\My Projects\\app `$x" -RequestId "req-1" -Approve');
    expect(text).not.toContain("pwsh");
  });

  test("usage reads costUsd, numTurns and durationMs of the budget sessions", () => {
    const snap = buildSnapshot(EVENTS, EXTRA);
    expect(snap.usage).toMatchObject({ usd: 1.75, turns: 25, durationMin: 12 });
  });
});
