// PreToolUse hook of Loop Mode: reads the call from stdin, asks the deny-list, and
// prints the harness's permission decision. A denial is also recorded in the loop
// ledger as LOOP_DELEGATE_DENIED (best effort: a missing ledger never changes the
// decision). Any internal error is a denial. The host treats a hook that exits with a
// code other than 2 as a non-blocking error and lets the call through, so nothing here
// may escape as an uncaught error: the modules this hook needs are loaded inside a
// guard, and a failure of the load or of `main` ends the process with code 2 and a
// message on stderr.

// covers: function:runDenyHook, function:main

import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import type { loadLoopConfig as LoadLoopConfig } from "./config.ts";
import type { DenyContext, classify as Classify } from "./deny-list.ts";
import type { appendOnce as AppendOnce } from "./ledger.ts";
import type { LOOP_PROTECTED_RELATIVE as ProtectedRelative, responsesDir as ResponsesDir } from "./paths.ts";
import type { LoopEvent } from "./types.ts";

interface Deps {
  loadLoopConfig: typeof LoadLoopConfig;
  classify: typeof Classify;
  appendOnce: typeof AppendOnce;
  LOOP_PROTECTED_RELATIVE: typeof ProtectedRelative;
  responsesDir: typeof ResponsesDir;
}

// Loaded here, not with static imports, so that a module that cannot load is caught
// below instead of killing the process with the runtime's own exit code.
let deps: Deps | null = null;
let loadFailure: string | null = null;
try {
  const [config, denyList, ledger, paths] = await Promise.all([
    import("./config.ts"),
    import("./deny-list.ts"),
    import("./ledger.ts"),
    import("./paths.ts"),
  ]);
  deps = {
    loadLoopConfig: config.loadLoopConfig,
    classify: denyList.classify,
    appendOnce: ledger.appendOnce,
    LOOP_PROTECTED_RELATIVE: paths.LOOP_PROTECTED_RELATIVE,
    responsesDir: paths.responsesDir,
  };
} catch (e) {
  loadFailure = (e as Error).message;
}

function need(): Deps {
  if (deps === null) throw new Error(`the hook's modules did not load: ${loadFailure ?? "unknown"}`);
  return deps;
}

export interface HookOutput {
  hookSpecificOutput: {
    hookEventName: "PreToolUse";
    permissionDecision: "allow" | "deny";
    permissionDecisionReason: string;
  };
}

function output(decision: "allow" | "deny", reason: string): HookOutput {
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: decision, permissionDecisionReason: reason } };
}

function tmpDirs(env: NodeJS.ProcessEnv): string[] {
  return [tmpdir(), env.TEMP, env.TMP, env.TMPDIR, "/tmp"].filter((d): d is string => typeof d === "string" && d !== "");
}

function context(pd: string, env: NodeJS.ProcessEnv): DenyContext {
  const d = need();
  return {
    projectRoot: pd,
    protectedTests: d.loadLoopConfig(pd).protectedTests,
    tmpDirs: tmpDirs(env),
    loopProtected: [...d.LOOP_PROTECTED_RELATIVE, d.responsesDir(pd, env)],
  };
}

function record(pd: string, input: Record<string, unknown> | null, raw: string, rule: string, reason: string): void {
  try {
    const session = typeof input?.session_id === "string" && input.session_id !== "" ? input.session_id : "unknown";
    const toolUse = typeof input?.tool_use_id === "string" && input.tool_use_id !== ""
      ? input.tool_use_id
      : createHash("sha256").update(raw).digest("hex").slice(0, 16);
    const toolInput = input?.tool_input;
    const command = toolInput !== null && typeof toolInput === "object" && typeof (toolInput as { command?: unknown }).command === "string"
      ? ((toolInput as { command: string }).command).slice(0, 300)
      : undefined;
    const event: LoopEvent = {
      v: 1,
      key: `deny:${session}:${toolUse}`,
      kind: "LOOP_DELEGATE_DENIED",
      at: new Date().toISOString(),
      runId: session,
      origin: "agent",
      data: {
        rule,
        reason,
        tool: typeof input?.tool_name === "string" ? input.tool_name : null,
        ...(rule === "credentials" || command === undefined ? {} : { command }),
      },
    };
    need().appendOnce(pd, event, { writer: "agent" });
  } catch {
    // No armed intent, no ledger or a lock that would not take: the denial stands without a record.
  }
}

/** Decides one call from its raw stdin text; the ledger write is the only side effect. */
export function runDenyHook(raw: string, env: NodeJS.ProcessEnv = process.env): HookOutput {
  let input: Record<string, unknown> | null = null;
  let pd = env.CLAUDE_PROJECT_DIR || process.cwd();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      input = parsed as Record<string, unknown>;
      if (!env.CLAUDE_PROJECT_DIR && typeof input.cwd === "string" && input.cwd !== "") pd = input.cwd;
    }
    const verdict = need().classify(input ?? {}, context(pd, env));
    if (verdict.decision === "allow") return output("allow", "Loop Mode deny-list: no rule matched.");
    record(pd, input, raw, verdict.rule, verdict.reason);
    return output("deny", `Loop Mode deny-list (${verdict.rule}): ${verdict.reason}`);
  } catch (e) {
    const reason = `The hook failed closed: ${(e as Error).message}`;
    record(pd, input, raw, "internal-error", reason);
    return output("deny", `Loop Mode deny-list (internal-error): ${reason}`);
  }
}

export async function main(raw?: string, env: NodeJS.ProcessEnv = process.env): Promise<HookOutput> {
  let text = raw;
  if (text === undefined) {
    try {
      text = await Bun.stdin.text();
    } catch {
      text = "";
    }
  }
  const out = runDenyHook(text, env);
  // Only a denial is printed. An allow stays silent so that the host's own permission
  // prompts and the user's global guards still apply: this hook may only tighten.
  if (out.hookSpecificOutput.permissionDecision === "deny") process.stdout.write(`${JSON.stringify(out)}\n`);
  return out;
}

/** The end of a hook that could not decide: code 2 blocks the call, the message goes to stderr. */
function exitBlocked(e: unknown): never {
  process.stderr.write(`Loop Mode deny-hook failed closed: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(2);
}

if (import.meta.main) {
  process.on("uncaughtException", exitBlocked);
  process.on("unhandledRejection", exitBlocked);
  try {
    need();
    await main();
  } catch (e) {
    exitBlocked(e);
  }
}
