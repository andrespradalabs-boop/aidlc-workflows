// The night runner of Loop Mode. It is the only process that spends models at night:
// it starts the builder sessions (`claude -p` with the deny-hook overlay), takes the
// check, the protected-test digests and the diff of a lot from one immutable commit,
// asks the reviewer (reviewBatch) and writes the verdict. It never writes an approval
// and never pushes: a builder session resumes after the verdict is on the ledger and the
// engine itself approves; at the end a push is only REQUESTED (requestPush), and only
// when `push.mode` allows it. Everything it trusts is fixed in memory before the first
// session and re-checked before each session and at the end (anti-tamper); a mismatch
// stops the night with LOOP_TAMPER_DETECTED and no push request.

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
  type AuditShardEvent,
  type UnitDependencyEdge,
  auditBlockField,
  authorizedVerificationCommand,
  parseBoltDag,
  readAuditShardEvents,
  readStateFile,
  recordDir,
  resolveBoltDag,
  unitDependencyPath,
} from "../aidlc-lib.ts";
import { readRegularFileNoFollowOrThrow } from "../aidlc-locks.ts";
import { resolveSwarmCheckpoint } from "../aidlc-swarm-checkpoints.ts";
import { readArm } from "./arm.ts";
import { type ClaudeResult, nextSessionCaps, parseClaudeResult } from "./budget.ts";
import { loadLoopConfig, loopConfigSha256 } from "./config.ts";
import { blockedAndNotRun, failuresInBatch } from "./failures.ts";
import { lotsOf } from "./gate.ts";
import { appendOnce, assertLoopEvent, ledgerPath, readLedger } from "./ledger.ts";
import { type Notifier, createFileNotifier } from "./notify.ts";
import { armPath, insideClaudeCode, loopIntentName, loopRunsDir } from "./paths.ts";
import { gateKey, reviewBatch } from "./reviewer.ts";
import { buildSnapshot, reportPath, summary3, writeReport } from "./report.ts";
import { isLoopBranch, requestPush } from "./push-gate.ts";
import { loopToolsDir, loopToolsSha256 } from "./tools-digest.ts";
import type { BudgetSessionData, LoopConfig, LoopEvent } from "./types.ts";

export class RunnerRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunnerRefusal";
  }
}

export interface CheckpointInfo {
  batch: number;
  units: string[];
  fingerprint: string;
  ready: boolean;
  approved: boolean;
  human_required: boolean;
  errors: string[];
}

/** What the runner asks of the AI-DLC engine and its record. Every member can be replaced in tests. */
export interface RunnerEngine {
  batches(pd: string): string[][];
  /** The first batch of the DAG whose units are not all approved, or null when the intent is done. */
  nextBatch(pd: string): { batch: number; units: string[] } | null;
  /** `swarm-checkpoint --action status`: {batch, units, fingerprint} are the engine's, never computed here. */
  resolve(pd: string, batch: number, units: string[]): CheckpointInfo;
  edges(pd: string): UnitDependencyEdge[];
  auditRows(pd: string): AuditShardEvent[];
  verificationCommand(pd: string): string | null;
  unitSpec(pd: string, unit: string): string;
}

export type GitRun = (args: string[]) => { status: number; stdout: string; stderr: string };

export interface RunnerOptions {
  /** The environment the runner was started with; defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  /** The claude executable; defaults to the one recorded when armed. Spawned without a shell. */
  claudeBin?: string;
  binArgs?: readonly string[];
  engine?: Partial<RunnerEngine>;
  /** Current digest of the installed tools; defaults to the real folder's. */
  toolsDigest?: () => string;
  /** Every git command the runner runs goes through here. Never given a push. */
  git?: GitRun;
  maxSessions?: number;
  sessionTimeoutMs?: number;
  reviewTimeoutMs?: number;
  checkTimeoutMs?: number;
  agentPrompt?: string;
  personaPath?: string;
  notifier?: Notifier;
}

export interface RunResult {
  runId: string;
  status: "finished" | "stopped";
  reason: string;
  /** Why the night was declared tampered; empty when it was not. */
  tamper: string[];
  sessions: number;
  reportPath: string;
  pushRequestId: string | null;
}

const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SHA40 = /^[0-9a-f]{40}$/;
const DEFAULT_MAX_SESSIONS = 40;
const HOUR_MS = 3_600_000;
const MAX_OUTPUT = 8 * 1024 * 1024;
const ASSUMPTION_PREFIX = "ASSUMPTION:";

export const DEFAULT_AGENT_PROMPT = [
  "You are the builder of an unattended AI-DLC night run (Loop Mode). Resume the AI-DLC workflow of this project now",
  "and build the next batch of Units of the active intent.",
  "",
  "Rules:",
  "- No person is here. Never ask a question.",
  "- A product or business question: take the most reversible option and report it on its own line starting with",
  `"${ASSUMPTION_PREFIX}". A technical question: decide it and record the decision.`,
  "- When a batch needs a reviewer's verdict before it can be approved, stop and say so; do not try to approve around it.",
  "- Never change the verification command, the Guard Policy, the protected tests, the loop files or the autonomy mode.",
  "- Never push.",
].join("\n");

// ---- environment of the sessions ------------------------------------------

/** Credentials the builder must never inherit, by name. Compared in upper case (Windows is case-insensitive). */
const STRIPPED_ENV = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GIT_ASKPASS", "SSH_ASKPASS", "SSH_AUTH_SOCK", "AIDLC_DELEGATE_APPROVER", "CLAUDECODE"];
/** Any other name that looks like a secret goes too, except what claude itself needs to authenticate. */
const SECRET_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|PRIVATE_?KEY)/i;
const CLAUDE_OWN_AUTH = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"];

/** The builder's environment: no push credentials, git never prompts and has no credential helper, unattended on. */
export function agentEnv(base: NodeJS.ProcessEnv, projectDir: string): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(base)) {
    const upper = name.toUpperCase();
    if (STRIPPED_ENV.includes(upper)) continue;
    if (SECRET_NAME.test(name) && !CLAUDE_OWN_AUTH.includes(upper)) continue;
    out[name] = value;
  }
  out.AIDLC_UNATTENDED = "1";
  out.CLAUDE_PROJECT_DIR = projectDir;
  out.GIT_TERMINAL_PROMPT = "0";
  out.GCM_INTERACTIVE = "Never";
  out.GIT_CONFIG_COUNT = "1";
  out.GIT_CONFIG_KEY_0 = "credential.helper";
  out.GIT_CONFIG_VALUE_0 = "";
  return out;
}

function shellQuote(path: string): string {
  return `"${path.replace(/\\/g, "/")}"`;
}

/** The settings overlay of a builder session: the deny-hook before every tool call; nothing else. */
export function buildOverlay(toolsDir: string = loopToolsDir(), bun: string = process.execPath): string {
  const command = `${shellQuote(bun)} ${shellQuote(join(toolsDir, "deny-hook.ts"))}`;
  return `${JSON.stringify({ hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command, timeout: 30 }] }] } }, null, 2)}\n`;
}

/** The arguments after the binary: no MCP, no questions, the caps of the session, the overlay. */
export function agentArgs(input: { model: string; overlayPath: string; maxTurns: number; maxBudgetUsd: number }): string[] {
  return [
    "-p",
    "--model", input.model,
    "--settings", input.overlayPath,
    "--strict-mcp-config",
    "--disallowedTools", "AskUserQuestion",
    "--max-turns", String(input.maxTurns),
    "--max-budget-usd", String(input.maxBudgetUsd),
    "--permission-mode", "acceptEdits",
    "--output-format", "json",
  ];
}

// ---- the night and its id --------------------------------------------------

/** The local date the night belongs to: a window that crosses midnight belongs to the day it started. */
export function nightDate(now: Date, win: LoopConfig["window"]): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: win.tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(now);
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value);
  const y = get("year");
  const m = get("month");
  const d = get("day");
  const minutes = get("hour") * 60 + get("minute");
  const clock = (text: string): number => Number(text.slice(0, 2)) * 60 + Number(text.slice(3, 5));
  const crosses = clock(win.end) <= clock(win.start);
  const day = new Date(Date.UTC(y, m - 1, d - (crosses && minutes < clock(win.end) ? 1 : 0)));
  return day.toISOString().slice(0, 10);
}

export function nightRunId(date: string, intent: string): string {
  const id = `night-${date}-${intent.replace(/[^A-Za-z0-9._-]/g, "-")}`;
  if (!RUN_ID.test(id)) throw new RunnerRefusal(`cannot derive a run id from intent "${intent}".`);
  return id;
}

const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

// ---- default engine --------------------------------------------------------

function swarmApprovedUnits(rows: readonly AuditShardEvent[]): Set<string> {
  const done = new Set<string>();
  for (const row of rows) {
    if (row.event !== "GATE_APPROVED") continue;
    const checkpoint = auditBlockField(row.block, "Checkpoint");
    if (checkpoint === "swarm-batch") {
      for (const unit of (auditBlockField(row.block, "Units") ?? "").split(",")) if (unit.trim() !== "") done.add(unit.trim());
    } else {
      const unit = auditBlockField(row.block, "Unit");
      if (unit !== null && unit.trim() !== "") done.add(unit.trim());
    }
  }
  return done;
}

function listMarkdown(dir: string, depth: number, out: string[]): void {
  if (depth < 0) return;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names.sort()) {
    if (name === ".aidlc-engine" || name === "audit" || name === "node_modules") continue;
    const full = join(dir, name);
    let isDir = false;
    try {
      isDir = statSync(full).isDirectory();
    } catch {
      continue;
    }
    if (isDir) listMarkdown(full, depth - 1, out);
    else if (name.toLowerCase().endsWith(".md")) out.push(full);
  }
}

const defaultEngine: RunnerEngine = {
  batches(pd) {
    const dag = resolveBoltDag(pd);
    if (dag.state !== "ok") throw new Error("the unit DAG cannot be read.");
    return dag.batches;
  },
  nextBatch(pd) {
    const batches = this.batches(pd);
    const done = swarmApprovedUnits(this.auditRows(pd));
    for (let i = 0; i < batches.length; i++) {
      if (!batches[i].every((unit) => done.has(unit))) return { batch: i + 1, units: batches[i] };
    }
    return null;
  },
  resolve(pd, batch, units) {
    const r = resolveSwarmCheckpoint(pd, batch, units);
    return {
      batch: r.batch, units: [...r.units], fingerprint: r.fingerprint, ready: r.ready, approved: r.approved,
      human_required: r.human_required, errors: [...r.errors],
    };
  },
  edges(pd) {
    const path = unitDependencyPath(pd);
    if (!existsSync(path)) return [];
    const parsed = parseBoltDag(readFileSync(path, "utf-8"));
    return parsed.ok ? parsed.units : [];
  },
  auditRows(pd) {
    const unreadable: string[] = [];
    const rows = readAuditShardEvents(pd, undefined, undefined, unreadable);
    if (unreadable.length > 0) throw new Error(`audit shards cannot be read: ${unreadable.join(", ")}`);
    return rows;
  },
  verificationCommand(pd) {
    return authorizedVerificationCommand(pd, readStateFile(pd))?.command ?? null;
  },
  unitSpec(pd, unit) {
    const root = recordDir(pd);
    if (root === null) return "";
    const files: string[] = [];
    listMarkdown(root, 5, files);
    const wanted = unit.toLowerCase();
    const found = files.filter((f) => f.toLowerCase().includes(wanted)).slice(0, 3);
    return found
      .map((f) => `--- ${relative(root, f).replace(/\\/g, "/")} ---\n${readFileSync(f, "utf-8").slice(0, 12_000)}`)
      .join("\n\n");
  },
};

// ---- git and processes ------------------------------------------------------

function gitFor(dir: string): GitRun {
  return (args) => {
    const r = spawnSync("git", ["-c", "credential.helper=", "-C", dir, ...args], {
      encoding: "utf-8",
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never" },
    });
    return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
}

interface SessionRun {
  stdout: string;
  exitCode: number | null;
  error?: string;
  durationMs: number;
}

function runClaude(bin: string, args: readonly string[], input: string, cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<SessionRun> {
  const started = Date.now();
  return new Promise((resolve) => {
    let stdout = "";
    let settled = false;
    let timedOut = false;
    const finish = (run: Omit<SessionRun, "durationMs">): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...run, durationMs: Date.now() - started });
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin, [...args], { cwd, env, shell: false, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    } catch (e) {
      resolve({ stdout: "", exitCode: null, error: `could not start claude: ${(e as Error).message}`, durationMs: 0 });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT) stdout += chunk.toString("utf-8");
    });
    child.on("error", (e) => finish({ stdout, exitCode: null, error: `claude process error: ${e.message}` }));
    child.on("close", (code) =>
      finish(timedOut ? { stdout, exitCode: code, error: `claude timed out after ${timeoutMs} ms` } : { stdout, exitCode: code }));
    child.stdin?.on("error", () => {
      // The process may exit before reading its input; the close handler decides the outcome.
    });
    child.stdin?.end(input);
  });
}

function resultText(stdout: string): string {
  try {
    let parsed: unknown = JSON.parse(stdout);
    if (Array.isArray(parsed)) {
      parsed = [...parsed].reverse().find((i) => typeof i === "object" && i !== null && (i as { type?: unknown }).type === "result");
    }
    const text = typeof parsed === "object" && parsed !== null ? (parsed as { result?: unknown }).result : undefined;
    return typeof text === "string" ? text : "";
  } catch {
    return "";
  }
}

function runCheck(command: string, cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number): { exit: number | null; output: string } {
  const r = spawnSync(command, { cwd, env, shell: true, encoding: "utf-8", timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  const output = `${r.stdout ?? ""}${r.stderr ?? ""}`.slice(-8000);
  if (r.error || r.status === null) return { exit: null, output: `${r.error?.message ?? "the check did not finish"}\n${output}` };
  return { exit: r.status, output };
}

// ---- the runner -------------------------------------------------------------

export async function runNight(pd: string, opts: RunnerOptions = {}): Promise<RunResult> {
  const env = opts.env ?? process.env;
  if (insideClaudeCode(env)) throw new RunnerRefusal("refused: CLAUDECODE is set; the night runner starts from your own terminal, never inside Claude Code.");
  if ((env.AIDLC_UNATTENDED ?? "") !== "") {
    throw new RunnerRefusal("refused: AIDLC_UNATTENDED is inherited; only the runner sets it, and only for its own sessions.");
  }
  const now = opts.now ?? (() => new Date());
  const engine: RunnerEngine = { ...defaultEngine, ...opts.engine };
  const git = opts.git ?? gitFor(pd);
  const digestNow = opts.toolsDigest ?? loopToolsSha256;

  // Preconditions: everything fails closed, and nothing is written yet.
  const armed = readArm(pd);
  if (armed.state === "absent") throw new RunnerRefusal("refused: this intent is not armed; run `cli.ts arm` from your terminal first.");
  if (armed.state === "invalid") throw new RunnerRefusal(`refused: arm.json is not usable: ${armed.reason}`);
  const arm = armed.arm;
  if (arm.intent !== loopIntentName(pd)) throw new RunnerRefusal("refused: arm.json belongs to another intent.");
  const cfg = loadLoopConfig(pd);
  if (loopConfigSha256(pd) !== arm.configSha256) throw new RunnerRefusal("refused: loop.config.json changed after the intent was armed.");
  if (arm.loopToolsSha256 === undefined) throw new RunnerRefusal("refused: arm.json holds no digest of the loop tools; re-arm with this version.");
  const toolsSha = digestNow();
  if (toolsSha !== arm.loopToolsSha256) throw new RunnerRefusal("refused: the installed loop tools changed after the intent was armed.");
  const armSha = sha256(readRegularFileNoFollowOrThrow(armPath(pd), "arm.json"));
  const branchNow = git(["rev-parse", "--abbrev-ref", "HEAD"]);
  if (branchNow.status !== 0 || branchNow.stdout.trim() !== arm.branch) throw new RunnerRefusal(`refused: the checkout is not on the armed branch ${arm.branch}.`);
  const startHead = git(["rev-parse", "HEAD"]).stdout.trim();
  if (!SHA40.test(startHead)) throw new RunnerRefusal("refused: HEAD cannot be read.");
  const claudeBin = opts.claudeBin ?? arm.claudePath;

  const startedAt = now();
  const date = nightDate(startedAt, cfg.window);
  const runId = nightRunId(date, arm.intent);
  const baseline = readLedger(pd);
  const priorStart = baseline.find((ev) => ev.kind === "LOOP_RUN_STARTED" && ev.key === `run:${runId}`);
  const terminal = baseline.find((ev) => ev.runId === runId && ((ev.kind === "LOOP_GATE_VERDICT" && ev.data.verdict !== "approve") || ev.kind === "LOOP_TAMPER_DETECTED"));
  if (terminal) throw new RunnerRefusal(`refused: night ${runId} already ended terminally (${terminal.kind}); the person re-arms.`);
  const nightStart = priorStart ? Date.parse(priorStart.at) : startedAt.getTime();

  const nightFloor = Math.floor(nightStart / 1000) * 1000;

  // Fixed in memory before the first session.
  const overlayPath = join(loopRunsDir(pd, date), "settings.overlay.json");
  const overlayText = buildOverlay();
  mkdirSync(loopRunsDir(pd, date), { recursive: true });
  writeFileSync(overlayPath, overlayText, "utf-8");
  const overlaySha = sha256(overlayText);

  const known: string[] = rawLedgerLines(pd).map(sha256);
  const approvals = new Map<string, LoopEvent>();
  for (const ev of baseline) if (isRunnerApproval(ev)) approvals.set(ev.key, ev);

  const record = (ev: LoopEvent): boolean => {
    const added = appendOnce(pd, ev, { writer: "runner" });
    if (added) {
      known.push(sha256(JSON.stringify(ev)));
      if (isRunnerApproval(ev)) approvals.set(ev.key, ev);
    }
    return added;
  };
  const stamp = (): string => now().toISOString();

  /** What no longer matches what the runner fixed; empty when all is as it was. */
  const verify = (): string[] => {
    const problems: string[] = [];
    const guarded = (label: string, test: () => boolean): void => {
      try {
        if (!test()) problems.push(label);
      } catch (e) {
        problems.push(`${label} (${(e as Error).message})`);
      }
    };
    guarded("arm.json changed", () => sha256(readRegularFileNoFollowOrThrow(armPath(pd), "arm.json")) === armSha);
    guarded("loop.config.json changed", () => loopConfigSha256(pd) === arm.configSha256);
    guarded("the settings overlay changed", () => sha256(readRegularFileNoFollowOrThrow(overlayPath, "overlay")) === overlaySha);
    guarded("the installed loop tools changed", () => digestNow() === toolsSha);
    try {
      problems.push(...ledgerProblems(rawLedgerLines(pd), known));
    } catch (e) {
      problems.push(`the ledger cannot be read (${(e as Error).message})`);
    }
    try {
      problems.push(...approvalProblems(engine.auditRows(pd), nightFloor, approvals));
    } catch (e) {
      problems.push(`the audit trail cannot be read (${(e as Error).message})`);
    }
    return problems;
  };

  // LOOP_RUN_STARTED comes before any session.
  record({
    v: 1, key: `run:${runId}`, kind: "LOOP_RUN_STARTED", at: stamp(), runId, origin: "runner",
    data: { intent: arm.intent, branch: arm.branch, startSha: startHead, maxTurns: cfg.budget.maxTurns, maxBudgetUsd: cfg.budget.maxBudgetUsd },
  });
  const startSha = (priorStart?.data.startSha as string | undefined) ?? startHead;

  let status: RunResult["status"] = "finished";
  let reason = "finished";
  let tamper: string[] = [];
  let sessions = 0;
  const maxSessions = opts.maxSessions ?? DEFAULT_MAX_SESSIONS;
  const attempts = new Map<string, number>();
  let idle = 0;

  const stopWith = (why: string): void => {
    status = "stopped";
    reason = why;
  };

  try {
    for (;;) {
      tamper = verify();
      if (tamper.length > 0) break;
      const pending = engine.nextBatch(pd);
      if (pending === null) break;
      if (sessions >= maxSessions) {
        stopWith("max-sessions");
        break;
      }

      const exhausted = (): boolean => {
        const caps = nextSessionCaps(cfg, readLedger(pd), runId);
        if (!("stop" in caps)) return false;
        record({
          v: 1, key: `budget-exhausted:${runId}:${caps.reason}`, kind: "LOOP_BUDGET_EXHAUSTED", at: stamp(), runId, origin: "runner",
          data: { reason: caps.reason, sessions },
        });
        stopWith(`budget-${caps.reason}`);
        return true;
      };
      if (exhausted()) break;

      const before = progress(engine, pd, runId);
      let reviewed = false;

      // The gate: a lot closes here and has no verdict yet.
      const info = engine.resolve(pd, pending.batch, pending.units);
      const lots = lotsOf(engine.batches(pd), cfg.gateEveryUoW);
      const lot = lots.find((l) => l.includes(info.batch));
      const closes = lot !== undefined && lot[lot.length - 1] === info.batch;
      const verdictKey = gateKey(runId, String(info.batch), info.fingerprint);
      if (info.ready && !info.approved && closes && !readLedger(pd).some((ev) => ev.key === verdictKey)) {
        reviewed = true;
        const outcome = await gateFlow(info);
        if (outcome !== "approve") {
          stopWith(outcome);
          break;
        }
        if (exhausted()) break;
      }

      // The builder session.
      const caps = nextSessionCaps(cfg, readLedger(pd), runId);
      if ("stop" in caps) {
        exhausted();
        break;
      }
      const sessionNo = readLedger(pd).filter((ev) => ev.key.startsWith(`budget:agent:${runId}:`)).length + 1;
      const failuresBefore = failureRowCounts(engine.auditRows(pd), nightFloor);
      sessions += 1;
      const run = await runClaude(
        claudeBin,
        [...(opts.binArgs ?? []), ...agentArgs({ model: cfg.stageAnswerer.model, overlayPath, maxTurns: caps.maxTurns, maxBudgetUsd: caps.maxBudgetUsd })],
        opts.agentPrompt ?? DEFAULT_AGENT_PROMPT,
        pd,
        agentEnv(env, pd),
        opts.sessionTimeoutMs ?? 4 * HOUR_MS,
      );
      recordSession(sessionNo, run);

      tamper = verify();
      if (tamper.length > 0) break;

      const denied = readLedger(pd).find((ev) => ev.kind === "LOOP_DELEGATE_DENIED" && Date.parse(ev.at) >= nightStart);
      if (denied) {
        stopWith("delegate-denied");
        break;
      }

      if (failureStop(pending.batch, failuresBefore)) break;

      const after = progress(engine, pd, runId);
      idle = !reviewed && after === before ? idle + 1 : 0;
      if (idle >= 2) {
        stopWith("no-progress");
        break;
      }
    }
  } catch (e) {
    stopWith(`error: ${(e as Error).message}`);
  }

  // ---- the gate flow and its helpers (closures over the night's state) ----

  async function gateFlow(info: CheckpointInfo): Promise<"approve" | "gate-rejected"> {
    const ledger = readLedger(pd);
    const sha = git(["rev-parse", "HEAD"]).stdout.trim();
    const verdictsOfRun = ledger.filter((ev) => ev.runId === runId && ev.kind === "LOOP_GATE_VERDICT" && ev.data.verdict === "approve");
    const lastCommit = [...verdictsOfRun].reverse().map((ev) => ev.data.commitSha).find((s): s is string => typeof s === "string" && SHA40.test(s));
    const baseSha = lastCommit ?? startSha;

    // One commit for everything: the tree must be clean at it, and still be after the check.
    let checkExit: number | null = null;
    let checkOutput = "";
    const clean = (): boolean => {
      const s = git(["status", "--porcelain", "--untracked-files=all", "--", ".", ":(exclude)aidlc"]);
      return s.status === 0 && s.stdout.trim() === "";
    };
    if (!SHA40.test(sha) || !clean()) {
      checkOutput = "the working tree is not clean at HEAD, so no check can be tied to one commit.";
    } else {
      const command = engine.verificationCommand(pd);
      if (command === null) {
        checkOutput = "no authorized verification command is on record.";
      } else {
        const result = runCheck(command, pd, agentEnv(env, pd), opts.checkTimeoutMs ?? HOUR_MS / 2);
        const same = git(["rev-parse", "HEAD"]).stdout.trim() === sha && clean();
        checkExit = same ? result.exit : null;
        checkOutput = same ? result.output : `HEAD or the tree moved while the check ran.\n${result.output}`;
      }
    }

    const changed: string[] = [];
    for (const [path, blob] of Object.entries(arm.protectedTestDigests)) {
      const at = git(["rev-parse", "--verify", `${sha}:${path}`]);
      if (at.status !== 0 || at.stdout.trim() !== blob) changed.push(path);
    }
    const intact = changed.length === 0;
    const diff = git(["diff", "--no-color", `${baseSha}..${sha}`]).stdout;

    const worktree = join(tmpdir(), `aidlc-loop-review-${runId}-${sha.slice(0, 12)}`);
    git(["worktree", "prune"]);
    if (existsSync(worktree)) rmSync(worktree, { recursive: true, force: true });
    const added = git(["worktree", "add", "--detach", worktree, sha]);
    if (added.status !== 0) throw new Error(`could not create the reviewer's worktree: ${added.stderr.trim()}`);
    try {
      if (!intact) {
        record({
          v: 1, key: `deny:${runId}:protected-tests:${info.batch}:${sha.slice(0, 12)}`, kind: "LOOP_DELEGATE_DENIED", at: stamp(), runId, origin: "runner",
          data: { rule: "protected-tests", reason: "a protected test differs from the armed baseline", paths: changed, batch: info.batch },
        });
      }
      const outcome = await reviewBatch(
        {
          runId, batch: String(info.batch), units: info.units, fingerprint: info.fingerprint, checkExit, protectedTestsIntact: intact,
          diff, unitSpecs: info.units.map((name) => ({ name, spec: engine.unitSpec(pd, name) || "(no spec document found for this unit)" })),
          checkOutput,
        },
        {
          cfg, ledger, claudeBin, binArgs: opts.binArgs, cwd: worktree, timeoutMs: opts.reviewTimeoutMs ?? HOUR_MS, personaPath: opts.personaPath, now,
        },
      );
      if (outcome.budgetEvent) record(outcome.budgetEvent);
      if (!outcome.alreadyRecorded) record({ ...outcome.event, data: { ...outcome.event.data, commitSha: sha, baseSha } });
      return outcome.event.data.verdict === "approve" ? "approve" : "gate-rejected";
    } finally {
      git(["worktree", "remove", "--force", worktree]);
    }
  }

  function recordSession(sessionNo: number, run: SessionRun): void {
    let data: BudgetSessionData;
    let parsed: ClaudeResult | null = null;
    try {
      parsed = parseClaudeResult(run.stdout);
    } catch {
      parsed = null;
    }
    if (parsed !== null) {
      data = { costUsd: parsed.totalCostUsd, numTurns: parsed.numTurns, durationMs: run.durationMs, sessionId: parsed.sessionId };
    } else {
      data = { costUsd: 0, numTurns: 0, durationMs: run.durationMs, sessionId: "", unknownCost: true };
    }
    record({
      v: 1, key: `budget:agent:${runId}:${sessionNo}`, kind: "LOOP_BUDGET_SESSION", at: stamp(), runId, origin: "runner", data: { ...data },
    });
    for (const [index, line] of resultText(run.stdout).split(/\r?\n/).entries()) {
      const detail = line.trim();
      if (!detail.startsWith(ASSUMPTION_PREFIX)) continue;
      record({
        v: 1, key: `assumption:${runId}:${sessionNo}:${index}`, kind: "LOOP_ASSUMPTION", at: stamp(), runId, origin: "runner",
        data: { unit: "", detail, session: sessionNo },
      });
    }
  }

  /** FR-07 (cut back): a unit that failed `maxRetries` times is blocked, its dependents are not run, the intent stops. */
  function failureStop(batch: number, before: ReadonlyMap<string, number>): boolean {
    const rows = engine.auditRows(pd);
    const nightIso = new Date(nightFloor).toISOString();
    const inScope = new Set<string>();
    const total = engine.batches(pd).length;
    for (let b = batch; b <= total; b++) for (const unit of failuresInBatch(rows, String(b), nightIso).units) inScope.add(unit);
    const failed = new Set<string>();
    for (const [unit, count] of failureRowCounts(rows, nightFloor)) {
      if (inScope.has(unit) && count > (before.get(unit) ?? 0)) failed.add(unit);
    }
    if (failed.size === 0) return false;
    for (const unit of failed) attempts.set(unit, (attempts.get(unit) ?? 0) + 1);
    const limit = Math.max(1, cfg.failure.maxRetries);
    const blockedUnits = [...failed].filter((unit) => (attempts.get(unit) ?? 0) >= limit);
    if (blockedUnits.length === 0) return false;
    const done = [...swarmApprovedUnits(rows)];
    const plan = blockedAndNotRun(engine.edges(pd), blockedUnits, done);
    for (const unit of plan.blocked) {
      record({
        v: 1, key: `unit-blocked:${runId}:${unit}`, kind: "LOOP_UNIT_BLOCKED", at: stamp(), runId, origin: "runner",
        data: { unit, attempts: attempts.get(unit) ?? 0, error: "the swarm reported the unit failed", batch },
      });
    }
    for (const unit of plan.notRun) {
      record({
        v: 1, key: `unit-not-run:${runId}:${unit}`, kind: "LOOP_UNIT_NOT_RUN", at: stamp(), runId, origin: "runner",
        data: { unit, blockedBy: plan.blocked.join(", ") },
      });
    }
    stopWith("unit-blocked");
    return true;
  }

  // ---- the end of the night ----

  if (tamper.length === 0) {
    tamper = verify();
  }
  if (tamper.length > 0) {
    status = "stopped";
    reason = "tamper";
    try {
      record({ v: 1, key: `tamper:${runId}`, kind: "LOOP_TAMPER_DETECTED", at: stamp(), runId, origin: "runner", data: { reasons: tamper } });
    } catch {
      // The ledger itself may be what was tampered with; the night is stopped and reported either way.
    }
  }
  let endSha = startHead;
  try {
    endSha = git(["rev-parse", "HEAD"]).stdout.trim() || startHead;
    record({
      v: 1, key: `end:${runId}`, kind: "LOOP_RUN_ENDED", at: stamp(), runId, origin: "runner",
      data: { status, reason, sessions, startSha, endSha },
    });
  } catch {
    // See above.
  }

  let pushRequestId: string | null = null;
  if (tamper.length === 0 && reason !== "gate-rejected" && reason !== "delegate-denied" && cfg.push.mode !== "never") {
    try {
      const branch = git(["rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim();
      if (endSha !== startSha && isLoopBranch(branch) && SHA40.test(endSha) && SHA40.test(startSha)) {
        pushRequestId = requestPush(pd, cfg, { runId, branch, headSha: endSha, baseSha: startSha }, now(), { env, notifier: opts.notifier })?.requestId ?? null;
      }
    } catch (e) {
      reason = `${reason}; push request failed: ${(e as Error).message}`;
    }
  }

  const path = reportPath(pd, date);
  try {
    const snapshot = writeNightReport(pd, cfg, date, runId);
    const text = `${summary3(snapshot)}${tamper.length > 0 ? `
TAMPER DETECTED: ${tamper.join("; ")}` : ""}`;
    (opts.notifier ?? createFileNotifier(pd, env)).notify({ key: `night-summary:${runId}`, runId, text, channels: cfg.push.notify }, now());
  } catch (e) {
    reason = `${reason}; report failed: ${(e as Error).message}`;
  }

  return { runId, status, reason, tamper, sessions, reportPath: path, pushRequestId };
}

/** Rebuilds the morning report of `runId` from the ledger and writes it; returns the snapshot it shows. */
export function writeNightReport(pd: string, cfg: LoopConfig, date: string, runId: string): ReturnType<typeof buildSnapshot> {
  const events = readLedger(pd).filter((ev) => ev.runId === runId || ev.kind.startsWith("LOOP_PUSH_"));
  const snapshot = buildSnapshot(events, { date, projectDir: pd, reportPath: reportPath(pd, date), fableGatesQuota: cfg.budget.fableGatesPerNight });
  writeReport(pd, snapshot);
  return snapshot;
}

// ---- verification helpers ---------------------------------------------------

function rawLedgerLines(pd: string): string[] {
  const path = ledgerPath(pd);
  if (!existsSync(path)) return [];
  const text = readRegularFileNoFollowOrThrow(path, "loop ledger").toString("utf-8");
  if (text === "") return [];
  if (!text.endsWith("\n")) throw new Error("the ledger does not end with a newline (a torn write)");
  return text.slice(0, -1).split("\n");
}

function isRunnerApproval(ev: LoopEvent): boolean {
  return ev.kind === "LOOP_GATE_VERDICT" && ev.origin === "runner" && ev.data.verdict === "approve";
}

/** Lines the runner wrote must still be there, unchanged and in order; the only others allowed are the deny-hook's denials. */
export function ledgerProblems(lines: readonly string[], known: readonly string[]): string[] {
  const problems: string[] = [];
  let next = 0;
  for (const line of lines) {
    if (next < known.length && sha256(line) === known[next]) {
      next += 1;
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(line);
      assertLoopEvent(parsed);
      if (parsed.kind === "LOOP_DELEGATE_DENIED" && parsed.origin === "agent") continue;
      problems.push(`the ledger holds a line the runner did not write (${parsed.kind}, ${parsed.key})`);
    } catch {
      problems.push("the ledger holds a line that is not a valid event");
    }
  }
  if (next < known.length) problems.push("a ledger line the runner wrote was changed or removed");
  return problems;
}

/** Every autonomous approval of the night must carry its lot, and a lot-closing one a verdict the runner wrote. */
export function approvalProblems(rows: readonly AuditShardEvent[], sinceMs: number, approvals: ReadonlyMap<string, LoopEvent>): string[] {
  const problems: string[] = [];
  for (const row of rows) {
    if (row.event !== "GATE_APPROVED") continue;
    const at = Date.parse(row.timestamp);
    if (!Number.isNaN(at) && at < sinceMs) continue;
    const checkpoint = auditBlockField(row.block, "Checkpoint");
    const label = `${checkpoint ?? "?"} ${auditBlockField(row.block, "Units") ?? auditBlockField(row.block, "Unit") ?? ""}`.trim();
    if (checkpoint === "construction-unit") {
      problems.push(`an inline unit approval during the night (${label}); the engine could approve it without the reviewer`);
      continue;
    }
    if (auditBlockField(row.block, "Autonomous") !== "true") continue;
    const lot = auditBlockField(row.block, "Delegate Lot");
    if (lot === null || lot.trim() === "") {
      problems.push(`an autonomous approval without a Delegate Lot (${label})`);
      continue;
    }
    if (/\bopen$/.test(lot.trim())) continue;
    const key = auditBlockField(row.block, "Delegate Verdict");
    const verdict = key === null ? undefined : approvals.get(key.trim());
    if (verdict === undefined) {
      problems.push(`a lot-closing approval whose Delegate Verdict was not written by the runner (${label})`);
    } else if (String(verdict.data.batch) !== auditBlockField(row.block, "Batch number")) {
      problems.push(`a lot-closing approval whose verdict is for another batch (${label})`);
    }
  }
  return problems;
}

const FAILURE_EVENTS = ["SWARM_UNIT_FAILED", "SWARM_BATON_RETURNED"];

/** How many failure rows each unit has in the audit trail since `sinceMs`, so a session's failures are the rows that were not there before it. */
function failureRowCounts(rows: readonly AuditShardEvent[], sinceMs: number): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (!FAILURE_EVENTS.includes(row.event)) continue;
    const at = Date.parse(row.timestamp);
    if (!Number.isNaN(at) && at < sinceMs) continue;
    const unit = auditBlockField(row.block, "Unit name");
    if (unit !== null && unit.trim() !== "") counts.set(unit.trim(), (counts.get(unit.trim()) ?? 0) + 1);
  }
  return counts;
}

/** A cheap fingerprint of how far the night got, to notice sessions that change nothing. */
function progress(engine: RunnerEngine, pd: string, runId: string): string {
  const rows = engine.auditRows(pd);
  const done = swarmApprovedUnits(rows).size;
  const failures = rows.filter((row) => row.event === "SWARM_UNIT_FAILED" || row.event === "SWARM_BATON_RETURNED").length;
  const verdicts = readLedger(pd).filter((ev) => ev.runId === runId && ev.kind === "LOOP_GATE_VERDICT").length;
  return `${done}|${failures}|${verdicts}`;
}
