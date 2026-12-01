// covers: function:parseClaudeResult, function:nextSessionCaps, function:approverFor

import { describe, expect, test } from "bun:test";
import { approverFor, nextSessionCaps, parseClaudeResult } from "../../dist/claude/.claude/tools/aidlc-loop/budget.ts";
import { parseLoopConfig } from "../../dist/claude/.claude/tools/aidlc-loop/config.ts";
import type { LoopEvent } from "../../dist/claude/.claude/tools/aidlc-loop/types.ts";

const R1 = "run-1";

function cfg(budget: Record<string, number> = {}) {
  return parseLoopConfig({ protectedTests: ["tests/p.test.ts"], budget });
}

function session(id: string, costUsd: number, numTurns: number, runId = "run-1"): LoopEvent {
  return {
    v: 1, key: `budget:${id}`, kind: "LOOP_BUDGET_SESSION", at: "2026-11-27T23:00:00Z", runId, origin: "runner",
    data: { sessionId: id, costUsd, numTurns },
  };
}

function verdict(key: string, approver: string): LoopEvent {
  return {
    v: 1, key, kind: "LOOP_GATE_VERDICT", at: "2026-11-27T23:30:00Z", runId: "run-1", origin: "runner", approver, data: {},
  };
}

describe("parseClaudeResult", () => {
  test("reads cost, turns and session id", () => {
    const out = JSON.stringify({ type: "result", subtype: "success", total_cost_usd: 1.25, num_turns: 7, session_id: "s-1", result: "ok" });
    expect(parseClaudeResult(out)).toEqual({ totalCostUsd: 1.25, numTurns: 7, sessionId: "s-1" });
  });
  test("takes the result entry from an array output", () => {
    const out = JSON.stringify([{ type: "system" }, { type: "result", total_cost_usd: 0.5, num_turns: 2, session_id: "s-2" }]);
    expect(parseClaudeResult(out).sessionId).toBe("s-2");
  });
  test("unreadable output throws", () => {
    expect(() => parseClaudeResult("not json")).toThrow();
    expect(() => parseClaudeResult("")).toThrow();
    expect(() => parseClaudeResult("null")).toThrow();
    expect(() => parseClaudeResult("[]")).toThrow();
  });
  test("a missing or malformed field throws", () => {
    const base = { total_cost_usd: 1, num_turns: 3, session_id: "s" };
    for (const bad of [
      { ...base, total_cost_usd: undefined },
      { ...base, total_cost_usd: "1" },
      { ...base, total_cost_usd: -1 },
      { ...base, num_turns: 1.5 },
      { ...base, num_turns: undefined },
      { ...base, session_id: "" },
      { ...base, session_id: 5 },
    ]) {
      expect(() => parseClaudeResult(JSON.stringify(bad))).toThrow();
    }
  });
});

describe("nextSessionCaps", () => {
  test("an empty ledger grants the whole budget", () => {
    expect(nextSessionCaps(cfg({ maxBudgetUsd: 10, maxTurns: 100 }), [], R1)).toEqual({ maxBudgetUsd: 10, maxTurns: 100 });
  });
  test("sums USD and turns across sessions and grants the remainder", () => {
    const caps = nextSessionCaps(cfg({ maxBudgetUsd: 10, maxTurns: 100 }), [session("a", 3, 20), session("b", 2.5, 30)], R1);
    expect(caps).toEqual({ maxBudgetUsd: 4.5, maxTurns: 50 });
  });
  test("AC-08: reaching the USD cap stops", () => {
    expect(nextSessionCaps(cfg({ maxBudgetUsd: 5, maxTurns: 100 }), [session("a", 2, 5), session("b", 3, 5)], R1)).toEqual({ stop: true, reason: "usd" });
  });
  test("AC-08: reaching the turn cap stops", () => {
    expect(nextSessionCaps(cfg({ maxBudgetUsd: 50, maxTurns: 10 }), [session("a", 1, 4), session("b", 1, 6)], R1)).toEqual({ stop: true, reason: "turns" });
  });
  test("AC-08: relaunching recomputes the same answer, and a duplicated session counts once", () => {
    const c = cfg({ maxBudgetUsd: 5, maxTurns: 100 });
    const ledger = [session("a", 2, 5), session("a", 2, 5)];
    const first = nextSessionCaps(c, ledger, R1);
    expect(first).toEqual({ maxBudgetUsd: 3, maxTurns: 95 });
    expect(nextSessionCaps(c, [...ledger], R1)).toEqual(first);
    const exhausted = [...ledger, session("b", 3, 5)];
    expect(nextSessionCaps(c, exhausted, R1)).toEqual(nextSessionCaps(c, [...exhausted, session("b", 3, 5)], R1));
  });
  test("other kinds of events are ignored and runId narrows the sum", () => {
    const c = cfg({ maxBudgetUsd: 10, maxTurns: 100 });
    const ledger = [session("a", 4, 10, "run-1"), session("b", 4, 10, "run-2"), verdict("g1", "fable")];
    expect(nextSessionCaps(c, ledger, R1)).toEqual({ maxBudgetUsd: 6, maxTurns: 90 });
    expect(nextSessionCaps(c, ledger, "run-2")).toEqual({ maxBudgetUsd: 6, maxTurns: 90 });
  });
  test("a session without numeric spend throws (fail closed)", () => {
    const broken: LoopEvent = { ...session("a", 1, 1), data: { sessionId: "a" } };
    expect(() => nextSessionCaps(cfg(), [broken], R1)).toThrow();
  });
});

describe("approverFor", () => {
  const one = cfg({ fableGatesPerNight: 1 });

  test("AC-07: quota of 1 gives gate 1 to Fable and gates 2 and 3 to Opus with human review", () => {
    const g1 = approverFor(one, [], R1, "gate-1");
    expect(g1).toEqual({ model: "fable", approver: "fable", needsHumanReview: false });
    const ledger = [verdict("gate-1", "fable")];
    expect(approverFor(one, ledger, R1, "gate-2")).toEqual({ model: "opus", approver: "opus", needsHumanReview: true });
    ledger.push(verdict("gate-2", "opus"));
    expect(approverFor(one, ledger, R1, "gate-3")).toEqual({ model: "opus", approver: "opus", needsHumanReview: true });
  });
  test("relaunching a gate whose verdict is recorded keeps its approver", () => {
    const ledger = [verdict("gate-1", "fable"), verdict("gate-2", "opus")];
    expect(approverFor(one, ledger, R1, "gate-1").approver).toBe("fable");
    expect(approverFor(one, ledger, R1, "gate-2")).toEqual({ model: "opus", approver: "opus", needsHumanReview: true });
  });
  test("the same verdict key recorded twice uses one unit of quota", () => {
    const three = cfg({ fableGatesPerNight: 2 });
    const ledger = [verdict("gate-1", "fable"), verdict("gate-1", "fable")];
    expect(approverFor(three, ledger, R1, "gate-2").approver).toBe("fable");
  });
  test("a quota of 0 never uses Fable", () => {
    expect(approverFor(cfg({ fableGatesPerNight: 0 }), [], R1, "gate-1").approver).toBe("opus");
  });
  test("models come from the config", () => {
    const c = parseLoopConfig({ protectedTests: ["t.ts"], approver: { model: "claude-fable-x", fallbackModel: "claude-opus-x" }, budget: { fableGatesPerNight: 1 } });
    expect(approverFor(c, [], R1, "g").model).toBe("claude-fable-x");
    expect(approverFor(c, [verdict("g0", "fable")], R1, "g").model).toBe("claude-opus-x");
  });
});

describe("scoped to the run of the night", () => {
  const night1 = (key: string, approver: string): LoopEvent => ({ ...verdict(key, approver), runId: "night-1" });
  const night1Session = (id: string, usd: number, turns: number, over: Partial<LoopEvent["data"]> = {}): LoopEvent => ({
    ...session(id, usd, turns, "night-1"), data: { sessionId: id, costUsd: usd, numTurns: turns, durationMs: 1, ...over },
  });

  test("approverFor counts only the Fable verdicts of the asked run", () => {
    const one = cfg({ fableGatesPerNight: 1 });
    const ledger = [night1("gate-a", "fable"), night1("gate-b", "fable")];
    expect(approverFor(one, ledger, "night-1", "gate-c").approver).toBe("opus");
    expect(approverFor(one, ledger, "night-2", "gate-c").approver).toBe("fable");
  });
  test("a gate recorded in another run is not 'recorded' for this one", () => {
    const one = cfg({ fableGatesPerNight: 1 });
    const ledger = [night1("gate-x", "opus")];
    expect(approverFor(one, ledger, "night-2", "gate-x").approver).toBe("fable");
  });
  test("the USD and turn caps ignore the sessions of other runs", () => {
    const c = cfg({ maxBudgetUsd: 5, maxTurns: 10 });
    const ledger = [night1Session("a", 9, 50)];
    expect(nextSessionCaps(c, ledger, "night-1")).toEqual({ stop: true, reason: "usd" });
    expect(nextSessionCaps(c, ledger, "night-2")).toEqual({ maxBudgetUsd: 5, maxTurns: 10 });
  });
  test("a session of unknown cost counts as the most a gate may cost", () => {
    const c = cfg({ maxBudgetUsd: 10, maxTurns: 100, maxUsdPerGate: 4 });
    const ledger = [night1Session("", 0, 0, { sessionId: "", unknownCost: true })];
    expect(nextSessionCaps(c, ledger, "night-1")).toEqual({ maxBudgetUsd: 6, maxTurns: 100 });
    const three = [1, 2, 3].map((n) => ({ ...night1Session("", 0, 0, { sessionId: "", unknownCost: true }), key: `u${n}` }));
    expect(nextSessionCaps(c, three, "night-1")).toEqual({ stop: true, reason: "usd" });
  });
});
