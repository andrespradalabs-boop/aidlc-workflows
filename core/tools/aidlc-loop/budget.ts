// covers: function:parseClaudeResult, function:nextSessionCaps, function:approverFor
// Budget and approver quota of Loop Mode. Pure over the ledger events it is
// handed, so relaunching a night recomputes the same answer: spend is summed by
// session id and gates are counted by their ledger key, never twice. Every count
// is scoped to the `runId` of the night it is asked for: the ledger of an intent
// outlives a night, and an earlier night's sessions and verdicts are not this one's.

import type { BudgetSessionData, LoopConfig, LoopEvent } from "./types.ts";

export interface ClaudeResult {
  totalCostUsd: number;
  numTurns: number;
  sessionId: string;
}

export type SessionCaps = { maxBudgetUsd: number; maxTurns: number } | { stop: true; reason: "usd" | "turns" };

export interface ApproverChoice {
  model: string;
  approver: "fable" | "opus";
  needsHumanReview: boolean;
}

/** Reads the JSON that `claude -p --output-format json` prints; anything unreadable throws, so the runner stops. */
export function parseClaudeResult(stdout: string): ClaudeResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error("claude result is not valid JSON.");
  }
  if (Array.isArray(parsed)) {
    parsed = [...parsed]
      .reverse()
      .find((item) => typeof item === "object" && item !== null && (item as { type?: unknown }).type === "result");
  }
  if (typeof parsed !== "object" || parsed === null) throw new Error("claude result is not a JSON object.");
  const obj = parsed as Record<string, unknown>;
  const cost = obj.total_cost_usd;
  const turns = obj.num_turns;
  const session = obj.session_id;
  if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) throw new Error("claude result has no valid total_cost_usd.");
  if (typeof turns !== "number" || !Number.isInteger(turns) || turns < 0) throw new Error("claude result has no valid num_turns.");
  if (typeof session !== "string" || session === "") throw new Error("claude result has no session_id.");
  return { totalCostUsd: cost, numTurns: turns, sessionId: session };
}

/**
 * Spend of one run. A session whose cost is unknown (`unknownCost`) counts as the most
 * a gate may cost, so a reviewer that died silently never makes the night look cheaper.
 */
function spent(ledger: readonly LoopEvent[], runId: string, unknownCostUsd: number): { usd: number; turns: number } {
  const sessions = new Map<string, { usd: number; turns: number }>();
  for (const ev of ledger) {
    if (ev.kind !== "LOOP_BUDGET_SESSION" || ev.runId !== runId) continue;
    const d = ev.data as Partial<BudgetSessionData>;
    const turns = d.numTurns;
    if (typeof d.costUsd !== "number" || !Number.isFinite(d.costUsd) || typeof turns !== "number" || !Number.isFinite(turns)) {
      throw new Error(`budget session "${ev.key}" has no numeric costUsd/numTurns.`);
    }
    const usd = d.unknownCost === true ? Math.max(d.costUsd, unknownCostUsd) : d.costUsd;
    const id = typeof d.sessionId === "string" && d.sessionId !== "" ? d.sessionId : ev.key;
    sessions.set(id, { usd, turns });
  }
  let usd = 0;
  let turns = 0;
  for (const item of sessions.values()) {
    usd += item.usd;
    turns += item.turns;
  }
  return { usd, turns };
}

/** What the next `claude -p` session of run `runId` may spend, or why the run must stop. USD is checked first. */
export function nextSessionCaps(cfg: LoopConfig, ledger: readonly LoopEvent[], runId: string): SessionCaps {
  const used = spent(ledger, runId, cfg.budget.maxUsdPerGate);
  if (used.usd >= cfg.budget.maxBudgetUsd) return { stop: true, reason: "usd" };
  if (used.turns >= cfg.budget.maxTurns) return { stop: true, reason: "turns" };
  return {
    maxBudgetUsd: Math.round((cfg.budget.maxBudgetUsd - used.usd) * 1e6) / 1e6,
    maxTurns: cfg.budget.maxTurns - used.turns,
  };
}

/**
 * Who reviews the next gate: Fable while the night's quota lasts, then Opus with a human-review flag.
 * The quota counts only the verdicts of `runId`, the night asked about; `runId` is required
 * (the caller owns the run id, there is no guessing it from the ledger). `gateKey` is the ledger key of that gate's verdict; once it is recorded the same approver is returned,
 * so a relaunch does not move a gate onto another approver.
 */
export function approverFor(cfg: LoopConfig, ledger: readonly LoopEvent[], runId: string, gateKey?: string): ApproverChoice {
  const verdicts = new Map<string, LoopEvent>();
  for (const ev of ledger) {
    if (ev.kind === "LOOP_GATE_VERDICT" && ev.runId === runId && !verdicts.has(ev.key)) verdicts.set(ev.key, ev);
  }
  const choose = (approver: "fable" | "opus"): ApproverChoice => ({
    model: approver === "fable" ? cfg.approver.model : cfg.approver.fallbackModel,
    approver,
    needsHumanReview: approver === "opus",
  });
  const recorded = gateKey === undefined ? undefined : verdicts.get(gateKey);
  if (recorded) return choose(recorded.approver === "fable" ? "fable" : "opus");
  let fableUsed = 0;
  for (const ev of verdicts.values()) if (ev.approver === "fable") fableUsed += 1;
  return choose(fableUsed < cfg.budget.fableGatesPerNight ? "fable" : "opus");
}
