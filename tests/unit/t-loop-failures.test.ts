// covers: function:dependentsOf, function:failuresInBatch, function:blockedAndNotRun

import { describe, expect, test } from "bun:test";
import { blockedAndNotRun, dependentsOf, failuresInBatch } from "../../dist/claude/.claude/tools/aidlc-loop/failures.ts";

const edge = (name: string, ...depends_on: string[]) => ({ name, depends_on });

// a -> (b, c) -> d
const DIAMOND = [edge("a"), edge("b", "a"), edge("c", "a"), edge("d", "b", "c")];
const CHAIN = [edge("a"), edge("b", "a"), edge("c", "b"), edge("d", "c")];
const INDEPENDENT = [edge("a"), edge("b"), edge("c")];

describe("dependentsOf", () => {
  test("diamond: the root reaches every other unit once", () => {
    expect(dependentsOf(DIAMOND, "a")).toEqual(["b", "c", "d"]);
  });
  test("diamond: one branch reaches the join but not its sibling", () => {
    expect(dependentsOf(DIAMOND, "b")).toEqual(["d"]);
  });
  test("a leaf has no dependents", () => {
    expect(dependentsOf(DIAMOND, "d")).toEqual([]);
  });
  test("chain: transitive, not just direct", () => {
    expect(dependentsOf(CHAIN, "b")).toEqual(["c", "d"]);
  });
  test("independent nodes have none", () => {
    expect(dependentsOf(INDEPENDENT, "a")).toEqual([]);
  });
  test("a cycle terminates and never lists the unit itself", () => {
    const cyclic = [edge("a", "c"), edge("b", "a"), edge("c", "b")];
    expect(dependentsOf(cyclic, "a")).toEqual(["b", "c"]);
  });
  test("an unknown unit has no dependents", () => {
    expect(dependentsOf(DIAMOND, "ghost")).toEqual([]);
  });
});

describe("blockedAndNotRun", () => {
  test("diamond: failing one branch stops the join, not the sibling", () => {
    expect(blockedAndNotRun(DIAMOND, ["b"], ["a", "c"])).toEqual({ blocked: ["b"], notRun: ["d"] });
  });
  test("chain: the failure stops the whole tail", () => {
    expect(blockedAndNotRun(CHAIN, ["b"], ["a"])).toEqual({ blocked: ["b"], notRun: ["c", "d"] });
  });
  test("independent units: only the failed one is blocked, landed ones are untouched", () => {
    expect(blockedAndNotRun(INDEPENDENT, ["b"], ["a", "c"])).toEqual({ blocked: ["b"], notRun: [] });
  });
  test("a dependent that already landed is not reclassified", () => {
    expect(blockedAndNotRun(CHAIN, ["a"], ["b"])).toEqual({ blocked: ["a"], notRun: ["c", "d"] });
  });
  test("two failures: blocked units never also appear as not run", () => {
    expect(blockedAndNotRun(CHAIN, ["b", "c"], ["a"])).toEqual({ blocked: ["b", "c"], notRun: ["d"] });
  });
  test("a cycle terminates", () => {
    const cyclic = [edge("a", "b"), edge("b", "a"), edge("c", "b")];
    expect(blockedAndNotRun(cyclic, ["a"], [])).toEqual({ blocked: ["a"], notRun: ["b", "c"] });
  });
  test("a failed unit missing from the DAG is blocked and stops nothing", () => {
    expect(blockedAndNotRun(DIAMOND, ["ghost"], ["a"])).toEqual({ blocked: ["ghost"], notRun: [] });
  });
  test("no failures, nothing blocked", () => {
    expect(blockedAndNotRun(DIAMOND, [], [])).toEqual({ blocked: [], notRun: [] });
  });
});

function row(event: string, timestamp: string, fields: Record<string, string>) {
  const lines = Object.entries(fields).map(([k, v]) => `**${k}**: ${v}`);
  return { block: `## ${event}\n**Timestamp**: ${timestamp}\n${lines.join("\n")}\n`, event, pos: 0, shard: "audit.md", shardIndex: 0, timestamp };
}

describe("failuresInBatch", () => {
  const T0 = "2026-11-27T23:00:00Z";
  const rows = [
    row("SWARM_UNIT_FAILED", "2026-11-27T23:10:00Z", { "Batch number": "2", "Unit name": "u-b", Reason: "red" }),
    row("SWARM_BATON_RETURNED", "2026-11-27T23:10:01Z", { "Batch number": "2", "Unit name": "u-b", Reason: "red" }),
    row("SWARM_UNIT_FAILED", "2026-11-27T23:11:00Z", { "Batch number": "2", "Unit name": "u-a", Reason: "red" }),
    row("SWARM_UNIT_FAILED", "2026-11-27T23:12:00Z", { "Batch number": "3", "Unit name": "u-z", Reason: "red" }),
    row("SWARM_UNIT_FAILED", "2026-11-27T20:00:00Z", { "Batch number": "2", "Unit name": "u-old", Reason: "red" }),
    row("SWARM_COMPLETED", "2026-11-27T23:12:00Z", { "Batch number": "2", "Converged count": "1", "Failed count": "2" }),
    row("UNIT_COMPLETED", "2026-11-27T23:12:00Z", { "Batch number": "2", "Unit name": "u-c" }),
  ];

  test("collects distinct failed units of that batch since the cutoff, sorted", () => {
    expect(failuresInBatch(rows, "2", T0)).toEqual({ units: ["u-a", "u-b"], failedCount: 2 });
  });
  test("another batch is kept apart", () => {
    expect(failuresInBatch(rows, "3", T0).units).toEqual(["u-z"]);
  });
  test("rows older than the cutoff are ignored", () => {
    expect(failuresInBatch(rows, "2", "2026-11-27T23:10:30Z").units).toEqual(["u-a"]);
  });
  test("SWARM_COMPLETED alone reports an unnamed failure through the count", () => {
    const only = [row("SWARM_COMPLETED", "2026-11-27T23:12:00Z", { "Batch number": "1", "Converged count": "0", "Failed count": "1" })];
    expect(failuresInBatch(only, "1", T0)).toEqual({ units: [], failedCount: 1 });
  });
  test("a clean batch has no failures", () => {
    const clean = [row("SWARM_COMPLETED", "2026-11-27T23:12:00Z", { "Batch number": "1", "Converged count": "3", "Failed count": "0" })];
    expect(failuresInBatch(clean, "1", T0)).toEqual({ units: [], failedCount: 0 });
  });
});
