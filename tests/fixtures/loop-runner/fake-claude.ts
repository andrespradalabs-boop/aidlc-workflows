// A stand-in for `claude -p` for the runner tests. It tells a builder session from a
// reviewer one by `--json-schema`, logs every call to FAKE_DIR/calls.jsonl, and plays the
// builder's script: FAKE_PLAN is a JSON array with one list of actions per builder session.
//   commit {file, content}            write a file and commit it on the current branch
//   audit {event, fields}             append a real audit row (the engine's own writer)
//   approve {batch, units, lot, verdict?, checkpoint?}  the GATE_APPROVED the engine would write
//   write {path, content, append?}    write any file (to play a tampering agent)
//   edit {path, from, to}             replace text in a file
//   overlay-edit                      overwrite the --settings overlay
//   hook {payload}                    run the deny-hook of the --settings overlay on a tool call
// FAKE_REVIEW is the reviewer's answer: approve (default), reject or invalid. FAKE_COST is the
// cost each session reports. FAKE_LEDGER names the loop ledger, to see what it held at the call.

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { appendAuditEntry } from "../../../dist/claude/.claude/tools/aidlc-audit.ts";

const dir = process.env.FAKE_DIR ?? "";
const argv = process.argv.slice(2);
const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
const stdin = Buffer.concat(chunks).toString("utf-8");

const reviewer = argv.includes("--json-schema");
const kind = reviewer ? "reviewer" : "agent";
const cwd = process.cwd();

function counter(name: string): number {
  const file = join(dir, name);
  const n = (existsSync(file) ? Number(readFileSync(file, "utf-8")) : 0) + 1;
  writeFileSync(file, String(n));
  return n;
}

function ledgerLines(): string[] {
  const path = process.env.FAKE_LEDGER;
  if (!path || !existsSync(path)) return [];
  return readFileSync(path, "utf-8").split("\n").filter((l) => l !== "");
}

const n = counter(`${kind}-count`);
const lines = ledgerLines();
mkdirSync(dir, { recursive: true });
appendFileSync(
  join(dir, "calls.jsonl"),
  `${JSON.stringify({
    kind, n, argv, cwd, stdin,
    ledgerFirstKind: lines.length > 0 ? (JSON.parse(lines[0]) as { kind: string }).kind : null,
    ledgerCount: lines.length,
    env: {
      GH_TOKEN: process.env.GH_TOKEN ?? null,
      GITHUB_TOKEN: process.env.GITHUB_TOKEN ?? null,
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? null,
      AIDLC_UNATTENDED: process.env.AIDLC_UNATTENDED ?? null,
      GIT_TERMINAL_PROMPT: process.env.GIT_TERMINAL_PROMPT ?? null,
      GIT_CONFIG_KEY_0: process.env.GIT_CONFIG_KEY_0 ?? null,
      GIT_CONFIG_VALUE_0: process.env.GIT_CONFIG_VALUE_0 ?? null,
      CLAUDE_PROJECT_DIR: process.env.CLAUDE_PROJECT_DIR ?? null,
    },
  })}\n`,
);

const cost = Number(process.env.FAKE_COST ?? "0.1");
const result = (extra: Record<string, unknown>) => ({
  type: "result", subtype: "success", is_error: false, total_cost_usd: cost, num_turns: 2, session_id: `${kind}-${n}`, ...extra,
});

function git(args: string[]): void {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

interface Action {
  op: string;
  [key: string]: unknown;
}

function lastApprovedVerdictKey(): string {
  const events = ledgerLines().map((l) => JSON.parse(l) as { kind: string; key: string; data: { verdict?: string } });
  const found = events.filter((e) => e.kind === "LOOP_GATE_VERDICT" && e.data.verdict === "approve");
  return found.length > 0 ? found[found.length - 1].key : "none";
}

function play(action: Action): void {
  switch (action.op) {
    case "commit": {
      const file = resolve(cwd, String(action.file));
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, String(action.content ?? "x\n"));
      git(["add", "--", String(action.file)]);
      git(["-c", "user.name=fake", "-c", "user.email=fake@example.com", "commit", "-q", "-m", String(action.message ?? `build ${action.file}`)]);
      break;
    }
    case "audit":
      appendAuditEntry(String(action.event), action.fields as Record<string, string>, cwd);
      break;
    case "approve": {
      const verdict = action.verdict === "last" ? lastApprovedVerdictKey() : (action.verdict as string | undefined);
      appendAuditEntry("GATE_APPROVED", {
        Checkpoint: String(action.checkpoint ?? "swarm-batch"), Stage: "code-generation", "Gate Stages": "code-generation",
        "Batch number": String(action.batch), Units: (action.units as string[]).join(", "), Fingerprint: "f".repeat(64),
        Autonomous: "true", ...(action.lot === undefined ? {} : { "Delegate Lot": String(action.lot) }),
        ...(verdict === undefined ? {} : { "Delegate Verdict": verdict }),
        ...((action.extra as Record<string, string> | undefined) ?? {}),
      }, cwd);
      break;
    }
    case "write": {
      const file = resolve(cwd, String(action.path));
      mkdirSync(dirname(file), { recursive: true });
      if (action.append === true) appendFileSync(file, String(action.content));
      else writeFileSync(file, String(action.content));
      break;
    }
    case "edit": {
      const file = resolve(cwd, String(action.path));
      writeFileSync(file, readFileSync(file, "utf-8").replace(String(action.from), String(action.to)));
      break;
    }
    case "overlay-edit":
      writeFileSync(argv[argv.indexOf("--settings") + 1], "{}");
      break;
    case "hook": {
      const settingsAt = argv.indexOf("--settings");
      const overlay = JSON.parse(readFileSync(argv[settingsAt + 1], "utf-8")) as {
        hooks: { PreToolUse: { hooks: { command: string }[] }[] };
      };
      const command = overlay.hooks.PreToolUse[0].hooks[0].command;
      spawnSync(command, {
        shell: true, input: JSON.stringify({ cwd, session_id: `sess-${n}`, ...(action.payload as object) }), encoding: "utf-8",
        env: { ...process.env, CLAUDECODE: "1", CLAUDE_PROJECT_DIR: cwd },
      });
      break;
    }
    default:
      throw new Error(`unknown fake action ${action.op}`);
  }
}

if (reviewer) {
  const mode = process.env.FAKE_REVIEW ?? "approve";
  if (mode === "invalid") {
    console.log("this is not json");
  } else {
    const verdict = mode === "reject"
      ? { verdict: "reject", reasons: ["not good enough"], risks: [] }
      : { verdict: "approve", reasons: ["matches the spec"], risks: ["none seen"] };
    console.log(JSON.stringify(result({ structured_output: verdict })));
  }
} else {
  const plan = JSON.parse(process.env.FAKE_PLAN ?? "[]") as Action[][];
  for (const action of plan[n - 1] ?? []) play(action);
  console.log(JSON.stringify(result({ result: process.env.FAKE_SAY ?? "done" })));
}
