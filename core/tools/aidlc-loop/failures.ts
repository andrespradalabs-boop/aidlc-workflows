// covers: function:dependentsOf, function:failuresInBatch, function:blockedAndNotRun
// Failure policy of Loop Mode (MVP): a failed unit is blocked, its transitive
// dependents are not run, and the independent units that already landed stay
// untouched. Pure: it reads the DAG edges and audit rows it is handed.

import { type AuditShardEvent, type UnitDependencyEdge, auditBlockField } from "../aidlc-lib.ts";

const FAILURE_EVENTS: readonly string[] = ["SWARM_UNIT_FAILED", "SWARM_BATON_RETURNED"];

export interface BatchFailures {
  /** Unit names the swarm reported as failed in the batch, sorted. */
  units: string[];
  /** Failures the batch reported, named or not (SWARM_COMPLETED only carries a count). */
  failedCount: number;
}

export interface BlockedAndNotRun {
  blocked: string[];
  notRun: string[];
}

/** Every unit that depends on `unit`, directly or through others; `unit` itself is never included. */
export function dependentsOf(edges: readonly UnitDependencyEdge[], unit: string): string[] {
  const children = new Map<string, string[]>();
  for (const edge of edges) {
    for (const parent of edge.depends_on) {
      const list = children.get(parent);
      if (list) list.push(edge.name);
      else children.set(parent, [edge.name]);
    }
  }
  const seen = new Set<string>([unit]);
  const found = new Set<string>();
  const queue = [unit];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    for (const child of children.get(current) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      found.add(child);
      queue.push(child);
    }
  }
  return [...found].sort();
}

/** Failures the audit rows report for `batch` at or after `sinceIso`; a row with an unreadable timestamp counts as inside the window. */
export function failuresInBatch(rows: readonly AuditShardEvent[], batch: string, sinceIso: string): BatchFailures {
  const since = Date.parse(sinceIso);
  const units = new Set<string>();
  let reported = 0;
  for (const row of rows) {
    const isFailure = FAILURE_EVENTS.includes(row.event);
    if (!isFailure && row.event !== "SWARM_COMPLETED") continue;
    if (auditBlockField(row.block, "Batch number") !== batch) continue;
    const at = Date.parse(row.timestamp);
    if (!Number.isNaN(since) && !Number.isNaN(at) && at < since) continue;
    if (isFailure) {
      const unit = auditBlockField(row.block, "Unit name");
      if (unit) units.add(unit);
    } else {
      const count = Number(auditBlockField(row.block, "Failed count"));
      if (Number.isInteger(count) && count > reported) reported = count;
    }
  }
  return { units: [...units].sort(), failedCount: Math.max(units.size, reported) };
}

/**
 * A failed unit is blocked; its transitive dependents that did not finish are not run.
 * Units already done are never reclassified, and a failed unit absent from the DAG is
 * still blocked (it has no dependents to stop).
 */
export function blockedAndNotRun(
  edges: readonly UnitDependencyEdge[],
  failed: readonly string[],
  done: readonly string[],
): BlockedAndNotRun {
  const blocked = [...new Set(failed)].sort();
  const notRun = new Set<string>();
  for (const unit of blocked) {
    for (const dependent of dependentsOf(edges, unit)) notRun.add(dependent);
  }
  for (const unit of [...blocked, ...done]) notRun.delete(unit);
  return { blocked, notRun: [...notRun].sort() };
}
