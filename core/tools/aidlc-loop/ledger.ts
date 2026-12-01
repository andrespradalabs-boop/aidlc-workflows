// The Loop Mode ledger: one JSON object per line, under the record's engine
// folder. Append-only, one event per key, and every doubt refuses: a corrupt line
// is an error to the reader, never skipped; a writer inside Claude Code may leave
// only a denial.

import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { recordFileTargetOrThrow, writeRecordFileNoFollow } from "../aidlc-lib.ts";
import { readRegularFileNoFollowOrThrow, runWithOwnerStampedLock } from "../aidlc-locks.ts";
import { LOOP_RECORD_REL, insideClaudeCode, ledgerPath, loopRecordRoot } from "./paths.ts";
import { LOOP_EVENT_KINDS, type LoopEvent, type LoopOrigin } from "./types.ts";

export { ledgerPath } from "./paths.ts";

export class LedgerError extends Error {
  constructor(message: string) {
    super(`loop ledger: ${message}`);
    this.name = "LedgerError";
  }
}

const ORIGINS: readonly LoopOrigin[] = ["agent", "runner", "person"];
const LOCK_RETRIES = 100;
const LOCK_RETRY_MS = 50;

function isObj(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Throws when `value` is not a well-formed v1 event. */
export function assertLoopEvent(value: unknown): asserts value is LoopEvent {
  if (!isObj(value)) throw new LedgerError("an event must be a JSON object.");
  const known = ["v", "key", "kind", "at", "runId", "origin", "approver", "model", "data"];
  for (const name of Object.keys(value)) {
    if (!known.includes(name)) throw new LedgerError(`unknown event field "${name}".`);
  }
  if (value.v !== 1) throw new LedgerError("event version must be 1.");
  if (typeof value.key !== "string" || value.key === "") throw new LedgerError("event key must be a non-empty string.");
  if (!(LOOP_EVENT_KINDS as readonly string[]).includes(value.kind as string)) {
    throw new LedgerError(`unknown event kind "${String(value.kind)}".`);
  }
  if (typeof value.at !== "string" || Number.isNaN(Date.parse(value.at))) throw new LedgerError("event 'at' must be an ISO timestamp.");
  if (typeof value.runId !== "string" || value.runId === "") throw new LedgerError("event runId must be a non-empty string.");
  if (!(ORIGINS as readonly string[]).includes(value.origin as string)) throw new LedgerError("event origin must be agent, runner or person.");
  for (const field of ["approver", "model"] as const) {
    if (value[field] !== undefined && typeof value[field] !== "string") throw new LedgerError(`event ${field} must be a string.`);
  }
  if (!isObj(value.data)) throw new LedgerError("event data must be an object.");
}

function parseLedger(text: string): LoopEvent[] {
  if (text === "") return [];
  if (!text.endsWith("\n")) throw new LedgerError("the file does not end with a newline (a torn write).");
  const lines = text.slice(0, -1).split("\n");
  return lines.map((line, index) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new LedgerError(`line ${index + 1} is not valid JSON.`);
    }
    try {
      assertLoopEvent(parsed);
    } catch (e) {
      throw new LedgerError(`line ${index + 1} is invalid: ${(e as Error).message.replace(/^loop ledger: /, "")}`);
    }
    return parsed;
  });
}

function readLedgerText(pd: string): string {
  const path = ledgerPath(pd);
  if (!existsSync(path)) return "";
  return readRegularFileNoFollowOrThrow(path, "loop ledger").toString("utf-8");
}

/** All events in order; a missing file is an empty ledger, a corrupt line throws. */
export function readLedger(pd: string): LoopEvent[] {
  return parseLedger(readLedgerText(pd));
}

export interface AppendOptions {
  /** Who is writing. Must equal the event's origin. */
  writer: LoopOrigin;
}

/**
 * Appends `ev` unless an event with the same key is already there; returns whether it was added.
 * Inside Claude Code only a LOOP_DELEGATE_DENIED written as `agent` is allowed.
 */
export function appendOnce(pd: string, ev: LoopEvent, opts: AppendOptions): boolean {
  assertLoopEvent(ev);
  if (ev.origin !== opts.writer) throw new LedgerError(`writer "${opts.writer}" cannot record an event of origin "${ev.origin}".`);
  if (insideClaudeCode() && !(ev.kind === "LOOP_DELEGATE_DENIED" && opts.writer === "agent")) {
    throw new LedgerError(`inside Claude Code only LOOP_DELEGATE_DENIED may be recorded, not ${ev.kind}.`);
  }

  const root = loopRecordRoot(pd);
  const lockDir = recordFileTargetOrThrow(root, `${LOOP_RECORD_REL}/ledger.lock`);
  mkdirSync(dirname(lockDir), { recursive: true });
  const run = runWithOwnerStampedLock(lockDir, LOCK_RETRIES, LOCK_RETRY_MS, () => {
    const text = readLedgerText(pd);
    if (parseLedger(text).some((row) => row.key === ev.key)) return false;
    writeRecordFileNoFollow(root, `${LOOP_RECORD_REL}/ledger.jsonl`, `${text}${JSON.stringify(ev)}\n`);
    return true;
  });
  if (!run.acquired) throw new LedgerError("could not take the ledger lock.");
  return run.value;
}
