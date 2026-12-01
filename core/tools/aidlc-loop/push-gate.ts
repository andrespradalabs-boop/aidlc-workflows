// The push gate of Loop Mode. The agent never pushes: it asks, the person answers
// with their own tool (scripts/loop/push-runner.ps1), and a push happens only on a
// matching, in-time, clean "approve". Every doubt resolves to no push: no answer
// by the deadline is a timeout, an answer for another commit is a denial, and a
// branch with an open assumption, a human-review flag or a rejected gate needs an
// explicit override. Only `loop/*` branches, never force, never tags.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readRegularFileNoFollowOrThrow } from "../aidlc-locks.ts";
import { appendOnce, readLedger } from "./ledger.ts";
import { createFileNotifier, type Notifier } from "./notify.ts";
import { insideClaudeCode, responsesDir } from "./paths.ts";
import type { LoopConfig, LoopEvent, LoopEventKind, PushRequestedData } from "./types.ts";

export class PushGateError extends Error {
  constructor(message: string) {
    super(`loop push gate: ${message}`);
    this.name = "PushGateError";
  }
}

export type PushAction = "push" | "deny" | "timeout" | "wait";

/** What an explicit override of the person may lift. A person's "deny" is never overridable. */
export const PUSH_OVERRIDES = ["assumption", "needs_human_review", "gate_rejected"] as const;
export type PushOverride = (typeof PUSH_OVERRIDES)[number];

export interface PushRequest {
  v: 1;
  /** `<runId>:<branch>:<headSha12>`. */
  requestId: string;
  runId: string;
  branch: string;
  headSha: string;
  requestedAt: string;
  deadline: string;
}

export interface PushResponse {
  v: 1;
  requestId: string;
  decision: "approve" | "deny";
  headSha: string;
  respondedAt: string;
  by: "person";
  override: PushOverride[];
}

/** The facts the gate weighs against an answer, read at decision time. */
export interface PushContext {
  /** The branch's tip right now. */
  currentHeadSha: string;
  assumption: boolean;
  needsHumanReview: boolean;
  gateRejected: boolean;
}

const BRANCH = /^loop\/[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const SHA40 = /^[0-9a-f]{40}$/;
const REMOTE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** True for a plain `loop/...` branch name that git would accept and that cannot smuggle an option or a refspec. */
export function isLoopBranch(branch: string): boolean {
  if (!BRANCH.test(branch)) return false;
  if (branch.includes("..") || branch.includes("//") || branch.endsWith("/") || branch.endsWith(".") || branch.endsWith(".lock")) return false;
  return !branch.split("/").some((part) => part === "" || part.startsWith(".") || part.endsWith(".lock"));
}

function assertLoopBranch(branch: string): void {
  if (!isLoopBranch(branch)) throw new PushGateError(`"${branch}" is not a loop/* branch: only those can be pushed.`);
}

export function createRequest(input: { runId: string; branch: string; headSha: string; now: Date; timeoutMin: number }): PushRequest {
  assertLoopBranch(input.branch);
  if (!RUN_ID.test(input.runId)) throw new PushGateError("runId must be a plain token (letters, digits, . _ -).");
  if (!SHA40.test(input.headSha)) throw new PushGateError("headSha must be 40 lowercase hex characters.");
  if (!Number.isFinite(input.timeoutMin) || input.timeoutMin <= 0) throw new PushGateError("timeoutMin must be > 0.");
  return {
    v: 1,
    requestId: `${input.runId}:${input.branch}:${input.headSha.slice(0, 12)}`,
    runId: input.runId,
    branch: input.branch,
    headSha: input.headSha,
    requestedAt: input.now.toISOString(),
    deadline: new Date(input.now.getTime() + input.timeoutMin * 60_000).toISOString(),
  };
}

function isObj(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Strict parse of the person's answer; any deviation throws. Accepts the JSON text or the parsed value. */
export function parseResponse(json: unknown): PushResponse {
  let value = json;
  if (typeof json === "string") {
    try {
      value = JSON.parse(json);
    } catch {
      throw new PushGateError("the response is not valid JSON.");
    }
  }
  if (!isObj(value)) throw new PushGateError("the response must be a JSON object.");
  const known = ["v", "requestId", "decision", "headSha", "respondedAt", "by", "override"];
  for (const name of Object.keys(value)) {
    if (!known.includes(name)) throw new PushGateError(`unknown response field "${name}".`);
  }
  if (value.v !== 1) throw new PushGateError("response version must be 1.");
  if (typeof value.requestId !== "string" || value.requestId === "") throw new PushGateError("requestId must be a non-empty string.");
  if (value.decision !== "approve" && value.decision !== "deny") throw new PushGateError('decision must be "approve" or "deny".');
  if (typeof value.headSha !== "string" || !SHA40.test(value.headSha)) throw new PushGateError("headSha must be 40 lowercase hex characters.");
  if (typeof value.respondedAt !== "string" || Number.isNaN(Date.parse(value.respondedAt))) throw new PushGateError("respondedAt must be an ISO timestamp.");
  if (value.by !== "person") throw new PushGateError('"by" must be "person".');
  if (!Array.isArray(value.override)) throw new PushGateError("override must be an array.");
  for (const item of value.override) {
    if (!(PUSH_OVERRIDES as readonly unknown[]).includes(item)) throw new PushGateError(`unknown override "${String(item)}".`);
  }
  return {
    v: 1,
    requestId: value.requestId,
    decision: value.decision,
    headSha: value.headSha,
    respondedAt: value.respondedAt,
    by: "person",
    override: [...new Set(value.override as PushOverride[])],
  };
}

export interface PushDecision {
  action: PushAction;
  reason: string;
}

/** The decision with its reason. Fail-closed: only a fully matching, clean approval yields "push". */
export function decide(req: PushRequest, resp: PushResponse | null, now: Date, ctx: PushContext): PushDecision {
  if (!isLoopBranch(req.branch)) return { action: "deny", reason: "branch is not loop/*" };
  if (ctx.currentHeadSha !== req.headSha) return { action: "deny", reason: "the branch moved after the request" };
  const deadline = Date.parse(req.deadline);
  if (Number.isNaN(deadline)) return { action: "deny", reason: "the request has no valid deadline" };
  if (resp === null) {
    return now.getTime() >= deadline ? { action: "timeout", reason: "no answer by the deadline" } : { action: "wait", reason: "waiting for the person" };
  }
  if (resp.requestId !== req.requestId) return { action: "deny", reason: "the answer is for another request" };
  if (resp.headSha !== ctx.currentHeadSha) return { action: "deny", reason: "the answer is for another commit" };
  if (resp.decision === "deny") return { action: "deny", reason: "the person denied" };
  if (Date.parse(resp.respondedAt) > deadline) return { action: "timeout", reason: "the answer came after the deadline" };
  const blockers: Array<[boolean, PushOverride, string]> = [
    [ctx.assumption, "assumption", "an ASSUMPTION is open"],
    [ctx.needsHumanReview, "needs_human_review", "NEEDS_HUMAN_REVIEW is set"],
    [ctx.gateRejected, "gate_rejected", "a gate was rejected"],
  ];
  for (const [active, name, why] of blockers) {
    if (active && !resp.override.includes(name)) return { action: "deny", reason: `${why} and the person did not override it` };
  }
  return { action: "push", reason: "approved by the person" };
}

export function evaluate(req: PushRequest, resp: PushResponse | null, now: Date, ctx: PushContext): PushAction {
  return decide(req, resp, now, ctx).action;
}

// ---- files and ledger ------------------------------------------------------

function safeName(requestId: string): string {
  return requestId.replace(/[^A-Za-z0-9._-]/g, "_");
}

export function requestFilePath(pd: string, requestId: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(responsesDir(pd, env), `${safeName(requestId)}.request.json`);
}

export function responseFilePath(pd: string, requestId: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(responsesDir(pd, env), `${safeName(requestId)}.response.json`);
}

function keyOf(prefix: string, req: { branch: string; headSha: string }): string {
  return `${prefix}:${req.branch}:${req.headSha}`;
}

function event(req: PushRequest, kind: LoopEventKind, key: string, now: Date, data: Record<string, unknown>): LoopEvent {
  return { v: 1, key, kind, at: now.toISOString(), runId: req.runId, origin: "runner", data: { requestId: req.requestId, branch: req.branch, headSha: req.headSha, ...data } };
}

function has(pd: string, key: string): boolean {
  return readLedger(pd).some((row) => row.key === key);
}

/**
 * Opens a push request: nothing at `push.mode: never`; otherwise the request is
 * recorded once (a rerun gets the original deadline back), written where the
 * person's tool reads it, and the person is notified once.
 */
export function requestPush(
  pd: string,
  config: LoopConfig,
  input: { runId: string; branch: string; headSha: string; /** The commit the branch started from; its range to headSha lists the commits. */ baseSha?: string },
  now: Date,
  opts: { env?: NodeJS.ProcessEnv; notifier?: Notifier; git?: GitRunner } = {},
): PushRequest | null {
  if (config.push.mode === "never") return null;
  const fresh = createRequest({ runId: input.runId, branch: input.branch, headSha: input.headSha, now, timeoutMin: config.push.timeoutMin });
  if (input.baseSha !== undefined && !SHA40.test(input.baseSha)) throw new PushGateError("baseSha must be 40 lowercase hex characters.");
  const key = keyOf("push-req", fresh);
  const prior = readLedger(pd).find((row) => row.key === key);
  const req = prior ? requestFromEvent(prior) : fresh;
  if (!prior) {
    const { commits, diffLink } = rangeInfo(input.baseSha, req.headSha, opts.git ?? gitRunnerFor(pd));
    const data: Pick<PushRequestedData, "requestedAt" | "deadline" | "commits" | "diffLink"> = { requestedAt: req.requestedAt, deadline: req.deadline, commits, diffLink };
    appendOnce(pd, event(req, "LOOP_PUSH_REQUESTED", key, now, data), { writer: "runner" });
  }
  const env = opts.env ?? process.env;
  mkdirSync(responsesDir(pd, env), { recursive: true });
  const file = requestFilePath(pd, req.requestId, env);
  if (!existsSync(file)) writeFileSync(file, `${JSON.stringify(req, null, 2)}\n`);
  const notifier = opts.notifier ?? createFileNotifier(pd, env);
  notifier.notify(
    { key: keyOf("push-notify", req), runId: req.runId, channels: config.push.notify, text: `Push ${req.branch} @ ${req.headSha.slice(0, 12)} awaits your answer until ${req.deadline}. Request ${req.requestId}.` },
    now,
  );
  return req;
}

const MAX_COMMITS = 50;
const LINE_BREAK = /\r?\n/;

/** The `<sha> <subject>` lines of base..head and the command that shows its diff; empty without a base or when git fails. */
function rangeInfo(base: string | undefined, head: string, git: GitRunner): { commits: string[]; diffLink: string } {
  if (base === undefined) return { commits: [], diffLink: "" };
  const log = git(["log", "--no-color", "--format=%h %s", `--max-count=${MAX_COMMITS}`, `${base}..${head}`]);
  const commits = log.status === 0 ? log.stdout.split(LINE_BREAK).map((line) => line.trim()).filter((line) => line !== "") : [];
  return { commits, diffLink: `git diff ${base.slice(0, 12)}..${head.slice(0, 12)}` };
}

function requestFromEvent(row: LoopEvent): PushRequest {
  const d = row.data;
  const strings = ["requestId", "branch", "headSha", "requestedAt", "deadline"] as const;
  for (const name of strings) if (typeof d[name] !== "string") throw new PushGateError(`the recorded request lacks "${name}".`);
  const requestId = d.requestId as string;
  return { v: 1, requestId, runId: row.runId, branch: d.branch as string, headSha: d.headSha as string, requestedAt: d.requestedAt as string, deadline: d.deadline as string };
}

/** Reads the request the agent side left for the person; null when none. */
export function readRequest(pd: string, requestId: string, env: NodeJS.ProcessEnv = process.env): PushRequest | null {
  const file = requestFilePath(pd, requestId, env);
  if (!existsSync(file)) return null;
  const v = JSON.parse(readRegularFileNoFollowOrThrow(file, "push request").toString("utf-8")) as unknown;
  if (!isObj(v) || v.requestId !== requestId) throw new PushGateError("the request file does not match its id.");
  const req = v as unknown as PushRequest;
  createRequest({ runId: req.runId, branch: req.branch, headSha: req.headSha, now: new Date(req.requestedAt), timeoutMin: 1 });
  if (typeof req.deadline !== "string") throw new PushGateError("the request file has no deadline.");
  return req;
}

export interface PushCheck extends PushDecision {
  requestId: string;
  branch: string;
  headSha: string;
  responsePath: string;
  /** True once the push was recorded as done: nothing is left to do. */
  done: boolean;
}

/**
 * Reads the person's answer and decides, recording the outcome once. Outcomes are
 * sticky: after a recorded timeout or denial a later answer changes nothing.
 * An answer that cannot be read counts as a denial.
 */
export function checkPush(pd: string, req: PushRequest, ctx: PushContext, now: Date, env: NodeJS.ProcessEnv = process.env): PushCheck {
  const responsePath = responseFilePath(pd, req.requestId, env);
  const base = { requestId: req.requestId, branch: req.branch, headSha: req.headSha, responsePath };
  const done = has(pd, keyOf("push-done", req));
  if (done) return { ...base, action: "push", reason: "already pushed", done: true };
  if (has(pd, keyOf("push-timeout", req))) return { ...base, action: "timeout", reason: "timeout already recorded", done: false };
  if (has(pd, keyOf("push-denied", req))) return { ...base, action: "deny", reason: "denial already recorded", done: false };

  let resp: PushResponse | null = null;
  let unreadable: string | null = null;
  if (existsSync(responsePath)) {
    try {
      resp = parseResponse(readRegularFileNoFollowOrThrow(responsePath, "push response").toString("utf-8"));
    } catch (e) {
      unreadable = (e as Error).message;
    }
  }
  const d: PushDecision = unreadable !== null ? { action: "deny", reason: `unreadable answer: ${unreadable}` } : decide(req, resp, now, ctx);
  if (d.action === "timeout") appendOnce(pd, event(req, "LOOP_PUSH_DENIED_TIMEOUT", keyOf("push-timeout", req), now, { reason: d.reason }), { writer: "runner" });
  else if (d.action === "deny") appendOnce(pd, event(req, "LOOP_PUSH_DENIED", keyOf("push-denied", req), now, { reason: d.reason }), { writer: "runner" });
  else if (d.action === "push") appendOnce(pd, event(req, "LOOP_PUSH_APPROVED", keyOf("push-approved", req), now, { override: resp?.override ?? [] }), { writer: "runner" });
  return { ...base, ...d, done: false };
}

/** Records the push as done, once. `how` is "pushed" or "already-remote". */
export function recordPushDone(pd: string, req: PushRequest, now: Date, how: "pushed" | "already-remote"): boolean {
  return appendOnce(pd, event(req, "LOOP_PUSH_DONE", keyOf("push-done", req), now, { how }), { writer: "runner" });
}

// ---- the push itself -------------------------------------------------------

export type GitRunner = (args: string[]) => { status: number; stdout: string; stderr: string };

export function gitRunnerFor(dir: string): GitRunner {
  return (args) => {
    const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf-8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
}

/** What decides whether this process is the person's terminal. Injectable for tests. */
export interface PushIo {
  isTTY: boolean;
  env: NodeJS.ProcessEnv;
}

export function defaultPushIo(): PushIo {
  return { isTTY: process.stdin.isTTY === true, env: process.env };
}

/** Why this process may not push, or null: only an attended terminal outside Claude Code and an unattended run. */
export function pushRefusal(io: PushIo): string | null {
  if (insideClaudeCode(io.env)) return "executePush runs inside Claude Code; push from your own terminal.";
  if ((io.env.AIDLC_UNATTENDED ?? "") !== "") return "executePush runs with AIDLC_UNATTENDED set; push from an attended terminal.";
  if (!io.isTTY) return "executePush has no interactive terminal; the person must be at the keyboard.";
  return null;
}

export type PushOutcome = "pushed" | "already-remote" | "already-recorded";

/**
 * Pushes `req.branch` to the named `remote`, once, and only after `checkPush`
 * recorded an approval for this request. Skips the push when the ledger already has it done
 * or the remote already holds the commit. Never forces, never sends tags. It runs only from the
 * person's terminal (a TTY, no CLAUDECODE, no AIDLC_UNATTENDED); anywhere else it throws before touching git.
 */
export function executePush(pd: string, req: PushRequest, remote: string, git: GitRunner, now: Date, io: PushIo = defaultPushIo()): PushOutcome {
  const refusal = pushRefusal(io);
  if (refusal !== null) throw new PushGateError(refusal);
  assertLoopBranch(req.branch);
  if (!REMOTE.test(remote)) throw new PushGateError("remote must be a configured remote name.");
  if (has(pd, keyOf("push-done", req))) return "already-recorded";
  if (!has(pd, keyOf("push-approved", req))) throw new PushGateError("no recorded approval for this request: run checkPush first.");
  const local = git(["rev-parse", "--verify", `refs/heads/${req.branch}`]);
  if (local.status !== 0 || local.stdout.trim() !== req.headSha) throw new PushGateError("the local branch is not at the requested commit.");
  const ref = `refs/heads/${req.branch}`;
  const remoteRef = git(["ls-remote", remote, ref]);
  if (remoteRef.status !== 0) throw new PushGateError(`git ls-remote failed: ${remoteRef.stderr.trim()}`);
  const remoteSha = remoteRef.stdout.trim().split(/\s+/)[0] ?? "";
  if (remoteSha === req.headSha) {
    recordPushDone(pd, req, now, "already-remote");
    return "already-remote";
  }
  const pushed = git(["push", remote, `${ref}:${ref}`, "--no-follow-tags"]);
  if (pushed.status !== 0) throw new PushGateError(`git push failed: ${pushed.stderr.trim()}`);
  recordPushDone(pd, req, now, "pushed");
  return "pushed";
}
