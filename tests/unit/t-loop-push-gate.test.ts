// covers: function:createRequest, function:parseResponse, function:evaluate, function:decide, function:requestPush, function:checkPush, function:executePush, function:recordPushDone, function:isLoopBranch, function:createFileNotifier

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { parseLoopConfig } from "../../dist/claude/.claude/tools/aidlc-loop/config.ts";
import { readLedger } from "../../dist/claude/.claude/tools/aidlc-loop/ledger.ts";
import { createFileNotifier, notifyLogPath } from "../../dist/claude/.claude/tools/aidlc-loop/notify.ts";
import {
  checkPush,
  createRequest,
  decide,
  evaluate,
  executePush,
  gitRunnerFor,
  isLoopBranch,
  pushRefusal,
  parseResponse,
  recordPushDone,
  requestPush,
  responseFilePath,
  type PushContext,
  type PushRequest,
} from "../../dist/claude/.claude/tools/aidlc-loop/push-gate.ts";
import { cleanupTestProject, createTestProject, seededStateFile } from "../harness/fixtures.ts";

const projects: string[] = [];
const temps: string[] = [];
let savedClaudeCode: string | undefined;
beforeEach(() => {
  savedClaudeCode = process.env.CLAUDECODE;
  delete process.env.CLAUDECODE;
});
afterEach(() => {
  if (savedClaudeCode === undefined) delete process.env.CLAUDECODE;
  else process.env.CLAUDECODE = savedClaudeCode;
  while (projects.length) cleanupTestProject(projects.pop());
  while (temps.length) rmSync(temps.pop() as string, { recursive: true, force: true });
});

const T0 = new Date("2026-11-28T02:00:00.000Z");
const minutes = (n: number): Date => new Date(T0.getTime() + n * 60_000);
const CONFIG_ASK = parseLoopConfig({ protectedTests: ["tests/p.test.ts"], push: { mode: "ask", timeoutMin: 30, notify: ["whatsapp"] } });
const ATTENDED = { isTTY: true, env: {} } as const;
const CONFIG_NEVER = parseLoopConfig({ protectedTests: ["tests/p.test.ts"], push: { mode: "never" } });

function git(dir: string, ...args: string[]): string {
  const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

interface World {
  pd: string;
  env: NodeJS.ProcessEnv;
  repo: string;
  bare: string;
  sha: string;
  branch: string;
}

/** A loop project (for the ledger), a scratch repo with a loop/* branch and a bare remote; all in the system temp. */
function world(branch = "loop/unit-1"): World {
  const pd = createTestProject();
  projects.push(pd);
  writeFileSync(seededStateFile(pd), "# AI-DLC State Tracking\n\n## Project Information\n- **Scope**: feature\n");
  const root = mkdtempSync(join(tmpdir(), "loop-push-"));
  temps.push(root);
  const bare = join(root, "remote.git");
  const repo = join(root, "work");
  mkdirSync(repo);
  spawnSync("git", ["init", "--bare", bare], { encoding: "utf-8" });
  git(repo, "init");
  git(repo, "config", "user.email", "t@example.invalid");
  git(repo, "config", "user.name", "t");
  git(repo, "config", "commit.gpgsign", "false");
  git(repo, "checkout", "-b", branch);
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, "add", "a.txt");
  git(repo, "commit", "-m", "unit");
  git(repo, "remote", "add", "origin", bare);
  const env = { ...process.env, LOCALAPPDATA: join(root, "appdata") };
  return { pd, env, repo, bare, sha: git(repo, "rev-parse", "HEAD"), branch };
}

function ctx(w: World, extra: Partial<PushContext> = {}): PushContext {
  return { currentHeadSha: w.sha, assumption: false, needsHumanReview: false, gateRejected: false, ...extra };
}

function answer(w: World, req: PushRequest, extra: Record<string, unknown> = {}, at = minutes(5)): void {
  const body = { v: 1, requestId: req.requestId, decision: "approve", headSha: w.sha, respondedAt: at.toISOString(), by: "person", override: [], ...extra };
  mkdirSync(join(responseFilePath(w.pd, req.requestId, w.env), ".."), { recursive: true });
  writeFileSync(responseFilePath(w.pd, req.requestId, w.env), JSON.stringify(body));
}

const kinds = (pd: string, kind: string) => readLedger(pd).filter((row) => row.kind === kind);
const remoteRefs = (w: World) => git(w.bare, "for-each-ref", "--format=%(refname) %(objectname)");

describe("request", () => {
  test("id, deadline and branch rules", () => {
    const sha = "a".repeat(40);
    const req = createRequest({ runId: "run1", branch: "loop/x", headSha: sha, now: T0, timeoutMin: 30 });
    expect(req.requestId).toBe(`run1:loop/x:${"a".repeat(12)}`);
    expect(req.deadline).toBe(minutes(30).toISOString());
    for (const bad of ["main", "feature/x", "loop", "loop/", "loop/../x", "loop/-f", "+loop/x", "loop/a.lock", "refs/heads/loop/x"]) {
      expect(isLoopBranch(bad)).toBe(false);
      expect(() => createRequest({ runId: "run1", branch: bad, headSha: sha, now: T0, timeoutMin: 30 })).toThrow(/loop\/\*|not a loop/);
    }
    expect(isLoopBranch("loop/intent-a/unit-1")).toBe(true);
  });

  test("mode never creates no request, no file, no ledger event", () => {
    const w = world();
    expect(requestPush(w.pd, CONFIG_NEVER, { runId: "r1", branch: w.branch, headSha: w.sha }, T0, { env: w.env })).toBeNull();
    expect(readLedger(w.pd)).toEqual([]);
    expect(existsSync(notifyLogPath(w.pd, w.env))).toBe(false);
  });

  test("a branch outside loop/* is refused at request time", () => {
    const w = world();
    expect(() => requestPush(w.pd, CONFIG_ASK, { runId: "r1", branch: "main", headSha: w.sha }, T0, { env: w.env })).toThrow(/loop\/\*/);
    expect(readLedger(w.pd)).toEqual([]);
  });

  test("asking twice records and notifies once and keeps the first deadline", () => {
    const w = world();
    const input = { runId: "r1", branch: w.branch, headSha: w.sha };
    const first = requestPush(w.pd, CONFIG_ASK, input, T0, { env: w.env });
    const again = requestPush(w.pd, CONFIG_ASK, input, minutes(20), { env: w.env });
    expect(again).toEqual(first);
    expect(kinds(w.pd, "LOOP_PUSH_REQUESTED")).toHaveLength(1);
    expect(kinds(w.pd, "LOOP_NOTIFY_SENT")).toHaveLength(1);
    expect(readFileSync(notifyLogPath(w.pd, w.env), "utf-8").trim().split("\n")).toHaveLength(1);
  });
});

describe("parseResponse", () => {
  const good = { v: 1, requestId: "r", decision: "approve", headSha: "b".repeat(40), respondedAt: "2026-11-28T02:05:00.000Z", by: "person", override: [] };
  test("accepts the exact shape, as text or object", () => {
    expect(parseResponse(JSON.stringify(good)).decision).toBe("approve");
    expect(parseResponse(good).override).toEqual([]);
  });
  test("rejects every deviation", () => {
    const bads: unknown[] = [
      "{nope", [], { ...good, v: 2 }, { ...good, decision: "yes" }, { ...good, headSha: "abc" }, { ...good, headSha: "B".repeat(40) },
      { ...good, respondedAt: "tomorrow" }, { ...good, by: "agent" }, { ...good, override: "assumption" }, { ...good, override: ["everything"] },
      { ...good, extra: 1 }, { ...good, requestId: "" },
    ];
    for (const bad of bads) expect(() => parseResponse(bad)).toThrow(/push gate/);
    const { override: _o, ...noOverride } = good;
    expect(() => parseResponse(noOverride)).toThrow(/override/);
  });
});

describe("decision", () => {
  const sha = "c".repeat(40);
  const req = createRequest({ runId: "r", branch: "loop/x", headSha: sha, now: T0, timeoutMin: 30 });
  const c: PushContext = { currentHeadSha: sha, assumption: false, needsHumanReview: false, gateRejected: false };
  const ok = parseResponse({ v: 1, requestId: req.requestId, decision: "approve", headSha: sha, respondedAt: minutes(5).toISOString(), by: "person", override: [] });

  test("wait before the deadline, timeout from it on", () => {
    expect(evaluate(req, null, minutes(29), c)).toBe("wait");
    expect(evaluate(req, null, minutes(30), c)).toBe("timeout");
    expect(evaluate(req, null, minutes(300), c)).toBe("timeout");
  });
  test("a clean in-time approval pushes", () => {
    expect(evaluate(req, ok, minutes(6), c)).toBe("push");
  });
  test("an approval that arrives after the deadline is a timeout", () => {
    expect(evaluate(req, { ...ok, respondedAt: minutes(31).toISOString() }, minutes(32), c)).toBe("timeout");
  });
  test("a person's deny, another request or another commit deny", () => {
    expect(evaluate(req, { ...ok, decision: "deny" }, minutes(6), c)).toBe("deny");
    expect(evaluate(req, { ...ok, requestId: "other" }, minutes(6), c)).toBe("deny");
    expect(evaluate(req, { ...ok, headSha: "d".repeat(40) }, minutes(6), c)).toBe("deny");
    expect(evaluate(req, ok, minutes(6), { ...c, currentHeadSha: "d".repeat(40) })).toBe("deny");
    expect(evaluate(req, null, minutes(6), { ...c, currentHeadSha: "d".repeat(40) })).toBe("deny");
  });
  test("each blocker denies unless its own override is present; a deny is never overridden", () => {
    const cases: Array<[Partial<PushContext>, "assumption" | "needs_human_review" | "gate_rejected"]> = [
      [{ assumption: true }, "assumption"],
      [{ needsHumanReview: true }, "needs_human_review"],
      [{ gateRejected: true }, "gate_rejected"],
    ];
    for (const [flag, name] of cases) {
      expect(evaluate(req, ok, minutes(6), { ...c, ...flag })).toBe("deny");
      expect(evaluate(req, { ...ok, override: ["gate_rejected", "assumption", "needs_human_review"].filter((n) => n !== name) as never }, minutes(6), { ...c, ...flag })).toBe("deny");
      expect(evaluate(req, { ...ok, override: [name] }, minutes(6), { ...c, ...flag })).toBe("push");
      expect(evaluate(req, { ...ok, decision: "deny", override: [name] }, minutes(6), { ...c, ...flag })).toBe("deny");
    }
    expect(decide(req, ok, minutes(6), { ...c, assumption: true }).reason).toMatch(/ASSUMPTION/);
  });
  test("a request for a branch outside loop/* denies", () => {
    expect(evaluate({ ...req, branch: "main" }, ok, minutes(6), c)).toBe("deny");
  });
});

describe("checkPush and executePush against a bare remote", () => {
  test("no answer: one DENIED_TIMEOUT, and relaunching does not duplicate it", () => {
    const w = world();
    const req = requestPush(w.pd, CONFIG_ASK, { runId: "r1", branch: w.branch, headSha: w.sha }, T0, { env: w.env }) as PushRequest;
    expect(checkPush(w.pd, req, ctx(w), minutes(10), w.env).action).toBe("wait");
    expect(kinds(w.pd, "LOOP_PUSH_DENIED_TIMEOUT")).toHaveLength(0);
    expect(checkPush(w.pd, req, ctx(w), minutes(31), w.env).action).toBe("timeout");
    expect(checkPush(w.pd, req, ctx(w), minutes(90), w.env).action).toBe("timeout");
    requestPush(w.pd, CONFIG_ASK, { runId: "r1", branch: w.branch, headSha: w.sha }, minutes(90), { env: w.env });
    expect(kinds(w.pd, "LOOP_PUSH_DENIED_TIMEOUT")).toHaveLength(1);
    expect(kinds(w.pd, "LOOP_PUSH_REQUESTED")).toHaveLength(1);
    expect(() => executePush(w.pd, req, "origin", gitRunnerFor(w.repo), minutes(91), ATTENDED)).toThrow(/no recorded approval/);
    expect(remoteRefs(w)).toBe("");
  });

  test("a late answer after a recorded timeout changes nothing", () => {
    const w = world();
    const req = requestPush(w.pd, CONFIG_ASK, { runId: "r1", branch: w.branch, headSha: w.sha }, T0, { env: w.env }) as PushRequest;
    checkPush(w.pd, req, ctx(w), minutes(31), w.env);
    answer(w, req, {}, minutes(25));
    expect(checkPush(w.pd, req, ctx(w), minutes(40), w.env).action).toBe("timeout");
  });

  test("approve pushes exactly once; rerunning does not repeat it", () => {
    const w = world();
    const req = requestPush(w.pd, CONFIG_ASK, { runId: "r1", branch: w.branch, headSha: w.sha }, T0, { env: w.env }) as PushRequest;
    answer(w, req);
    const check = checkPush(w.pd, req, ctx(w), minutes(6), w.env);
    expect(check.action).toBe("push");
    expect(executePush(w.pd, req, "origin", gitRunnerFor(w.repo), minutes(7), ATTENDED)).toBe("pushed");
    expect(remoteRefs(w)).toBe(`refs/heads/${w.branch} ${w.sha}`);
    expect(executePush(w.pd, req, "origin", gitRunnerFor(w.repo), minutes(8), ATTENDED)).toBe("already-recorded");
    expect(checkPush(w.pd, req, ctx(w), minutes(9), w.env).done).toBe(true);
    expect(kinds(w.pd, "LOOP_PUSH_DONE")).toHaveLength(1);
    expect(kinds(w.pd, "LOOP_PUSH_APPROVED")).toHaveLength(1);
  });

  test("when the remote already holds the commit it records done without pushing", () => {
    const w = world();
    git(w.repo, "push", "origin", `refs/heads/${w.branch}:refs/heads/${w.branch}`);
    const req = requestPush(w.pd, CONFIG_ASK, { runId: "r1", branch: w.branch, headSha: w.sha }, T0, { env: w.env }) as PushRequest;
    answer(w, req);
    checkPush(w.pd, req, ctx(w), minutes(6), w.env);
    const calls: string[][] = [];
    const real = gitRunnerFor(w.repo);
    const spy = (args: string[]) => {
      calls.push(args);
      return real(args);
    };
    expect(executePush(w.pd, req, "origin", spy, minutes(7), ATTENDED)).toBe("already-remote");
    expect(calls.some((a) => a[0] === "push")).toBe(false);
    expect(calls.some((a) => a[0] === "ls-remote")).toBe(true);
    expect(kinds(w.pd, "LOOP_PUSH_DONE")[0]?.data.how).toBe("already-remote");
  });

  test("never forces, never sends tags, and pushes only the exact refspec", () => {
    const w = world();
    git(w.repo, "tag", "v1");
    const req = requestPush(w.pd, CONFIG_ASK, { runId: "r1", branch: w.branch, headSha: w.sha }, T0, { env: w.env }) as PushRequest;
    answer(w, req);
    checkPush(w.pd, req, ctx(w), minutes(6), w.env);
    const calls: string[][] = [];
    const real = gitRunnerFor(w.repo);
    executePush(
      w.pd,
      req,
      "origin",
      (args) => {
        calls.push(args);
        return real(args);
      },
      minutes(7),
      ATTENDED,
    );
    const push = calls.find((a) => a[0] === "push") as string[];
    expect(push).toEqual(["push", "origin", `refs/heads/${w.branch}:refs/heads/${w.branch}`, "--no-follow-tags"]);
    expect(push.some((a) => /force|^\+|--tags|--all|--mirror|--delete/.test(a))).toBe(false);
    expect(remoteRefs(w)).not.toContain("refs/tags");
  });

  test("an answer for another commit is a denial and nothing is pushed", () => {
    const w = world();
    const req = requestPush(w.pd, CONFIG_ASK, { runId: "r1", branch: w.branch, headSha: w.sha }, T0, { env: w.env }) as PushRequest;
    answer(w, req, { headSha: "e".repeat(40) });
    expect(checkPush(w.pd, req, ctx(w), minutes(6), w.env).action).toBe("deny");
    expect(kinds(w.pd, "LOOP_PUSH_DENIED")).toHaveLength(1);
    expect(() => executePush(w.pd, req, "origin", gitRunnerFor(w.repo), minutes(7), ATTENDED)).toThrow(/no recorded approval/);
    expect(remoteRefs(w)).toBe("");
  });

  test("the branch moving after the approval blocks the push", () => {
    const w = world();
    const req = requestPush(w.pd, CONFIG_ASK, { runId: "r1", branch: w.branch, headSha: w.sha }, T0, { env: w.env }) as PushRequest;
    answer(w, req);
    writeFileSync(join(w.repo, "b.txt"), "b\n");
    git(w.repo, "add", "b.txt");
    git(w.repo, "commit", "-m", "later");
    const moved = git(w.repo, "rev-parse", "HEAD");
    expect(checkPush(w.pd, req, ctx(w, { currentHeadSha: moved }), minutes(6), w.env).action).toBe("deny");
    expect(remoteRefs(w)).toBe("");
  });

  test("an approval with an open ASSUMPTION is denied unless the person overrides it", () => {
    const w = world();
    const req = requestPush(w.pd, CONFIG_ASK, { runId: "r1", branch: w.branch, headSha: w.sha }, T0, { env: w.env }) as PushRequest;
    answer(w, req);
    expect(checkPush(w.pd, req, ctx(w, { assumption: true }), minutes(6), w.env).action).toBe("deny");
    expect(remoteRefs(w)).toBe("");

    const w2 = world();
    const req2 = requestPush(w2.pd, CONFIG_ASK, { runId: "r1", branch: w2.branch, headSha: w2.sha }, T0, { env: w2.env }) as PushRequest;
    answer(w2, req2, { override: ["assumption"] });
    expect(checkPush(w2.pd, req2, ctx(w2, { assumption: true }), minutes(6), w2.env).action).toBe("push");
  });

  test("an unreadable answer file is a denial", () => {
    const w = world();
    const req = requestPush(w.pd, CONFIG_ASK, { runId: "r1", branch: w.branch, headSha: w.sha }, T0, { env: w.env }) as PushRequest;
    mkdirSync(join(responseFilePath(w.pd, req.requestId, w.env), ".."), { recursive: true });
    writeFileSync(responseFilePath(w.pd, req.requestId, w.env), "yes please");
    const check = checkPush(w.pd, req, ctx(w), minutes(6), w.env);
    expect(check.action).toBe("deny");
    expect(check.reason).toMatch(/unreadable/);
  });

  test("executePush refuses a branch outside loop/* and a remote that is not a name", () => {
    const w = world();
    const req = requestPush(w.pd, CONFIG_ASK, { runId: "r1", branch: w.branch, headSha: w.sha }, T0, { env: w.env }) as PushRequest;
    answer(w, req);
    checkPush(w.pd, req, ctx(w), minutes(6), w.env);
    expect(() => executePush(w.pd, { ...req, branch: "main" }, "origin", gitRunnerFor(w.repo), minutes(7), ATTENDED)).toThrow(/loop\/\*/);
    expect(() => executePush(w.pd, req, "--receive-pack=x", gitRunnerFor(w.repo), minutes(7), ATTENDED)).toThrow(/remote/);
    expect(() => executePush(w.pd, req, w.bare, gitRunnerFor(w.repo), minutes(7), ATTENDED)).toThrow(/remote/);
  });

  test("recordPushDone is once-only", () => {
    const w = world();
    const req = createRequest({ runId: "r1", branch: w.branch, headSha: w.sha, now: T0, timeoutMin: 30 });
    expect(recordPushDone(w.pd, req, T0, "pushed")).toBe(true);
    expect(recordPushDone(w.pd, req, minutes(1), "pushed")).toBe(false);
  });
});

describe("notifier stub", () => {
  test("logs once per key", () => {
    const w = world();
    const notifier = createFileNotifier(w.pd, w.env);
    const n = { key: "k1", runId: "r1", text: "hello\nworld", channels: ["push"] };
    expect(notifier.notify(n, T0)).toBe(true);
    expect(notifier.notify(n, minutes(1))).toBe(false);
    expect(readFileSync(notifyLogPath(w.pd, w.env), "utf-8")).toContain("[push] hello world");
    expect(kinds(w.pd, "LOOP_NOTIFY_SENT")).toHaveLength(1);
  });
});

describe("executePush only runs from the person's terminal", () => {
  function approved() {
    const w = world();
    const req = requestPush(w.pd, CONFIG_ASK, { runId: "r1", branch: w.branch, headSha: w.sha }, T0, { env: w.env }) as PushRequest;
    answer(w, req);
    expect(checkPush(w.pd, req, ctx(w), minutes(6), w.env).action).toBe("push");
    return { w, req };
  }

  test("refuses without a TTY, inside Claude Code and with AIDLC_UNATTENDED, and touches neither git nor the ledger", () => {
    const { w, req } = approved();
    const calls: string[][] = [];
    const spy = (args: string[]) => {
      calls.push(args);
      return { status: 0, stdout: "", stderr: "" };
    };
    expect(() => executePush(w.pd, req, "origin", spy, minutes(7), { isTTY: false, env: {} })).toThrow(/interactive terminal/);
    expect(() => executePush(w.pd, req, "origin", spy, minutes(7), { isTTY: true, env: { CLAUDECODE: "1" } })).toThrow(/Claude Code/);
    expect(() => executePush(w.pd, req, "origin", spy, minutes(7), { isTTY: true, env: { AIDLC_UNATTENDED: "1" } })).toThrow(/AIDLC_UNATTENDED/);
    expect(calls).toEqual([]);
    expect(kinds(w.pd, "LOOP_PUSH_DONE")).toHaveLength(0);
    expect(remoteRefs(w)).toBe("");
  });

  test("without an io argument it follows the process: bun test has no TTY on stdin, so it refuses", () => {
    if (process.stdin.isTTY === true) return;
    const { w, req } = approved();
    expect(() => executePush(w.pd, req, "origin", gitRunnerFor(w.repo), minutes(7))).toThrow(/interactive terminal/);
  });

  test("pushRefusal is null only for an attended terminal outside Claude Code", () => {
    expect(pushRefusal({ isTTY: true, env: {} })).toBeNull();
    expect(pushRefusal({ isTTY: false, env: {} })).not.toBeNull();
    expect(pushRefusal({ isTTY: true, env: { CLAUDECODE: "1" } })).not.toBeNull();
    expect(pushRefusal({ isTTY: true, env: { AIDLC_UNATTENDED: "x" } })).not.toBeNull();
  });
});

describe("the push request carries its commits and diff link", () => {
  test("with a base it lists base..head with git log and names the diff; without one both are empty", () => {
    const w = world();
    const base = w.sha;
    writeFileSync(join(w.repo, "b.txt"), "b\n");
    git(w.repo, "add", "b.txt");
    git(w.repo, "commit", "-m", "second unit");
    const head = git(w.repo, "rev-parse", "HEAD");
    const req = requestPush(w.pd, CONFIG_ASK, { runId: "r1", branch: w.branch, headSha: head, baseSha: base }, T0, { env: w.env, git: gitRunnerFor(w.repo) }) as PushRequest;
    const ev = kinds(w.pd, "LOOP_PUSH_REQUESTED")[0];
    expect(ev?.data.requestId).toBe(req.requestId);
    expect(ev?.data.commits).toEqual([expect.stringMatching(/^[0-9a-f]{7,} second unit$/)]);
    expect(ev?.data.diffLink).toBe(`git diff ${base.slice(0, 12)}..${head.slice(0, 12)}`);

    const w2 = world("loop/other");
    requestPush(w2.pd, CONFIG_ASK, { runId: "r1", branch: w2.branch, headSha: w2.sha }, T0, { env: w2.env });
    const bare = kinds(w2.pd, "LOOP_PUSH_REQUESTED")[0];
    expect(bare?.data.commits).toEqual([]);
    expect(bare?.data.diffLink).toBe("");
  });

  test("a baseSha that is not 40 hex is refused", () => {
    const w = world();
    expect(() => requestPush(w.pd, CONFIG_ASK, { runId: "r1", branch: w.branch, headSha: w.sha, baseSha: "--output=x" }, T0, { env: w.env })).toThrow(/baseSha/);
  });
});

describe("isLoopBranch is strict", () => {
  test("rejects characters git or a shell could read as something else, and accepts plain names", () => {
    for (const bad of ["loop/a b", "loop/a@{1}", "loop/a~1", "loop/a^", "loop/a:b", "loop/a?b", "loop/a*b", "loop/a\\b","loop/a..b", "loop/a/", "loop/a//b", "loop/.hidden", "loop/a/.b", "loop/x.lock", "loop/x.lock/y", "loop/a.", "LOOP/a", "loop/é", "loop/a\nb"]) {
      expect(isLoopBranch(bad), bad).toBe(false);
    }
    for (const ok of ["loop/a", "loop/intent-1/unit.2", "loop/A_b-9"]) expect(isLoopBranch(ok), ok).toBe(true);
  });
});
