// The command line of Loop Mode: arm | disarm | status | run | report | push-check | push-record.
// `arm` and `disarm` go only through armRefusal (a person's terminal, outside Claude Code, no
// unattended flag) and have no non-interactive form. `push-check` and `push-record` are the
// contract of scripts/loop/push-runner.ps1: the push itself is that script's, never this file's.

import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { type ArmIo, LoopArmError, arm, armRefusal, defaultArmIo, disarm, readArm } from "./arm.ts";
import { loadLoopConfig } from "./config.ts";
import { readLedger } from "./ledger.ts";
import { insideClaudeCode, loopIntentName } from "./paths.ts";
import { type PushContext, checkPush, readRequest, recordPushDone } from "./push-gate.ts";
import { type RunResult, RunnerRefusal, nightDate, nightRunId, runNight, writeNightReport } from "./runner.ts";

export interface CliDeps {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  now?: () => Date;
  out?: (text: string) => void;
  err?: (text: string) => void;
  /** Replaces the real terminal facts and prompts of `arm` and `disarm`; for tests. */
  armIo?: ArmIo;
  /** Replaces the night runner; for tests. */
  run?: (pd: string) => Promise<RunResult>;
}

const FLAGS: Record<string, readonly string[]> = {
  arm: ["project"],
  disarm: ["project"],
  status: ["project"],
  run: ["project"],
  report: ["project", "date"],
  "push-check": ["project"],
  "push-record": ["project", "result"],
};

const USAGE = [
  "usage: cli.ts <command> [--project <dir>]",
  "  arm                       arm the active intent (your terminal only; asks you to type the intent name)",
  "  disarm                    remove the arm record (your terminal only)",
  "  status                    arm state and ledger summary",
  "  run                       run the night (refuses inside Claude Code)",
  "  report [--date YYYY-MM-DD]  rebuild the morning report",
  "  push-check <requestId>    the push gate's decision as one JSON object (used by push-runner.ps1)",
  "  push-record <requestId> --result pushed|already-remote",
].join("\n");

interface Parsed {
  command: string;
  positionals: string[];
  flags: Map<string, string>;
}

function parse(argv: readonly string[]): Parsed | string {
  const [command, ...rest] = argv;
  if (command === undefined || !(command in FLAGS)) return `unknown or missing command.\n${USAGE}`;
  const positionals: string[] = [];
  const flags = new Map<string, string>();
  for (let i = 0; i < rest.length; i++) {
    const item = rest[i];
    if (!item.startsWith("--")) {
      positionals.push(item);
      continue;
    }
    const name = item.slice(2);
    if (!FLAGS[command].includes(name)) return `unknown flag --${name} for ${command}.`;
    const value = rest[i + 1];
    if (value === undefined || value.startsWith("--")) return `flag --${name} needs a value.`;
    flags.set(name, value);
    i += 1;
  }
  return { command, positionals, flags };
}

function pushIsRefused(env: NodeJS.ProcessEnv): string | null {
  if (insideClaudeCode(env)) return "refused: this runs inside Claude Code; use your own terminal.";
  if ((env.AIDLC_UNATTENDED ?? "") !== "") return "refused: AIDLC_UNATTENDED is set; use an attended terminal.";
  return null;
}

function headOf(pd: string, branch: string): string {
  const r = spawnSync("git", ["-C", pd, "rev-parse", "--verify", `refs/heads/${branch}`], { encoding: "utf-8" });
  return r.status === 0 ? (r.stdout ?? "").trim() : "";
}

/** Runs one command and returns its exit code: 0 ok, 1 failed or stopped, 2 refused, 3 tampered. */
export async function main(argv: readonly string[], deps: CliDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const out = deps.out ?? ((text: string) => void process.stdout.write(`${text}\n`));
  const err = deps.err ?? ((text: string) => void process.stderr.write(`${text}\n`));
  const now = deps.now ?? (() => new Date());
  const parsed = parse(argv);
  if (typeof parsed === "string") {
    err(parsed);
    return 2;
  }
  const { command, positionals, flags } = parsed;
  const pd = resolve(flags.get("project") ?? deps.cwd ?? process.cwd());
  try {
    switch (command) {
      case "arm": {
        const io = deps.armIo ?? defaultArmIo();
        const refusal = armRefusal(io);
        if (refusal !== null) {
          err(refusal);
          return 2;
        }
        const record = arm(pd, io);
        out(JSON.stringify({ armed: true, intent: record.intent, branch: record.branch, armedAt: record.armedAt }));
        return 0;
      }
      case "disarm": {
        const io = deps.armIo ?? defaultArmIo();
        const refusal = armRefusal(io);
        if (refusal !== null) {
          err(refusal);
          return 2;
        }
        disarm(pd, io);
        out(JSON.stringify({ armed: false }));
        return 0;
      }
      case "status": {
        const armed = readArm(pd);
        let ledger: Record<string, unknown>;
        try {
          const events = readLedger(pd);
          ledger = { events: events.length, runs: [...new Set(events.filter((e) => e.kind === "LOOP_RUN_STARTED").map((e) => e.runId))] };
        } catch (e) {
          ledger = { error: (e as Error).message };
        }
        out(JSON.stringify({
          project: pd,
          arm: armed.state === "armed"
            ? { state: "armed", intent: armed.arm.intent, branch: armed.arm.branch, armedAt: armed.arm.armedAt }
            : armed,
          ledger,
        }));
        return 0;
      }
      case "run": {
        const result = await (deps.run ?? ((dir: string) => runNight(dir, { env })))(pd);
        out(JSON.stringify(result));
        if (result.tamper.length > 0) return 3;
        return result.status === "finished" ? 0 : 1;
      }
      case "report": {
        const cfg = loadLoopConfig(pd);
        const date = flags.get("date") ?? nightDate(now(), cfg.window);
        const runId = nightRunId(date, loopIntentName(pd));
        const snapshot = writeNightReport(pd, cfg, date, runId);
        out(JSON.stringify({ runId, reportPath: snapshot.reportPath }));
        return 0;
      }
      case "push-check":
      case "push-record": {
        const refusal = pushIsRefused(env);
        if (refusal !== null) {
          err(refusal);
          return 2;
        }
        const requestId = positionals[0];
        if (requestId === undefined || positionals.length !== 1) {
          err(`${command} needs exactly one request id.`);
          return 2;
        }
        const req = readRequest(pd, requestId, env);
        if (req === null) {
          err(`no push request ${requestId}.`);
          return 1;
        }
        if (command === "push-check") {
          const events = readLedger(pd).filter((e) => e.runId === req.runId);
          const verdicts = events.filter((e) => e.kind === "LOOP_GATE_VERDICT");
          const ctx: PushContext = {
            currentHeadSha: headOf(pd, req.branch),
            assumption: events.some((e) => e.kind === "LOOP_ASSUMPTION"),
            needsHumanReview: verdicts.some((e) => e.data.verdict === "approve" && (e.data.needsHumanReview === true || e.approver === "opus")),
            gateRejected: verdicts.some((e) => e.data.verdict !== "approve"),
          };
          out(JSON.stringify(checkPush(pd, req, ctx, now(), env)));
          return 0;
        }
        const result = flags.get("result");
        if (result !== "pushed" && result !== "already-remote") {
          err("push-record needs --result pushed|already-remote.");
          return 2;
        }
        const approvedKey = `push-approved:${req.branch}:${req.headSha}`;
        if (!readLedger(pd).some((e) => e.key === approvedKey)) {
          err("no recorded approval for this request: run push-check first.");
          return 1;
        }
        out(JSON.stringify({ recorded: recordPushDone(pd, req, now(), result), requestId }));
        return 0;
      }
      default:
        err(USAGE);
        return 2;
    }
  } catch (e) {
    err((e as Error).message);
    return e instanceof LoopArmError || e instanceof RunnerRefusal ? 2 : 1;
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
