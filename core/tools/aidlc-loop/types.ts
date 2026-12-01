// Shared types of Loop Mode: the ledger events, the config, the arm record and
// the reviewer's verdict. Types only, so every other module can import it freely.

export const LOOP_EVENT_KINDS = [
  "LOOP_RUN_STARTED",
  "LOOP_RUN_ENDED",
  "LOOP_GATE_VERDICT",
  "LOOP_DELEGATE_DENIED",
  "LOOP_ASSUMPTION",
  "LOOP_UNIT_BLOCKED",
  "LOOP_UNIT_NOT_RUN",
  "LOOP_PUSH_REQUESTED",
  "LOOP_PUSH_APPROVED",
  "LOOP_PUSH_DONE",
  "LOOP_PUSH_DENIED",
  "LOOP_PUSH_DENIED_TIMEOUT",
  "LOOP_BUDGET_SESSION",
  "LOOP_BUDGET_EXHAUSTED",
  "LOOP_NOTIFY_SENT",
  "LOOP_TAMPER_DETECTED",
] as const;

export type LoopEventKind = (typeof LOOP_EVENT_KINDS)[number];

export type LoopOrigin = "agent" | "runner" | "person";

export interface LoopEvent {
  v: 1;
  /** Dedup key: one event per key in the whole ledger. */
  key: string;
  kind: LoopEventKind;
  /** ISO 8601 timestamp. */
  at: string;
  runId: string;
  origin: LoopOrigin;
  approver?: string;
  model?: string;
  data: Record<string, unknown>;
}

export interface Verdict {
  verdict: "approve" | "reject";
  reasons: string[];
  risks: string[];
}

export interface LoopConfig {
  gateEveryUoW: number;
  approver: { model: string; fallbackModel: string };
  stageAnswerer: { model: string };
  budget: {
    fableGatesPerNight: number;
    maxBudgetUsd: number;
    maxTurns: number;
    maxUsdPerGate: number;
  };
  failure: { maxRetries: number; onBlocked: "stop-intent" };
  push: {
    mode: "never" | "ask";
    timeoutMin: number;
    onTimeout: "deny";
    notify: string[];
  };
  stopHookBlockCap: number;
  window: { start: string; end: string; tz: string };
  /** Test files the units may not touch, relative to the project root. */
  protectedTests: string[];
}

export interface ArmRecord {
  v: 1;
  /** Directory name of the intent's record. */
  intent: string;
  armedAt: string;
  /** The AUTONOMY_MODE_SET in force when armed: the person's grant. */
  autonomy: { timestamp: string; messageId: string };
  configSha256: string;
  /** Protected test path to its git blob id at HEAD. */
  protectedTestDigests: Record<string, string>;
  branch: string;
  claudePath: string;
  model: string;
  /** Digest of the installed Loop Mode tools when armed (tools-digest.ts); the runner refuses to start without it. */
  loopToolsSha256?: string;
}

// The `data` of the ledger events that more than one module writes or reads. One
// shape each: producers build it, consumers read it, and a contract test ties them.

/** LOOP_BUDGET_SESSION: one `claude -p` session. `unknownCost` marks a session whose cost could not be read. */
export interface BudgetSessionData {
  costUsd: number;
  numTurns: number;
  durationMs: number;
  /** Empty when the session left no id (the event key then identifies it). */
  sessionId: string;
  unknownCost?: true;
}

/** LOOP_PUSH_REQUESTED: what the person is asked to push. `commits` are `<sha> <subject>` lines, empty when no base is known. */
export interface PushRequestedData {
  requestId: string;
  branch: string;
  headSha: string;
  commits: string[];
  /** The command that shows the diff; empty when no base is known. */
  diffLink: string;
  requestedAt: string;
  deadline: string;
}

/** LOOP_GATE_VERDICT; `approver` and `model` live on the event itself. */
export interface GateVerdictData {
  gate: string;
  verdict: "approve" | "reject";
  reasons: string[];
  checkExit: number | null;
  protectedTestsIntact: boolean;
  batch: string;
  units: string[];
  fingerprint: string;
  needsHumanReview?: true;
  risks?: string[];
  /** The one immutable commit the check, the protected-test digests and the diff were taken from (runner-written). */
  commitSha?: string;
  /** The commit the diff starts from. */
  baseSha?: string;
}
