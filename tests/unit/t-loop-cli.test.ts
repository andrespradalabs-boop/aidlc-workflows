// covers: function:main

import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ArmIo } from "../../dist/claude/.claude/tools/aidlc-loop/arm.ts";
import { type CliDeps, main } from "../../dist/claude/.claude/tools/aidlc-loop/cli.ts";
import { parseLoopConfig } from "../../dist/claude/.claude/tools/aidlc-loop/config.ts";
import { appendOnce, readLedger } from "../../dist/claude/.claude/tools/aidlc-loop/ledger.ts";
import { armPath, loopIntentName } from "../../dist/claude/.claude/tools/aidlc-loop/paths.ts";
import { requestPush, responseFilePath } from "../../dist/claude/.claude/tools/aidlc-loop/push-gate.ts";
import type { RunResult } from "../../dist/claude/.claude/tools/aidlc-loop/runner.ts";
import { cleanupTestProject } from "../harness/fixtures.ts";
import { TEST_FILE, git, makeNight } from "../fixtures/loop-runner/night-project.ts";

setDefaultTimeout(120_000);

const CLI_SRC = join(import.meta.dir, "../../core/tools/aidlc-loop/cli.ts");
const WATCHED = ["CLAUDECODE", "AIDLC_UNATTENDED", "AIDLC_DISABLE_SENSORS", "LOCALAPPDATA"];
const saved: Record<string, string | undefined> = {};
const projects: string[] = [];
const temps: string[] = [];

beforeEach(() => {
  for (const name of WATCHED) saved[name] = process.env[name];
  delete process.env.CLAUDECODE;
  delete process.env.AIDLC_UNATTENDED;
  process.env.AIDLC_DISABLE_SENSORS = "1";
  process.env.LOCALAPPDATA = tmp();
});
afterEach(() => {
  for (const name of WATCHED) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  while (projects.length) cleanupTestProject(projects.pop());
  while (temps.length) rmSync(temps.pop() as string, { recursive: true, force: true });
});

function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "aidlc-loop-cli-"));
  temps.push(dir);
  return dir;
}

function project(armed = true, config: Record<string, unknown> = {}): string {
  const pd = makeNight({ armed, config });
  projects.push(pd);
  return pd;
}

interface Out {
  code: number;
  out: string[];
  err: string[];
}

async function cli(args: string[], deps: CliDeps = {}): Promise<Out> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(args, { env: { ...process.env }, out: (t) => out.push(t), err: (t) => err.push(t), ...deps });
  return { code, out, err };
}

const attended = (pd: string, over: Partial<ArmIo> = {}): ArmIo => ({
  isTTY: true,
  env: {},
  prompt: () => loopIntentName(pd),
  now: () => new Date(),
  claudePath: () => "claude",
  checkPreconditions: () => [],
  toolsDigest: () => "d".repeat(64),
  ...over,
});

describe("arguments", () => {
  test("an unknown command or flag is refused with code 2", async () => {
    expect((await cli(["bogus"])).code).toBe(2);
    expect((await cli([])).code).toBe(2);
    expect((await cli(["status", "--nope", "x"])).code).toBe(2);
  });

  test("arm and disarm have no non-interactive flag", async () => {
    const pd = project(false);
    for (const flag of ["--yes", "--force", "--non-interactive", "--intent"]) {
      const r = await cli(["arm", flag, "x", "--project", pd], { armIo: attended(pd) });
      expect(r.code).toBe(2);
    }
    expect(existsSync(armPath(pd))).toBe(false);
  });

  test("a flag without a value is refused", async () => {
    expect((await cli(["status", "--project"])).code).toBe(2);
  });
});

describe("arm and disarm go only through armRefusal", () => {
  test("arm refuses without a terminal and writes nothing", async () => {
    const pd = project(false);
    const r = await cli(["arm", "--project", pd], { armIo: attended(pd, { isTTY: false }) });
    expect(r.code).toBe(2);
    expect(r.err.join("\n")).toContain("no interactive terminal");
    expect(existsSync(armPath(pd))).toBe(false);
  });

  test("arm refuses inside Claude Code and with AIDLC_UNATTENDED", async () => {
    const pd = project(false);
    const inside = await cli(["arm", "--project", pd], { armIo: attended(pd, { env: { CLAUDECODE: "1" } }) });
    expect(inside.code).toBe(2);
    expect(inside.err.join("\n")).toContain("Claude Code");
    const unattended = await cli(["arm", "--project", pd], { armIo: attended(pd, { env: { AIDLC_UNATTENDED: "1" } }) });
    expect(unattended.code).toBe(2);
    expect(unattended.err.join("\n")).toContain("AIDLC_UNATTENDED");
    expect(existsSync(armPath(pd))).toBe(false);
  });

  test("the real terminal facts are used when none are injected: a test process has no TTY, so arm refuses", async () => {
    const pd = project(false);
    const r = await cli(["arm", "--project", pd]);
    expect(r.code).toBe(2);
    expect(existsSync(armPath(pd))).toBe(false);
  });

  test("an attended arm writes the record with the digest of the tools; a wrong intent name arms nothing", async () => {
    const pd = project(false);
    const wrong = await cli(["arm", "--project", pd], { armIo: attended(pd, { prompt: () => "not-the-intent" }) });
    expect(wrong.code).toBe(2);
    expect(existsSync(armPath(pd))).toBe(false);
    const ok = await cli(["arm", "--project", pd], { armIo: attended(pd) });
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.out[0]).armed).toBe(true);
    expect(JSON.parse(readFileSync(armPath(pd), "utf-8")).loopToolsSha256).toBe("d".repeat(64));
  });

  test("disarm refuses without a terminal, and removes the record when attended", async () => {
    const pd = project();
    const refused = await cli(["disarm", "--project", pd], { armIo: attended(pd, { isTTY: false }) });
    expect(refused.code).toBe(2);
    expect(existsSync(armPath(pd))).toBe(true);
    const done = await cli(["disarm", "--project", pd], { armIo: attended(pd) });
    expect(done.code).toBe(0);
    expect(existsSync(armPath(pd))).toBe(false);
  });
});

describe("status and run", () => {
  test("status says whether the intent is armed and what the ledger holds", async () => {
    const pd = project();
    const armed = JSON.parse((await cli(["status", "--project", pd])).out[0]);
    expect(armed.arm.state).toBe("armed");
    expect(armed.arm.branch).toBe("loop/night");
    expect(armed.ledger.events).toBe(0);
    rmSync(armPath(pd));
    expect(JSON.parse((await cli(["status", "--project", pd])).out[0]).arm.state).toBe("absent");
  });

  test("run refuses to start inside Claude Code, with the runner's own message", async () => {
    const pd = project();
    const r = await cli(["run", "--project", pd], { env: { ...process.env, CLAUDECODE: "1" } });
    expect(r.code).toBe(2);
    expect(r.err.join("\n")).toContain("CLAUDECODE");
    expect(existsSync(join(pd, "aidlc", "loop-runs"))).toBe(false);
  });

  test("run refuses with an inherited AIDLC_UNATTENDED and on an unarmed intent", async () => {
    const pd = project();
    expect((await cli(["run", "--project", pd], { env: { ...process.env, AIDLC_UNATTENDED: "1" } })).code).toBe(2);
    rmSync(armPath(pd));
    const r = await cli(["run", "--project", pd]);
    expect(r.code).toBe(2);
    expect(r.err.join("\n")).toContain("not armed");
  });

  test("run maps the night's outcome to its exit code", async () => {
    const pd = project();
    const result = (over: Partial<RunResult>): RunResult => ({
      runId: "night-x", status: "finished", reason: "finished", tamper: [], sessions: 1, reportPath: "r.md", pushRequestId: null, ...over,
    });
    const run = (r: RunResult) => cli(["run", "--project", pd], { run: async () => r });
    expect((await run(result({}))).code).toBe(0);
    expect((await run(result({ status: "stopped", reason: "unit-blocked" }))).code).toBe(1);
    const tampered = await run(result({ status: "stopped", reason: "tamper", tamper: ["arm.json changed"] }));
    expect(tampered.code).toBe(3);
    expect(JSON.parse(tampered.out[0]).tamper).toEqual(["arm.json changed"]);
  });

  test("report rebuilds the morning report of a night from the ledger", async () => {
    const pd = project();
    const date = "2026-11-27";
    const runId = `night-${date}-${loopIntentName(pd)}`;
    appendOnce(pd, { v: 1, key: "unit-blocked:x", kind: "LOOP_UNIT_BLOCKED", at: new Date().toISOString(), runId, origin: "runner", data: { unit: "u9", attempts: 3, error: "red" } }, { writer: "runner" });
    const r = await cli(["report", "--date", date, "--project", pd]);
    expect(r.code).toBe(0);
    const path = JSON.parse(r.out[0]).reportPath as string;
    expect(readFileSync(path, "utf-8")).toContain("u9 [LOOP_UNIT_BLOCKED]");
  });
});

describe("push-check and push-record: the contract of push-runner.ps1", () => {
  function request(pd: string): string {
    const cfg = parseLoopConfig({ protectedTests: [TEST_FILE], push: { mode: "ask", timeoutMin: 30 } });
    const head = git(pd, ["rev-parse", "HEAD"]);
    const req = requestPush(pd, cfg, { runId: "night-1", branch: "loop/night", headSha: head }, new Date());
    if (req === null) throw new Error("fixture: no request");
    return req.requestId;
  }

  function answer(pd: string, requestId: string, decision: "approve" | "deny", override: string[] = []): void {
    writeFileSync(
      responseFilePath(pd, requestId),
      JSON.stringify({ v: 1, requestId, decision, headSha: git(pd, ["rev-parse", "HEAD"]), respondedAt: new Date().toISOString(), by: "person", override }),
    );
  }

  test("push-check prints one JSON object with exactly the fields the script reads", async () => {
    const pd = project();
    const id = request(pd);
    const r = await cli(["push-check", id, "--project", pd]);
    expect(r.code).toBe(0);
    expect(r.out).toHaveLength(1);
    const info = JSON.parse(r.out[0]);
    expect(Object.keys(info).sort()).toEqual(["action", "branch", "done", "headSha", "reason", "requestId", "responsePath"]);
    expect(info.action).toBe("wait");
    expect(info.branch).toBe("loop/night");
    expect(info.headSha).toBe(git(pd, ["rev-parse", "HEAD"]));
    expect(info.done).toBe(false);
    expect(info.responsePath).toBe(responseFilePath(pd, id));
  });

  test("the whole round: approve, push-check says push, push-record done once, then done is true", async () => {
    const pd = project();
    const id = request(pd);
    answer(pd, id, "approve");
    expect(JSON.parse((await cli(["push-check", id, "--project", pd])).out[0]).action).toBe("push");
    const first = await cli(["push-record", id, "--result", "pushed", "--project", pd]);
    expect(first.code).toBe(0);
    expect(JSON.parse(first.out[0]).recorded).toBe(true);
    expect(JSON.parse((await cli(["push-record", id, "--result", "pushed", "--project", pd])).out[0]).recorded).toBe(false);
    expect(JSON.parse((await cli(["push-check", id, "--project", pd])).out[0]).done).toBe(true);
    expect(readLedger(pd).filter((e) => e.kind === "LOOP_PUSH_DONE")).toHaveLength(1);
  });

  test("push-record also takes already-remote, and rejects any other result", async () => {
    const pd = project();
    const id = request(pd);
    answer(pd, id, "approve");
    await cli(["push-check", id, "--project", pd]);
    expect((await cli(["push-record", id, "--result", "forced", "--project", pd])).code).toBe(2);
    expect((await cli(["push-record", id, "--project", pd])).code).toBe(2);
    expect((await cli(["push-record", id, "--result", "already-remote", "--project", pd])).code).toBe(0);
  });

  test("push-record without a recorded approval records nothing", async () => {
    const pd = project();
    const id = request(pd);
    const r = await cli(["push-record", id, "--result", "pushed", "--project", pd]);
    expect(r.code).toBe(1);
    expect(readLedger(pd).filter((e) => e.kind === "LOOP_PUSH_DONE")).toHaveLength(0);
  });

  test("a denial, a moved branch and an open assumption do not push", async () => {
    const pd = project();
    const id = request(pd);
    answer(pd, id, "deny");
    expect(JSON.parse((await cli(["push-check", id, "--project", pd])).out[0]).action).toBe("deny");

    const pd2 = project();
    const id2 = request(pd2);
    answer(pd2, id2, "approve");
    git(pd2, ["commit", "-q", "--allow-empty", "-m", "moved"]);
    expect(JSON.parse((await cli(["push-check", id2, "--project", pd2])).out[0]).action).toBe("deny");

    const pd3 = project();
    const id3 = request(pd3);
    appendOnce(pd3, { v: 1, key: "a1", kind: "LOOP_ASSUMPTION", at: new Date().toISOString(), runId: "night-1", origin: "runner", data: { unit: "u", detail: "ASSUMPTION: x" } }, { writer: "runner" });
    answer(pd3, id3, "approve");
    expect(JSON.parse((await cli(["push-check", id3, "--project", pd3])).out[0]).action).toBe("deny");
  });

  test("both refuse inside Claude Code and with AIDLC_UNATTENDED, and an unknown request is an error", async () => {
    const pd = project();
    const id = request(pd);
    expect((await cli(["push-check", id, "--project", pd], { env: { ...process.env, CLAUDECODE: "1" } })).code).toBe(2);
    expect((await cli(["push-record", id, "--result", "pushed", "--project", pd], { env: { ...process.env, AIDLC_UNATTENDED: "1" } })).code).toBe(2);
    expect((await cli(["push-check", "night-9:loop/night:000000000000", "--project", pd])).code).toBe(1);
    expect((await cli(["push-check", "--project", pd])).code).toBe(2);
  });

  test("the CLI never pushes: it has no git push in it", () => {
    const src = readFileSync(CLI_SRC, "utf-8");
    expect(src).not.toMatch(/["'`]push["'`]/);
  });
});
