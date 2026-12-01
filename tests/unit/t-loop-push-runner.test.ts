// covers: file:scripts/loop/push-runner.ps1

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Runs the real script under Windows PowerShell 5.1 with a stand-in for `bun cli.ts`
// that prints the JSON of FAKE_PUSH_CHECK. The script must refuse what push-check
// says when it is outside its rules, and write the answer only where it may.

const SCRIPT = resolve(import.meta.dir, "../../scripts/loop/push-runner.ps1");
const FIXTURE = resolve(import.meta.dir, "../fixtures/loop-push-runner");
const windows = process.platform === "win32";

setDefaultTimeout(120_000);

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

const SHA = "c".repeat(40);

function run(check: Record<string, unknown> | ((localAppData: string) => Record<string, unknown>), project = "C:\\work\\app") {
  const root = mkdtempSync(join(tmpdir(), "loop-runner-"));
  dirs.push(root);
  const localAppData = join(root, "LocalAppData");
  const file = join(root, "check.json");
  const info = { action: "deny", reason: "test", requestId: "r1:loop/a:cccccccccccc", branch: "loop/a", headSha: SHA, done: false, ...(typeof check === "function" ? check(localAppData) : check) };
  writeFileSync(file, JSON.stringify(info));
  const result = spawnSync(
    "powershell",
    ["-NoProfile", "-NonInteractive", "-File", SCRIPT, "-Project", project, "-RequestId", "r1:loop/a:cccccccccccc", "-Approve",
      "-ToolsDir", FIXTURE, "-Bun", join(FIXTURE, "fake-bun.cmd")],
    { encoding: "utf-8", env: { ...process.env, LOCALAPPDATA: localAppData, FAKE_PUSH_CHECK: file } },
  );
  return { result, localAppData, output: `${result.stdout}${result.stderr}` };
}

describe.skipIf(!windows)("push-runner.ps1 validates what push-check returns", () => {
  test("an answer path under LOCALAPPDATA aidlc-loop is written and judged", () => {
    let inside = "";
    const out = run((localAppData) => {
      inside = join(localAppData, "aidlc-loop", "h", "responses", "r1.response.json");
      return { responsePath: inside };
    });
    expect(out.result.status, out.output).toBe(0);
    expect(existsSync(inside)).toBe(true);
    expect(JSON.parse(readFileSync(inside, "utf-8"))).toMatchObject({ decision: "approve", headSha: SHA, by: "person" });
    expect(out.output).toContain("Gate: deny");
  });

  test("a path outside the folder, with '..' or relative is refused and nothing is written", () => {
    const outside = join(tmpdir(), "loop-runner-evil.response.json");
    const attempts = [
      { responsePath: outside, message: "is not under" },
      { responsePath: "relative\\x.json", message: "not an absolute path" },
      { responsePath: "", message: "no responsePath" },
    ];
    for (const attempt of attempts) {
      const out = run({ responsePath: attempt.responsePath });
      expect(out.result.status, out.output).not.toBe(0);
      expect(out.output).toContain(attempt.message);
    }
    expect(existsSync(outside)).toBe(false);

    const out = run((localAppData) => ({ responsePath: `${join(localAppData, "aidlc-loop", "h")}\\..\\..\\escape.json` }));
    expect(out.result.status, out.output).not.toBe(0);
    expect(out.output).toContain("contains '..'");
  });

  test("a sibling folder that merely starts with the same letters is not inside aidlc-loop", () => {
    const out = run((localAppData) => ({ responsePath: join(localAppData, "aidlc-loop-evil", "x.json") }));
    expect(out.result.status, out.output).not.toBe(0);
    expect(out.output).toContain("is not under");
  });

  test("a branch that is not a plain loop/<name> is refused", () => {
    const bad = ["loop/a/", "loop/a..b", "loop/x.lock", "loop/a;calc", "main", "loop/-f", "Loop/a"];
    for (const branch of bad) {
      const out = run({ branch, responsePath: "C:\\x\\y.json" });
      expect(out.result.status, `${branch}: ${out.output}`).not.toBe(0);
      expect(out.output, branch).toContain("is not a plain loop/* branch name");
    }
  });
});
