// covers: hook:aidlc-state-transition-guard, hook:aidlc-plan-approval-guard
//
// Loop Mode's files and its approver variable belong to the person and the
// external runner. The runtime-integrity check refuses the agent's writes to the
// arm record, the ledger, the config, the reports, the push answers and the
// installed loop tools, and refuses setting AIDLC_DELEGATE_APPROVER; ordinary
// project files stay writable.

import { describe, expect, test } from "bun:test";
import { runtimeIntegrityViolationKind } from "../../dist/claude/.claude/hooks/runtime-integrity.ts";
import { HARNESS_CONTROL_NAME } from "../../dist/claude/.claude/tools/aidlc-loop/paths.ts";

const CWD = "/work/proj";
const RECORD = "aidlc/spaces/default/intents/260925-login";

function kind(tool_name: string, tool_input: Record<string, unknown>): string | null {
  return runtimeIntegrityViolationKind({ hook_event_name: "PreToolUse", tool_name, tool_input, cwd: CWD });
}

const write = (file_path: string) => kind("Write", { file_path, content: "x" });
const bash = (command: string) => kind("Bash", { command });

describe("loop files are refused to Write", () => {
  test.each([
    `${CWD}/${RECORD}/.aidlc-engine/loop/arm.json`,
    `${CWD}/${RECORD}/.aidlc-engine/loop/ledger.jsonl`,
    `${CWD}/aidlc/loop.config.json`,
    `${CWD}/aidlc/loop-runs/2026-11-27/loop-report.md`,
    `${CWD}/.claude/tools/aidlc-loop/deny-hook.ts`,
    "C:\\Users\\me\\AppData\\Local\\aidlc-loop\\0123456789abcdef\\responses\\req-1.json",
    "/home/me/.local/aidlc-loop/0123456789abcdef/responses/req-1.json",
  ])("%s", (path) => {
    expect(write(path)).not.toBeNull();
  });

  test("Edit and a relative path are refused too", () => {
    expect(kind("Edit", { file_path: "aidlc/loop.config.json", old_string: "a", new_string: "b" })).not.toBeNull();
    expect(write(`${RECORD}/.aidlc-engine/loop/arm.json`)).not.toBeNull();
  });

  test("a shell redirect into a loop file is refused", () => {
    expect(bash(`echo {} > ${RECORD}/.aidlc-engine/loop/arm.json`)).not.toBeNull();
    expect(bash("echo {} > aidlc/loop.config.json")).not.toBeNull();
  });
});

describe("AIDLC_DELEGATE_APPROVER", () => {
  test.each([
    '$env:AIDLC_DELEGATE_APPROVER="fable"',
    "export AIDLC_DELEGATE_APPROVER=fable",
    "AIDLC_DELEGATE_APPROVER=fable bun x.ts",
    "setx AIDLC_DELEGATE_APPROVER fable",
  ])("setting it is refused: %s", (command) => {
    expect(bash(command)).not.toBeNull();
  });

  test("the hook's spelling matches the name loop paths.ts exports", () => {
    expect(HARNESS_CONTROL_NAME).toBe("AIDLC_DELEGATE_APPROVER");
    expect(bash(`export ${HARNESS_CONTROL_NAME}=fable`)).not.toBeNull();
  });

  test("merely mentioning it in a read is allowed", () => {
    expect(bash("grep -n AIDLC_DELEGATE_APPROVER README.md")).toBeNull();
  });
});

describe("unrelated writes stay allowed", () => {
  test.each([
    `${CWD}/src/app.ts`,
    `${CWD}/aidlc/notes.md`,
    `${CWD}/${RECORD}/.aidlc-engine/other.json`,
    `${CWD}/.claude/tools/other-folder/x.ts`,
  ])("%s", (path) => {
    expect(write(path)).toBeNull();
  });
});
