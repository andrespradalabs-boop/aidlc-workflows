// covers: function:lotsOf, function:delegatedGate
// The delegated gate of Loop Mode: a predicate the swarm checkpoint adds to
// `human_required`. It only tightens. Without `arm.json` it allows and adds
// nothing, so the engine behaves as upstream. Once armed, a batch that closes a
// lot is allowed only when the ledger holds the reviewer's approval bound to that
// batch, its units and its fingerprint, with the project check green and the
// protected tests intact. Every doubt answers "not allowed": there is no path
// that turns an error into an allowance.
//
// A reject is TERMINAL for the run: once the ledger holds a LOOP_GATE_VERDICT reject for
// an earlier batch of the current run (or for this batch and its fingerprint), no later
// approval of another fingerprint lifts it and every later batch stays refused. That is
// deliberate: the night fails closed and the person re-arms in the morning. Intermediate
// batches of an open lot are allowed without a verdict by design (the plan gates once per
// `gateEveryUoW` units); only the batch that closes a lot needs the reviewer's approval.
//
// Contract of the verdict the runner records (LOOP_GATE_VERDICT): `approver` is
// "fable" or "opus", `model` is the model name, and `data` holds `batch`,
// `units` (names), `fingerprint`, `verdict` ("approve" | "reject"), `checkExit`
// (number) and `protectedTestsIntact` (boolean); `needsHumanReview` is optional.

import { createHash } from "node:crypto";
import { constructionCheckpointsApply, getField, resolveBoltDag } from "../aidlc-lib.ts";
import { readRegularFileNoFollowOrThrow } from "../aidlc-locks.ts";
import { autonomyGrant, readArm } from "./arm.ts";
import { parseLoopConfig } from "./config.ts";
import { readLedger } from "./ledger.ts";
import { loopConfigPath } from "./paths.ts";
import type { LoopEvent } from "./types.ts";

export interface DelegatedGate {
  allows: boolean;
  reason: string;
  /** Extra fields for the batch's GATE_APPROVED; every value is a string. */
  fields: Record<string, string>;
}

export interface GateTarget {
  batch: number;
  units: readonly string[];
  fingerprint: string;
}

const refuse = (reason: string): DelegatedGate => ({ allows: false, reason, fields: {} });

/**
 * Groups the DAG's batches into lots of whole batches (1-based batch numbers). A lot
 * closes when its units reach `every`, or at the last batch; a batch is never split.
 */
export function lotsOf(batches: readonly (readonly string[])[], every: number): number[][] {
  if (!Number.isInteger(every) || every < 1) throw new Error("the lot size must be an integer >= 1.");
  const lots: number[][] = [];
  let open: number[] = [];
  let count = 0;
  batches.forEach((units, index) => {
    open.push(index + 1);
    count += units.length;
    if (count >= every || index === batches.length - 1) {
      lots.push(open);
      open = [];
      count = 0;
    }
  });
  return lots;
}

function sameUnits(value: unknown, units: readonly string[]): boolean {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) return false;
  const given = [...(value as string[])].sort();
  const wanted = [...units].sort();
  return given.length === wanted.length && given.every((name, index) => name === wanted[index]);
}

function batchOf(ev: LoopEvent): number {
  const raw = ev.data.batch;
  const n = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  return Number.isSafeInteger(n) ? n : Number.NaN;
}

function evaluate(pd: string, state: string, target: GateTarget): DelegatedGate {
  const armed = readArm(pd);
  if (armed.state === "absent") return { allows: true, reason: "Loop Mode is not armed; the engine decides as upstream.", fields: {} };
  if (armed.state === "invalid") return refuse(`arm.json is not usable: ${armed.reason}`);
  const { arm } = armed;

  const configBytes = readRegularFileNoFollowOrThrow(loopConfigPath(pd), "loop.config.json");
  if (createHash("sha256").update(configBytes).digest("hex") !== arm.configSha256) {
    return refuse("loop.config.json changed after the intent was armed.");
  }
  const cfg = parseLoopConfig(JSON.parse(configBytes.toString("utf-8")));

  const grant = autonomyGrant(pd);
  if (grant === null || grant.timestamp !== arm.autonomy.timestamp || grant.messageId !== arm.autonomy.messageId) {
    return refuse("the autonomy grant in force is not the one recorded when the intent was armed.");
  }
  if (getField(state, "Construction Execution")?.trim() !== "swarm") return refuse("Construction Execution is not swarm.");
  if (!constructionCheckpointsApply(state)) {
    return refuse("Construction Checkpoints are not enabled for this intent; an armed night needs them so every lot is reviewed.");
  }

  const ledger = readLedger(pd);
  const runStarts = ledger.filter((ev) => ev.kind === "LOOP_RUN_STARTED");
  const currentRun = runStarts.length > 0 ? runStarts[runStarts.length - 1] : null;
  const runStart = currentRun === null ? Number.NEGATIVE_INFINITY : Date.parse(currentRun.at);
  const denied = ledger.find((ev) => ev.kind === "LOOP_DELEGATE_DENIED" && Date.parse(ev.at) >= runStart);
  if (denied) return refuse(`a delegate action was denied in this run (${denied.key}).`);

  const verdicts = ledger.filter((ev) => ev.kind === "LOOP_GATE_VERDICT");
  const bound = (ev: LoopEvent): boolean => String(batchOf(ev)) === String(target.batch) &&
    sameUnits(ev.data.units, target.units) && ev.data.fingerprint === target.fingerprint;
  for (const ev of verdicts) {
    if (ev.data.verdict === "approve") continue;
    const at = batchOf(ev);
    const here = Number.isNaN(at) || (at === target.batch && (bound(ev) || typeof ev.data.fingerprint !== "string"));
    const earlier = at < target.batch && currentRun !== null && ev.runId === currentRun.runId;
    if (here || earlier) return refuse(`the reviewer did not approve batch ${Number.isNaN(at) ? "(unreadable)" : at} (${ev.key}).`);
  }

  const dag = resolveBoltDag(pd);
  if (dag.state !== "ok") return refuse("the unit DAG cannot be read.");
  const planned = dag.batches[target.batch - 1];
  if (planned === undefined || !sameUnits(target.units, planned)) {
    return refuse(`the units of batch ${target.batch} are not the unit DAG's own for that batch.`);
  }
  const lots = lotsOf(dag.batches, cfg.gateEveryUoW);
  const lotIndex = lots.findIndex((lot) => lot.includes(target.batch));
  if (lotIndex < 0) return refuse("the batch is not in the unit DAG.");
  const lot = lots[lotIndex];
  const lotNumber = String(lotIndex + 1);
  if (lot[lot.length - 1] !== target.batch) {
    return { allows: true, reason: `batch ${target.batch} does not close lot ${lotNumber}.`, fields: { "Delegate Lot": `${lotNumber} open` } };
  }

  const found = verdicts.filter((ev) => ev.data.verdict === "approve" && bound(ev));
  const verdict = found.length > 0 ? found[found.length - 1] : null;
  if (verdict === null) return refuse(`no approving verdict is bound to batch ${target.batch}, its units and its fingerprint.`);
  if (verdict.data.checkExit !== 0) return refuse("the project check did not exit 0 for this verdict.");
  if (verdict.data.protectedTestsIntact !== true) return refuse("the protected tests are not intact for this verdict.");
  const approver = verdict.approver;
  if ((approver !== "fable" && approver !== "opus") || typeof verdict.model !== "string" || verdict.model === "") {
    return refuse("the verdict names no valid approver and model.");
  }
  return {
    allows: true,
    reason: `batch ${target.batch} closes lot ${lotNumber}; ${approver} approved it.`,
    fields: {
      "Delegate Approver": approver,
      "Delegate Model": verdict.model,
      "Delegate Verdict": verdict.key,
      "Delegate Lot": lotNumber,
      "Loop Run": verdict.runId,
      ...(approver === "opus" || verdict.data.needsHumanReview === true ? { "Needs Human Review": "true" } : {}),
    },
  };
}

/** Whether Loop Mode lets the engine approve this batch without a person. Never throws; any error is a refusal. */
export function delegatedGate(pd: string, state: string, target: GateTarget): DelegatedGate {
  try {
    return evaluate(pd, state, target);
  } catch (e) {
    return refuse(`Loop Mode could not decide: ${(e as Error).message}`);
  }
}
