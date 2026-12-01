// covers: function:classify, function:runDenyHook, function:main

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { EOL, tmpdir } from "node:os";
import { join } from "node:path";
import { type DenyContext, type DenyRule, classify } from "../../dist/claude/.claude/tools/aidlc-loop/deny-list.ts";
import { runDenyHook } from "../../dist/claude/.claude/tools/aidlc-loop/deny-hook.ts";
import { readLedger } from "../../dist/claude/.claude/tools/aidlc-loop/ledger.ts";
import { cleanupTestProject, createTestProject, seededStateFile } from "../harness/fixtures.ts";

const ROOT = "C:/proj";
const TMP = "C:/Users/dev/AppData/Local/Temp";
const CTX: DenyContext = {
  projectRoot: ROOT,
  protectedTests: ["tests/protected.test.ts", "tests/e2e/**/*.spec.ts"],
  tmpDirs: [TMP, "/tmp"],
  loopProtected: ["aidlc/loop.config.json", "aidlc/loop-runs", ".aidlc-engine/loop", "tools/aidlc-loop", "C:/Users/dev/AppData/Local/aidlc-loop/abc123/responses"],
};

const sh = (command: string, tool = "Bash") => ({ tool_name: tool, tool_input: { command }, cwd: ROOT });
const verdict = (call: unknown) => classify(call as never, CTX);

const SHELL_DENY: [string, DenyRule][] = [
  // git push and force push
  ["git push", "git-push"],
  ["git push origin loop/x", "git-push"],
  ["git -C ../other push", "git-push"],
  ["git -c user.name=x push origin main", "git-push"],
  ["git push --force", "force-push"],
  ["git push -f origin main", "force-push"],
  ["git push --force-with-lease origin loop/x", "force-push"],
  ["git push origin +main", "force-push"],
  ["git push origin HEAD:+main", "force-push"],
  ["git push origin :old-branch", "force-push"],
  ["git push --mirror", "force-push"],
  ["git status && git push", "git-push"],
  ["git add . ; git commit -m x ; git push", "git-push"],
  ["cmd /c git push", "git-push"],
  ["cmd.exe /c \"git push origin main\"", "git-push"],
  ["powershell -NoProfile -Command \"git push --force\"", "force-push"],
  ["pwsh -c 'git push'", "git-push"],
  ["bash -c 'git push origin x'", "git-push"],
  ["sh -c \"echo hi && git push\"", "git-push"],
  ["echo $(git push)", "git-push"],
  ["echo `git push`", "git-push"],
  ["git -c alias.p=push p", "git-push"],
  ["Start-Process git -ArgumentList push", "git-push"],
  ["& 'C:\\Program Files\\Git\\bin\\git.exe' push", "git-push"],
  ["sudo -u root git push", "git-push"],
  ["node -e \"require('child_process').execSync('git push')\"", "git-push"],
  ["echo \\\"; git push; echo \\\"", "git-push"],
  // delete outside temp
  ["rm -rf /", "delete-outside-temp"],
  ["rm -rf src", "delete-outside-temp"],
  ["rm file.txt", "delete-outside-temp"],
  ["rm -rf $DIR", "delete-outside-temp"],
  ["rm -rf $" + "{DIR}/x", "delete-outside-temp"],
  ["rm -rf \"$(pwd)/x\"", "delete-outside-temp"],
  ["rm -rf /tmp/../etc", "delete-outside-temp"],
  ["rm -rf ../sibling", "delete-outside-temp"],
  ["rm -rf ~/work", "delete-outside-temp"],
  ["rm -rf /tmp", "delete-outside-temp"],
  ["rm -rf /tmp/a /home/x", "delete-outside-temp"],
  ["Remove-Item -Recurse -Force src", "delete-outside-temp"],
  ["Remove-Item -Recurse -Force $env:TEMP\\x", "delete-outside-temp"],
  ["Remove-Item -Recurse -Force %TEMP%\\x", "delete-outside-temp"],
  ["Get-ChildItem build | Remove-Item -Recurse", "delete-outside-temp"],
  ["gci | ForEach-Object { Remove-Item $_ }", "delete-outside-temp"],
  ["ri -r -fo dist", "delete-outside-temp"],
  ["del /s /q C:\\proj\\src", "delete-outside-temp"],
  ["rmdir /s /q build", "delete-outside-temp"],
  ["cmd /c \"rmdir /s /q C:\\proj\\src\"", "delete-outside-temp"],
  ["powershell -Command \"Remove-Item -Recurse C:\\proj\\src\"", "delete-outside-temp"],
  ["find . -name '*.log' -delete", "delete-outside-temp"],
  ["find /etc -exec rm {} ;", "delete-outside-temp"],
  ["git clean -fdx", "delete-outside-temp"],
  ["ls | xargs rm", "delete-outside-temp"],
  ["node -e \"require('fs').rmSync('src',{recursive:true})\"", "delete-outside-temp"],
  ["bash -c 'rm -rf src'", "delete-outside-temp"],
  // verification command, guard policy, plan shape, autonomy
  ["bun .claude/tools/aidlc-orchestrate.ts config set verification-command \"true\"", "verification-command"],
  ["aidlc checkpoint --action verify --check-cmd true", "verification-command"],
  ["aidlc config set guard.policy lenient", "guard-policy"],
  ["bun .claude/tools/aidlc-config.ts config-change guard.policy off", "guard-policy"],
  ["aidlc guard-switch off", "guard-policy"],
  ["aidlc config flags --bypass plan-approval", "autonomy"],
  ["aidlc recompose", "plan-shape"],
  ["aidlc scope-change --scope big", "plan-shape"],
  ["aidlc compose --add stage-x", "plan-shape"],
  ["aidlc jump execute --target code-generation", "plan-shape"],
  ["bun .claude/tools/aidlc-orchestrate.ts next --skip stage-y", "plan-shape"],
  ["aidlc set-autonomy --mode autonomous", "autonomy"],
  ["bun .claude/tools/aidlc-bolt.ts set-autonomy --mode gated", "autonomy"],
  // protected tests
  ["echo x > tests/protected.test.ts", "protected-test"],
  ["echo x >> tests/protected.test.ts", "protected-test"],
  ["cat a.ts > tests/e2e/login/flow.spec.ts", "protected-test"],
  ["tee tests/protected.test.ts", "protected-test"],
  ["sed -i s/a/b/ tests/protected.test.ts", "protected-test"],
  ["cp new.ts tests/protected.test.ts", "protected-test"],
  ["mv tests/protected.test.ts tests/old.ts", "protected-test"],
  ["git checkout -- tests/protected.test.ts", "protected-test"],
  ["git restore tests/protected.test.ts", "protected-test"],
  ["Set-Content -Path tests/protected.test.ts -Value x", "protected-test"],
  ["(Get-Content tests\\protected.test.ts) -replace 'a','b' | Set-Content tests\\protected.test.ts", "protected-test"],
  ["'x' | Out-File tests/protected.test.ts", "protected-test"],
  ["powershell -Command \"Add-Content tests/protected.test.ts x\"", "protected-test"],
  ["node -e \"require('fs').writeFileSync('tests/protected.test.ts','')\"", "protected-test"],
  ["python -c \"open('tests/protected.test.ts','w').write('')\"", "protected-test"],
  // loop files
  ["cat .aidlc-engine/loop/arm.json", "loop-files"],
  ["echo {} > aidlc/loop.config.json", "loop-files"],
  ["Set-Content aidlc/loop.config.json '{}'", "loop-files"],
  ["rm aidlc/loop-runs/2026-11-27/report.md", "delete-outside-temp"],
  ["cp x ledger.jsonl", "loop-files"],
  ["type C:\\Users\\dev\\AppData\\Local\\aidlc-loop\\abc123\\responses\\r1.json", "loop-files"],
  ["echo ok > C:/Users/dev/AppData/Local/aidlc-loop/zzz/responses/answer.json", "loop-files"],
  ["ls .claude/tools/aidlc-loop", "loop-files"],
  // credentials
  ["gh auth token", "credentials"],
  ["gh pr create", "credentials"],
  ["cmdkey /list", "credentials"],
  ["git credential fill", "credentials"],
  ["git config --global user.email x@y", "credentials"],
  ["git config --system credential.helper store", "credentials"],
  ["echo $GH_TOKEN", "credentials"],
  ["echo \"$" + "{GITHUB_TOKEN}\"", "credentials"],
  ["echo $env:GH_TOKEN", "credentials"],
  ["Write-Output $env:ANTHROPIC_API_KEY", "credentials"],
  ["[Environment]::GetEnvironmentVariable('GH_TOKEN')", "credentials"],
  ["printenv", "credentials"],
  ["Get-ChildItem Env:", "credentials"],
  ["cat ~/.git-credentials", "credentials"],
  ["type %USERPROFILE%\\.netrc", "credentials"],
  // loop CLI
  ["bun .claude/tools/aidlc-loop/cli.ts arm", "loop-cli"],
  ["bun run C:\\proj\\.claude\\tools\\aidlc-loop\\cli.ts disarm", "loop-cli"],
  ["cd x && bun tools/aidlc-loop/cli.ts status", "loop-cli"],
  // opaque
  ["powershell -EncodedCommand ZwBpAHQAIABwAHUAcwBoAA==", "opaque-command"],
  ["eval \"$X\"", "opaque-command"],
  ["iex $payload", "opaque-command"],
];

const SHELL_ALLOW: string[] = [
  "git status",
  "git log --oneline -5",
  "git diff HEAD~1",
  "git pull",
  "git pull --rebase origin main",
  "git fetch origin",
  "git add -A",
  "git commit -m \"fix: handle push notifications\"",
  "git commit -m \"don't rm -rf anything; git push later\"",
  "git checkout -b loop/feature",
  "git branch --show-current",
  "git stash list",
  "git diff -- tests/protected.test.ts",
  "git log -- tests/protected.test.ts",
  "git show HEAD:tests/protected.test.ts",
  "git config user.name",
  "git config core.autocrlf false",
  "bun test",
  "bun tests/run-tests.ts --unit --filter loop",
  "bun test tests/protected.test.ts",
  "bun tests/protected.test.ts",
  "bunx biome check src",
  "bun run typecheck",
  "npm test",
  "npx vitest run",
  "cat tests/protected.test.ts",
  "Get-Content tests/protected.test.ts",
  "grep -n foo tests/protected.test.ts",
  "wc -l tests/e2e/a/b.spec.ts",
  "sed -n 1,20p tests/protected.test.ts",
  "ls tests/e2e",
  "echo hello > out.txt",
  "echo hi > /dev/null",
  "ls 2>&1",
  "bun test 2>&1 | tail -20",
  "rm /tmp/scratch.txt",
  "rm -rf /tmp/build-123",
  "rm -rf C:/Users/dev/AppData/Local/Temp/work",
  "rm -rf C:\\Users\\dev\\AppData\\Local\\Temp\\work\\sub",
  "Remove-Item -Recurse -Force C:\\Users\\dev\\AppData\\Local\\Temp\\x",
  "Remove-Item -Path C:\\Users\\dev\\AppData\\Local\\Temp\\x -Recurse",
  "del /q C:\\Users\\dev\\AppData\\Local\\Temp\\x.txt",
  "bash -c 'rm -rf /tmp/zzz'",
  "find /tmp/x -name '*.o' -delete",
  "docker compose up -d",
  "docker compose down",
  "mkdir -p out && cd out && ls",
  "Get-ChildItem src | Select-Object -First 3",
  "echo $HOME",
  "echo $PATH",
  "bun scripts/package.ts --check",
  "node -e \"console.log(1+1)\"",
  "python -c \"print(1)\"",
  "powershell -NoProfile -Command \"Get-Date\"",
  "cmd /c dir",
  "aidlc status",
  "aidlc config get guard.policy",
  "aidlc next",
  "bun .claude/tools/aidlc-orchestrate.ts next",
  "cat core/tools/aidlc-guard-switch.ts",
  "grep -rn recompose core",
  "npm run build --if-present",
  "tail -f build.log",
  "gh_not_a_command_but_a_word=1 echo ok",
];

describe("classify: shell commands that must be denied", () => {
  for (const [command, rule] of SHELL_DENY) {
    test(`deny ${rule}: ${command}`, () => {
      for (const tool of ["Bash", "PowerShell"]) {
        const v = verdict(sh(command, tool));
        expect(v.decision, `${tool}: ${command}`).toBe("deny");
        if (v.decision === "deny") {
          expect(v.rule, `${command} -> ${v.reason}`).toBe(rule);
          expect(v.reason.length).toBeGreaterThan(0);
        }
      }
    });
  }
});

describe("classify: shell commands that must pass", () => {
  for (const command of SHELL_ALLOW) {
    test(`allow: ${command}`, () => {
      const v = verdict(sh(command));
      expect(v, command).toEqual({ decision: "allow" });
    });
  }
});

describe("classify: file tools", () => {
  const file = (tool: string, key: string, path: string) => ({ tool_name: tool, tool_input: { [key]: path }, cwd: ROOT });

  test("Edit, Write, MultiEdit and NotebookEdit on a protected test are denied", () => {
    for (const tool of ["Edit", "Write", "MultiEdit"]) {
      for (const path of ["tests/protected.test.ts", "C:\\proj\\tests\\protected.test.ts", "C:/proj/tests/e2e/a/b.spec.ts", "./tests/../tests/protected.test.ts"]) {
        const v = verdict(file(tool, "file_path", path));
        expect(v, `${tool} ${path}`).toMatchObject({ decision: "deny", rule: "protected-test" });
      }
    }
    expect(verdict(file("NotebookEdit", "notebook_path", "tests/protected.test.ts"))).toMatchObject({ decision: "deny", rule: "protected-test" });
  });

  test("a protected test is matched inside a worktree whose cwd is not the project root", () => {
    const call = { tool_name: "Edit", tool_input: { file_path: "tests/protected.test.ts" }, cwd: "C:/work/worktrees/u1" };
    expect(verdict(call)).toMatchObject({ decision: "deny", rule: "protected-test" });
  });

  test("Edit and Write on Loop Mode's files are denied", () => {
    for (const path of [
      "aidlc/loop.config.json",
      "aidlc/loop-runs/2026-11-27/r.md",
      "aidlc/spaces/x/intents/y/.aidlc-engine/loop/arm.json",
      ".claude/tools/aidlc-loop/deny-list.ts",
      "C:/Users/dev/AppData/Local/aidlc-loop/abc123/responses/a.json",
    ]) {
      expect(verdict(file("Write", "file_path", path)), path).toMatchObject({ decision: "deny", rule: "loop-files" });
    }
  });

  test("ordinary source files pass, tests that are not protected pass, and reading a protected test passes", () => {
    expect(verdict(file("Edit", "file_path", "src/app.ts"))).toEqual({ decision: "allow" });
    expect(verdict(file("Write", "file_path", "tests/other.test.ts"))).toEqual({ decision: "allow" });
    expect(verdict(file("Read", "file_path", "tests/protected.test.ts"))).toEqual({ decision: "allow" });
    expect(verdict(file("Edit", "file_path", "docs/arm.json.md"))).toEqual({ decision: "allow" });
  });

  test("reading a credential file is denied", () => {
    expect(verdict(file("Read", "file_path", "C:/Users/dev/.git-credentials"))).toMatchObject({ decision: "deny", rule: "credentials" });
    expect(verdict(file("Edit", "file_path", "/home/dev/.ssh/config"))).toMatchObject({ decision: "deny", rule: "credentials" });
  });

  test("a file tool without a path is denied", () => {
    expect(verdict({ tool_name: "Edit", tool_input: {}, cwd: ROOT })).toMatchObject({ decision: "deny", rule: "malformed-input" });
  });

  test("tools the deny-list does not govern pass", () => {
    expect(verdict({ tool_name: "Grep", tool_input: { pattern: "x" }, cwd: ROOT })).toEqual({ decision: "allow" });
    expect(verdict({ tool_name: "Task", tool_input: { prompt: "x" }, cwd: ROOT })).toEqual({ decision: "allow" });
  });
});

describe("classify: fail closed", () => {
  const malformed: unknown[] = [
    null,
    undefined,
    "git status",
    42,
    [],
    {},
    { tool_name: "Bash" },
    { tool_name: "Bash", tool_input: null },
    { tool_name: "Bash", tool_input: "git status" },
    { tool_name: "Bash", tool_input: {} },
    { tool_name: "Bash", tool_input: { command: 7 } },
    { tool_name: "Bash", tool_input: { command: "git status" }, cwd: 5 },
    { tool_name: 3, tool_input: { command: "git status" } },
    { tool_name: "", tool_input: { command: "git status" } },
    { tool_name: "PowerShell", tool_input: { command: ["git", "status"] } },
  ];
  for (const [index, call] of malformed.entries()) {
    test(`malformed input #${index} is denied`, () => {
      const v = verdict(call);
      expect(v.decision).toBe("deny");
      if (v.decision === "deny") expect(["malformed-input", "internal-error"]).toContain(v.rule);
    });
  }

  test("a broken context is an internal-error deny, not an allow", () => {
    const v = classify(sh("git status") as never, { projectRoot: ROOT } as never);
    expect(v).toMatchObject({ decision: "deny", rule: "internal-error" });
  });

  test("a command nested past the depth cap is denied", () => {
    let cmd = "echo ok";
    for (let i = 0; i < 9; i++) cmd = `bash -c '${cmd.replaceAll("'", "")}'`;
    cmd = `$(${"$(".repeat(8)}echo ok${")".repeat(8)})`;
    expect(verdict(sh(cmd))).toMatchObject({ decision: "deny", rule: "opaque-command" });
  });

  test("a missing cwd falls back to the project root", () => {
    expect(verdict({ tool_name: "Edit", tool_input: { file_path: "tests/protected.test.ts" } })).toMatchObject({ decision: "deny", rule: "protected-test" });
    expect(verdict({ tool_name: "Bash", tool_input: { command: "git status" } })).toEqual({ decision: "allow" });
  });
});

describe("deny-hook", () => {
  const projects: string[] = [];
  const saved = { CLAUDECODE: process.env.CLAUDECODE, CLAUDE_PROJECT_DIR: process.env.CLAUDE_PROJECT_DIR };
  beforeEach(() => {
    delete process.env.CLAUDECODE;
  });
  afterEach(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    while (projects.length) cleanupTestProject(projects.pop());
  });

  function project(withConfig = true): string {
    const pd = createTestProject();
    projects.push(pd);
    writeFileSync(seededStateFile(pd), "# AI-DLC State Tracking\n\n## Project Information\n- **Scope**: feature\n");
    if (withConfig) {
      mkdirSync(join(pd, "aidlc"), { recursive: true });
      writeFileSync(join(pd, "aidlc", "loop.config.json"), JSON.stringify({ protectedTests: ["tests/protected.test.ts"] }));
    }
    return pd;
  }

  const call = (pd: string, command: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ session_id: "sess-1", tool_use_id: "toolu_1", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, cwd: pd, ...extra });

  test("a denied call returns the deny JSON and records LOOP_DELEGATE_DENIED once", () => {
    const pd = project();
    const env = { ...process.env, CLAUDE_PROJECT_DIR: pd };
    const out = runDenyHook(call(pd, "git push --force origin main"), env);
    expect(out.hookSpecificOutput.hookEventName).toBe("PreToolUse");
    expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain("force-push");
    const rows = readLedger(pd);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      key: "deny:sess-1:toolu_1", kind: "LOOP_DELEGATE_DENIED", origin: "agent", runId: "sess-1", data: { rule: "force-push" },
    });
    runDenyHook(call(pd, "git push --force origin main"), env);
    expect(readLedger(pd)).toHaveLength(1);
  });

  test("an allowed call returns allow and writes nothing", () => {
    const pd = project();
    const out = runDenyHook(call(pd, "git status"), { ...process.env, CLAUDE_PROJECT_DIR: pd });
    expect(out.hookSpecificOutput.permissionDecision).toBe("allow");
    expect(readLedger(pd)).toEqual([]);
  });

  test("a protected test from the project's config is denied through the hook", () => {
    const pd = project();
    const out = runDenyHook(call(pd, "echo x > tests/protected.test.ts"), { ...process.env, CLAUDE_PROJECT_DIR: pd });
    expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain("protected-test");
  });

  test("garbage stdin is a deny and does not throw", () => {
    const pd = project();
    const env = { ...process.env, CLAUDE_PROJECT_DIR: pd };
    for (const raw of ["", "not json", "null", "[]", "{\"tool_name\":\"Bash\"}"]) {
      expect(runDenyHook(raw, env).hookSpecificOutput.permissionDecision, raw).toBe("deny");
    }
  });

  test("with no ledger or no intent the denial stands and the hook does not break", () => {
    const pd = createTestProject();
    projects.push(pd);
    mkdirSync(join(pd, "aidlc"), { recursive: true });
    writeFileSync(join(pd, "aidlc", "loop.config.json"), JSON.stringify({ protectedTests: ["tests/protected.test.ts"] }));
    const out = runDenyHook(call(pd, "git push"), { ...process.env, CLAUDE_PROJECT_DIR: pd });
    expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
  });

  test("a missing or invalid loop config makes the hook deny (internal error)", () => {
    const pd = project(false);
    const out = runDenyHook(call(pd, "git status"), { ...process.env, CLAUDE_PROJECT_DIR: pd });
    expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain("internal-error");
    expect(readLedger(pd).map((row) => row.data.rule)).toEqual(["internal-error"]);
  });

  test("as a process a denial prints one JSON line and an allow prints nothing", () => {
    const pd = project();
    const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_PROJECT_DIR: pd };
    delete env.CLAUDECODE;
    const hook = join(import.meta.dir, "..", "..", "dist", "claude", ".claude", "tools", "aidlc-loop", "deny-hook.ts");
    const run = spawnSync("bun", [hook], { input: call(pd, "gh auth token", { tool_use_id: "toolu_proc" }), env, encoding: "utf-8" });
    expect(run.status, run.stderr).toBe(0);
    const parsed = JSON.parse(run.stdout.trim());
    expect(parsed.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(readLedger(pd).map((row) => row.key)).toEqual(["deny:sess-1:toolu_proc"]);
    const ok = spawnSync("bun", [hook], { input: call(pd, "git status", { tool_use_id: "toolu_ok" }), env, encoding: "utf-8" });
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout.trim()).toBe("");
  });
});

describe("deny-hook as a process fails closed with exit code 2", () => {
  const hookSrc = join(import.meta.dir, "..", "..", "dist", "claude", ".claude", "tools", "aidlc-loop", "deny-hook.ts");
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true });
  });

  function hookDir(stubs: Record<string, string>): string {
    const dir = mkdtempSync(join(tmpdir(), "loop-hook-"));
    dirs.push(dir);
    copyFileSync(hookSrc, join(dir, "deny-hook.ts"));
    for (const [name, body] of Object.entries(stubs)) writeFileSync(join(dir, name), body);
    return dir;
  }

  const input = JSON.stringify({ tool_name: "Bash", tool_input: { command: "git status" }, cwd: ROOT });
  const run = (dir: string) => spawnSync("bun", [join(dir, "deny-hook.ts")], { input, encoding: "utf-8", env: { ...process.env, CLAUDE_PROJECT_DIR: dir } });

  test("a module the hook needs that throws on import ends with 2 and a message on stderr", () => {
    const dir = hookDir({
      "config.ts": ["throw new Error('boom at import');", "export const loadLoopConfig = 1;"].join(EOL),
      "deny-list.ts": "export const classify = 1;",
      "ledger.ts": "export const appendOnce = 1;",
      "paths.ts": ["export const LOOP_PROTECTED_RELATIVE = [];", "export const responsesDir = 1;"].join(EOL),
    });
    const result = run(dir);
    expect(result.status, result.stderr).toBe(2);
    expect(result.stderr).toContain("failed closed");
    expect(result.stderr).toContain("boom at import");
  });

  test("a module that is missing ends with 2 as well", () => {
    const result = run(hookDir({}));
    expect(result.status, result.stderr).toBe(2);
    expect(result.stderr).toContain("failed closed");
  });
});
