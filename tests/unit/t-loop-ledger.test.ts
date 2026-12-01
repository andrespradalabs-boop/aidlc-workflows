// covers: function:appendOnce, function:readLedger, function:ledgerPath, function:assertLoopEvent

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { relative } from "node:path";
import { appendOnce, assertLoopEvent, ledgerPath, readLedger } from "../../dist/claude/.claude/tools/aidlc-loop/ledger.ts";
import type { LoopEvent } from "../../dist/claude/.claude/tools/aidlc-loop/types.ts";
import { cleanupTestProject, createTestProject, seededRecordDir, seededStateFile } from "../harness/fixtures.ts";

const projects: string[] = [];
let savedClaudeCode: string | undefined;
beforeEach(() => {
  savedClaudeCode = process.env.CLAUDECODE;
  delete process.env.CLAUDECODE;
});
afterEach(() => {
  if (savedClaudeCode === undefined) delete process.env.CLAUDECODE;
  else process.env.CLAUDECODE = savedClaudeCode;
  while (projects.length) cleanupTestProject(projects.pop());
});

function project(): string {
  const pd = createTestProject();
  projects.push(pd);
  // The record counts as the active intent's once it holds a state file.
  writeFileSync(seededStateFile(pd), "# AI-DLC State Tracking\n\n## Project Information\n- **Scope**: feature\n");
  return pd;
}

function event(key: string, extra: Partial<LoopEvent> = {}): LoopEvent {
  return {
    v: 1, key, kind: "LOOP_RUN_STARTED", at: "2026-11-27T23:00:00.000Z", runId: "run-1", origin: "runner", data: {}, ...extra,
  };
}

describe("ledger", () => {
  test("lives under the record's engine loop folder", () => {
    const pd = project();
    const rel = relative(seededRecordDir(pd), ledgerPath(pd)).replaceAll("\\", "/");
    expect(rel).toBe(".aidlc-engine/loop/ledger.jsonl");
  });

  test("an absent ledger reads as empty and appends are read back in order", () => {
    const pd = project();
    expect(readLedger(pd)).toEqual([]);
    expect(appendOnce(pd, event("a"), { writer: "runner" })).toBe(true);
    expect(appendOnce(pd, event("b", { kind: "LOOP_RUN_ENDED" }), { writer: "runner" })).toBe(true);
    expect(readLedger(pd).map((row) => row.key)).toEqual(["a", "b"]);
  });

  test("a second append with the same key changes nothing", () => {
    const pd = project();
    expect(appendOnce(pd, event("dup"), { writer: "runner" })).toBe(true);
    const before = readFileSync(ledgerPath(pd), "utf-8");
    expect(appendOnce(pd, event("dup", { data: { other: 1 } }), { writer: "runner" })).toBe(false);
    expect(readFileSync(ledgerPath(pd), "utf-8")).toBe(before);
  });

  test("a corrupt line makes the reader and the writer throw", () => {
    const pd = project();
    appendOnce(pd, event("a"), { writer: "runner" });
    appendFileSync(ledgerPath(pd), "{not json}\n");
    expect(() => readLedger(pd)).toThrow(/line 2 is not valid JSON/);
    expect(() => appendOnce(pd, event("b"), { writer: "runner" })).toThrow(/line 2/);
  });

  test("a torn last line (no newline) and a malformed event both throw", () => {
    const pd = project();
    appendOnce(pd, event("a"), { writer: "runner" });
    appendFileSync(ledgerPath(pd), JSON.stringify(event("b")));
    expect(() => readLedger(pd)).toThrow(/newline/);
    writeFileSync(ledgerPath(pd), `${JSON.stringify({ ...event("a"), kind: "NOPE" })}\n`);
    expect(() => readLedger(pd)).toThrow(/unknown event kind/);
  });

  test("inside Claude Code a verdict is refused and nothing is written", () => {
    const pd = project();
    process.env.CLAUDECODE = "1";
    expect(() => appendOnce(pd, event("v", { kind: "LOOP_GATE_VERDICT", origin: "agent" }), { writer: "agent" }))
      .toThrow(/only LOOP_DELEGATE_DENIED/);
    expect(() => appendOnce(pd, event("r"), { writer: "runner" })).toThrow(/only LOOP_DELEGATE_DENIED/);
    expect(existsSync(ledgerPath(pd))).toBe(false);
  });

  test("inside Claude Code a denial written as agent is the one thing allowed", () => {
    const pd = project();
    process.env.CLAUDECODE = "1";
    const denied = event("d", { kind: "LOOP_DELEGATE_DENIED", origin: "agent" });
    expect(appendOnce(pd, denied, { writer: "agent" })).toBe(true);
    expect(() => appendOnce(pd, event("d2", { kind: "LOOP_DELEGATE_DENIED", origin: "runner" }), { writer: "runner" }))
      .toThrow(/only LOOP_DELEGATE_DENIED/);
    delete process.env.CLAUDECODE;
    expect(readLedger(pd).map((row) => row.key)).toEqual(["d"]);
  });

  test("the writer must match the event's origin", () => {
    const pd = project();
    expect(() => appendOnce(pd, event("x", { origin: "person" }), { writer: "runner" })).toThrow(/origin/);
  });

  test("assertLoopEvent refuses unknown fields and bad shapes", () => {
    expect(() => assertLoopEvent({ ...event("a"), extra: 1 })).toThrow(/unknown event field/);
    expect(() => assertLoopEvent({ ...event("a"), v: 2 })).toThrow(/version/);
    expect(() => assertLoopEvent({ ...event("a"), key: "" })).toThrow(/key/);
    expect(() => assertLoopEvent({ ...event("a"), at: "yesterday" })).toThrow(/ISO/);
    expect(() => assertLoopEvent({ ...event("a"), data: [] })).toThrow(/data/);
  });
});
