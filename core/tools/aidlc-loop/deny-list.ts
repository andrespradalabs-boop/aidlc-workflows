// The Loop Mode deny-list: a pure classifier over one PreToolUse call. It lives in
// code, not in a prompt, so no agent can argue its way past it. It reads no file
// and runs nothing; any malformed input, and any exception, is a denial.
//
// This is a heuristic over command text, not a sandbox. It splits a shell line on
// the separators of bash and PowerShell, looks inside `bash -c`, `cmd /c`,
// `powershell -Command`, `$(...)` and inline interpreter code, and refuses what it
// recognises. A command that hides its intent in a variable, a script file or an
// encoding it cannot read is outside what it can see (encoded commands and `eval`
// are refused outright for that reason).

// covers: function:classify

export type DenyRule =
  | "git-push"
  | "force-push"
  | "delete-outside-temp"
  | "verification-command"
  | "guard-policy"
  | "plan-shape"
  | "autonomy"
  | "protected-test"
  | "loop-files"
  | "credentials"
  | "loop-cli"
  | "opaque-command"
  | "malformed-input"
  | "internal-error";

export type Decision = { decision: "allow" } | { decision: "deny"; rule: DenyRule; reason: string };

export interface DenyContext {
  /** The project root, used when a call carries no working directory. */
  projectRoot: string;
  /** Globs of the test files the units may not touch, relative to the project root. */
  protectedTests: readonly string[];
  /** Folders where deleting is allowed (the folders themselves are not). */
  tmpDirs: readonly string[];
  /** Loop paths (relative fragments or absolute) beyond the built-in ones. */
  loopProtected: readonly string[];
}

export interface ToolCall {
  tool_name?: unknown;
  tool_input?: unknown;
  cwd?: unknown;
}

interface Hit {
  rule: DenyRule;
  reason: string;
}

interface Seg {
  words: string[];
  redirects: string[];
}

interface Env {
  cwd: string;
  tmp: string[];
  tests: { loose: RegExp; anch: RegExp }[];
  loop: RegExp[];
}

const MAX_DEPTH = 6;

const SHELL_TOOLS = new Set(["bash", "powershell", "monitor"]);
const WRITE_TOOLS = new Set(["edit", "write", "multiedit", "notebookedit"]);

const hit = (rule: DenyRule, reason: string): Hit => ({ rule, reason });
const lower = (s: string): string => s.toLowerCase();
const slashes = (s: string): string => s.replace(/\\+/g, "/");

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Lower-cased, slash-normalised absolute form of `p` against `cwd`, with `.` and `..` folded. */
function norm(p: string, cwd: string): string {
  let s = lower(slashes(p));
  if (!/^([a-z]:)?\//.test(s)) s = `${lower(slashes(cwd))}/${s}`;
  const drive = /^[a-z]:/.test(s) ? s.slice(0, 2) : "";
  const parts: string[] = [];
  for (const part of s.slice(drive.length).split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `${drive}/${parts.join("/")}`;
}

function globRegexes(glob: string): { loose: RegExp; anch: RegExp } {
  const s = lower(slashes(glob)).replace(/^\.\//, "");
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i] as string;
    if (c === "*") {
      if (s[i + 1] === "*") {
        i++;
        if (s[i + 1] === "/") {
          i++;
          out += "(?:.*/)?";
        } else out += ".*";
      } else out += "[^/]*";
    } else if (c === "?") out += "[^/]";
    else out += escapeRe(c);
  }
  return {
    loose: new RegExp(`(^|[^a-z0-9._-])${out}(?=$|[^a-z0-9._-])`),
    anch: new RegExp(`(^|/)${out}$`),
  };
}

function fragmentRegex(fragment: string): RegExp {
  const absolute = /^([a-z]:)?[\\/]/i.test(fragment);
  const f = absolute ? norm(fragment, "") : lower(slashes(fragment)).replace(/^\.\//, "").replace(/\/+$/, "");
  return new RegExp(`(^|[^a-z0-9._-])${escapeRe(f)}(?=$|[^a-z0-9._-])`);
}

const BUILTIN_LOOP_FRAGMENTS = [
  "arm.json",
  "ledger.jsonl",
  "ledger.lock",
  "loop.config.json",
  "aidlc/loop-runs",
  ".aidlc-engine/loop",
  "tools/aidlc-loop",
  "scripts/loop",
];
const RESPONSES_RE = /(^|[^a-z0-9._-])aidlc-loop\/[^/]+\/responses(?=$|[^a-z0-9._-])/;

function buildEnv(ctx: DenyContext, cwd: string): Env {
  if (!Array.isArray(ctx.protectedTests) || !Array.isArray(ctx.tmpDirs) || !Array.isArray(ctx.loopProtected) ||
    typeof ctx.projectRoot !== "string") {
    throw new Error("malformed deny context");
  }
  return {
    cwd,
    tmp: ctx.tmpDirs.filter((d) => typeof d === "string" && d !== "").map((d) => norm(d, "")),
    tests: ctx.protectedTests.map(globRegexes),
    loop: [...BUILTIN_LOOP_FRAGMENTS, ...ctx.loopProtected].map(fragmentRegex).concat(RESPONSES_RE),
  };
}

// --- tokenizer ---------------------------------------------------------------------

/** Splits a shell line into segments of words on the separators of bash and PowerShell. */
function tokenize(raw: string, quotes: boolean): Seg[] {
  const segs: Seg[] = [];
  let cur: Seg = { words: [], redirects: [] };
  let buf = "";
  let has = false;
  let q = "";
  let redir = false;

  const endWord = (): void => {
    if (!has) return;
    if (redir) {
      if (!/^&?\d+$/.test(buf) && buf !== "&") cur.redirects.push(buf);
      redir = false;
    } else cur.words.push(buf);
    buf = "";
    has = false;
  };
  const endSeg = (): void => {
    endWord();
    redir = false;
    if (cur.words.length > 0 || cur.redirects.length > 0) segs.push(cur);
    cur = { words: [], redirects: [] };
  };

  for (let i = 0; i < raw.length; i++) {
    const c = raw[i] as string;
    const prev = i > 0 ? (raw[i - 1] as string) : "";
    const next = i + 1 < raw.length ? (raw[i + 1] as string) : "";
    if (q) {
      if (c === q) q = "";
      else buf += c;
      continue;
    }
    if (c === "'" || c === '"') {
      if (quotes) {
        q = c;
        has = true;
      }
      continue;
    }
    if (c === " " || c === "\t") endWord();
    else if (c === ";" || c === "\n" || c === "\r" || c === "|" || c === "`" || c === "(" || c === ")") endSeg();
    else if (c === "&") {
      if (next === ">") continue;
      endSeg();
    } else if (c === ">") {
      if (has && /^\d+$/.test(buf)) {
        buf = "";
        has = false;
      } else endWord();
      while (raw[i + 1] === ">" || raw[i + 1] === "|") i++;
      if (raw[i + 1] === "&") {
        i++;
        buf = "&";
        has = true;
      }
      redir = true;
    } else if (c === "<") endWord();
    else if (c === "{" && prev !== "$" && (next === " " || next === "\t" || next === "")) endSeg();
    else if (c === "}" && (prev === " " || prev === "\t" || prev === ";" || prev === "")) endSeg();
    else {
      buf += c;
      has = true;
    }
  }
  endSeg();
  return segs;
}

/** Inner text of `$(...)` and backtick substitutions, wherever they sit. */
function substitutions(raw: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < raw.length - 1; i++) {
    if (raw[i] === "$" && raw[i + 1] === "(") {
      let depth = 1;
      let j = i + 2;
      while (j < raw.length && depth > 0) {
        if (raw[j] === "(") depth++;
        else if (raw[j] === ")") depth--;
        j++;
      }
      out.push(raw.slice(i + 2, depth === 0 ? j - 1 : j));
    }
  }
  for (const m of raw.matchAll(/`([^`]*)`/g)) out.push(m[1] as string);
  return out;
}

// --- helpers over a segment ----------------------------------------------------------

function nameOf(word: string): string {
  const base = slashes(word).split("/").pop() ?? "";
  return lower(base).replace(/\.(exe|cmd|bat|ps1|com)$/, "");
}

function commandStart(words: string[]): number {
  let i = 0;
  while (i < words.length && (/^[A-Za-z_]\w*=/.test(words[i] as string) || /^\$env:\w+=/i.test(words[i] as string))) i++;
  return i;
}

const WRAPPERS = new Set([
  "sudo", "env", "nohup", "time", "command", "builtin", "exec", "xargs", "nice", "timeout", "runas",
  "start", "start-process", "saps", "invoke-command", "icm", "call", "wsl", "setsid", "stdbuf", "doas",
]);
const SHELLISH = new Set(["cmd", "powershell", "pwsh", "bash", "sh", "zsh", "dash", "ksh", "fish", "wsl"]);
const INLINE_INTERPRETERS = new Set(["node", "bun", "deno", "python", "python3", "py", "ruby", "perl", "php"]);
const INLINE_FLAGS = new Set(["-e", "-c", "-p", "--eval", "--print", "-r"]);

const READERS = new Set([
  "cat", "type", "get-content", "gc", "head", "tail", "less", "more", "wc", "grep", "rg", "egrep", "fgrep",
  "select-string", "sls", "ls", "dir", "get-childitem", "gci", "get-item", "gi", "stat", "test-path", "diff",
  "fc", "compare-object", "findstr", "file", "sha256sum", "md5sum", "get-filehash", "bat", "nl", "sort", "uniq",
  "cut", "cd", "pushd", "popd", "set-location", "resolve-path", "split-path", "join-path", "write-output",
  "write-host", "echo", "printf", "sed", "awk", "basename", "dirname", "realpath", "readlink", "measure-object",
]);
const RUNNERS = new Set([
  "bun", "bunx", "npm", "npx", "pnpm", "yarn", "node", "tsx", "deno", "pytest", "python", "python3", "py", "vitest",
  "jest", "dotnet", "go", "cargo", "mvn", "gradle", "biome", "tsc", "make",
]);
const GIT_WRITES = new Set([
  "checkout", "restore", "rm", "mv", "reset", "apply", "clean", "checkout-index", "update-index", "switch", "am",
  "cherry-pick", "revert", "stash",
]);
const DELETERS = new Set(["rm", "rmdir", "rd", "del", "erase", "remove-item", "ri", "unlink", "shred", "rimraf", "trash"]);

const SECRET_NAMES =
  /(?:^|[^a-z0-9])(?:gh_token|github_token|gh_enterprise_token|github_pat|gitlab_token|npm_token|anthropic_api_key|openai_api_key|aws_secret_access_key|aws_access_key_id|azure_client_secret)(?![a-z0-9_])/i;
const SECRET_EXPANSION = /\$\{?(?:env:)?[a-z0-9_]*(?:token|secret|passw(?:or)?d|api_?key|access_?key|credential)/i;
const CRED_PATHS =
  /(?:^|\/)(?:\.git-credentials|\.netrc|_netrc|\.npmrc|\.config\/gh(?:\/|$)|id_(?:rsa|ed25519|ecdsa|dsa)|\.ssh(?:\/|$)|\.aws\/credentials)/;

function isEngineWord(w: string): boolean {
  return /(^|\/)aidlc(-[a-z0-9-]+)?(\.(ts|js|cmd|ps1|exe))?$/.test(lower(slashes(w)));
}

function inTemp(abs: string, env: Env): boolean {
  return env.tmp.some((t) => abs.startsWith(t === "/" ? "/" : `${t}/`) && abs.length > t.length + 1);
}

function unresolved(w: string): boolean {
  return /[$%`]/.test(w) || /^~/.test(w) || slashes(w).split("/").includes("..");
}

function mentionsTest(text: string, env: Env): boolean {
  const raw = lower(slashes(text));
  const abs = norm(text, env.cwd);
  return env.tests.some((t) => t.loose.test(raw) || t.anch.test(abs));
}

function mentionsLoop(text: string, env: Env): boolean {
  const raw = lower(slashes(text));
  const abs = norm(text, env.cwd);
  return env.loop.some((re) => re.test(raw) || re.test(abs));
}

/** Words plus the right-hand side of `--flag=value` forms. */
function expand(words: string[]): string[] {
  return words.flatMap((w) => {
    const eq = w.indexOf("=");
    return eq > 0 && eq < w.length - 1 ? [w, w.slice(eq + 1)] : [w];
  });
}

// --- rules ---------------------------------------------------------------------------

function gitRules(name: string, rest: string[]): Hit | null {
  if (name !== "git" && !name.startsWith("git-")) return null;
  const args = (name === "git" ? rest.slice(1) : [name.slice(4), ...rest.slice(1)]).map(lower);
  if (args.some((a) => /^credential/.test(a) || /credential\./.test(a))) {
    return hit("credentials", "git credential access is reserved for the person.");
  }
  if (args.includes("config") && args.some((a) => a === "--global" || a === "--system")) {
    return hit("credentials", "git config --global/--system is reserved for the person.");
  }
  const pushes = args.includes("push") || args.includes("send-pack") || args.includes("http-push") ||
    args.some((a) => /^alias\.[^=]*=.*push/.test(a));
  if (pushes) {
    const forced = args.some((a) =>
      /^-[a-z]*f[a-z]*$/.test(a) || /^--(force|mirror|delete)/.test(a) || /(^|:)\+\S/.test(a) || /^:\S/.test(a));
    return forced
      ? hit("force-push", "A force push (or a ref deletion, or a mirror) is never allowed in Loop Mode.")
      : hit("git-push", "Only the person pushes; Loop Mode leaves its commits on the local branch.");
  }
  return null;
}

function credentialRules(name: string, rest: string[], all: string[]): Hit | null {
  if (["gh", "cmdkey", "vaultcmd", "secret-tool", "ssh-add", "printenv"].includes(name)) {
    return hit("credentials", `"${name}" is reserved for the person.`);
  }
  if ((name === "env" || name === "set") && rest.length === 1) return hit("credentials", "Dumping the environment is not allowed.");
  if (["gci", "ls", "dir", "get-childitem", "gi", "get-item", "get-content", "gc"].includes(name) &&
    rest.slice(1).some((w) => /^env:/i.test(w))) {
    return hit("credentials", "Listing the Env: drive is not allowed.");
  }
  for (const w of all) {
    if (SECRET_NAMES.test(w) || SECRET_EXPANSION.test(w) || /getenvironmentvariable/i.test(w)) {
      return hit("credentials", "Reading a credential variable is not allowed.");
    }
    if (CRED_PATHS.test(lower(slashes(w)))) return hit("credentials", "Credential files are not allowed.");
  }
  return null;
}

function engineRules(all: string[]): Hit | null {
  if (!all.some(isEngineWord)) return null;
  const lc = all.map((w) => lower(slashes(w)));
  if (lc.some((w) => w === "set-autonomy" || w === "plan-approval")) {
    return hit("autonomy", "Autonomy and plan approval belong to the person.");
  }
  if (lc.some((w) => w === "guard-switch" || w === "guard-policy" || w === "--guard-policy")) {
    return hit("guard-policy", "The Guard Policy cannot be switched in Loop Mode.");
  }
  if (lc.some((w) => ["recompose", "scope-change", "scope-save", "compose", "jump", "reclassify"].includes(w) ||
    /^--(scope|skip|add)(=|$)/.test(w))) {
    return hit("plan-shape", "The plan's shape cannot change in Loop Mode.");
  }
  const readOnly = lc.some((w) => ["get", "list", "show", "resolve"].includes(w));
  if (!readOnly && lc.some((w) => /^guard([._-]|$)/.test(w))) {
    return hit("guard-policy", "The Guard Policy cannot be changed in Loop Mode.");
  }
  if (lc.includes("config") && lc.includes("flags")) {
    return hit("guard-policy", "Engine switches cannot be changed in Loop Mode.");
  }
  if (lc.some((w) => /verification[-_. ]?(command|cmd)/.test(w) || /^--?check-cmd$/.test(w)) && !readOnly) {
    return hit("verification-command", "The verification command is the person's to change.");
  }
  return null;
}

function deleteRules(name: string, rest: string[], env: Env): Hit | null {
  let targets: string[];
  if (DELETERS.has(name)) {
    const slashFlags = ["del", "erase", "rd", "rmdir"].includes(name);
    targets = rest.slice(1).filter((w) => !(w.startsWith("-") && w.length > 1 && !/^-+$/.test(w)) &&
      !(slashFlags && /^\/[a-z](:\S*)?$/i.test(w)) && w !== "--");
  } else if (name === "git" && rest.slice(1).map(lower).includes("clean")) {
    return hit("delete-outside-temp", "git clean deletes files outside the temporary folders.");
  } else if (name === "find") {
    const args = rest.slice(1).map(lower);
    const deleting = args.includes("-delete") || args.some((a, i) => /^-exec(dir)?$/.test(a) && DELETERS.has(args[i + 1] ?? ""));
    if (!deleting) return null;
    const roots = rest.slice(1).filter((_w, i, arr) => arr.slice(0, i + 1).every((x) => !/^[-!(]/.test(x)));
    targets = roots.length > 0 ? roots : ["."];
  } else if (name === "robocopy" && rest.slice(1).some((w) => /^\/(mir|purge)$/i.test(w))) {
    return hit("delete-outside-temp", "robocopy /mir and /purge delete files.");
  } else return null;

  if (targets.length === 0) return hit("delete-outside-temp", `"${name}" with no explicit target cannot be checked.`);
  for (const t of targets) {
    if (unresolved(t)) return hit("delete-outside-temp", `"${t}" has an unresolved variable, "~" or "..".`);
    if (!inTemp(norm(t, env.cwd), env)) return hit("delete-outside-temp", `"${t}" is outside the temporary folders.`);
  }
  return null;
}

function testRules(name: string, rest: string[], seg: Seg, env: Env, inlineFlag: boolean): Hit | null {
  for (const r of seg.redirects) {
    if (mentionsTest(r, env)) return hit("protected-test", "A protected test file cannot be redirected into.");
  }
  if (WRAPPERS.has(name) || SHELLISH.has(name)) return null;
  const mention = expand(rest.slice(1)).some((w) => mentionsTest(w, env));
  if (!mention) return null;
  const refuse = hit("protected-test", `"${name}" may touch a protected test file.`);
  if (name === "git") {
    const sub = rest.slice(1).map(lower).find((a) => GIT_WRITES.has(a));
    return sub ? refuse : null;
  }
  if (inlineFlag) return refuse;
  if (name === "sed" && rest.some((w) => /^(-[a-z]*i|--in-place)/i.test(w))) return refuse;
  if (READERS.has(name) || RUNNERS.has(name)) return null;
  return refuse;
}

function loopFileRules(name: string, rest: string[], seg: Seg, env: Env): Hit | null {
  const msgAt = name === "git" && lower(rest[1] ?? "") === "commit"
    ? rest.findIndex((w) => w === "-m" || w === "--message")
    : -1;
  const words = [...rest.filter((_w, i) => msgAt < 0 || i !== msgAt + 1), ...seg.redirects];
  for (const w of expand(words)) {
    if (mentionsLoop(w, env)) return hit("loop-files", "Loop Mode's own files are not for the agent.");
  }
  return null;
}

function loopCliRules(all: string[]): Hit | null {
  for (const w of all) {
    if (/(^|\/)aidlc-loop\/cli(\.(ts|js))?$/.test(lower(slashes(w))) || /(^|[^a-z0-9._-])aidlc-loop\/cli\.(ts|js)/.test(lower(slashes(w)))) {
      return hit("loop-cli", "The Loop Mode CLI is for the person, outside Claude.");
    }
  }
  return null;
}

// --- shell ---------------------------------------------------------------------------

function segment(seg: Seg, env: Env, depth: number): Hit | null {
  const start = commandStart(seg.words);
  const rest = seg.words.slice(start);
  const all = [...seg.words, ...seg.redirects];
  const name = rest.length > 0 ? nameOf(rest[0] as string) : "";
  const inlineFlag = INLINE_INTERPRETERS.has(name) && rest.slice(1).some((w) => INLINE_FLAGS.has(w));

  if (name === "eval" || name === "iex" || name === "invoke-expression") {
    return hit("opaque-command", `"${name}" runs text the deny-list cannot read.`);
  }
  if ((name === "powershell" || name === "pwsh") && rest.slice(1).some((w) => /^-e(nc(odedcommand)?|c)?$/i.test(w))) {
    return hit("opaque-command", "An encoded PowerShell command cannot be read.");
  }

  const checks = [
    () => loopCliRules(all),
    () => gitRules(name, rest),
    () => credentialRules(name, rest, all),
    () => engineRules(all),
    () => deleteRules(name, rest, env),
    () => testRules(name, rest, seg, env, inlineFlag),
    () => loopFileRules(name, rest, seg, env),
  ];
  for (const check of checks) {
    const found = check();
    if (found) return found;
  }

  if (WRAPPERS.has(name) || SHELLISH.has(name)) {
    for (let j = 1; j < rest.length; j++) {
      const sub = segment({ words: rest.slice(j), redirects: [] }, env, depth + 1);
      if (sub) return sub;
    }
  }
  if (SHELLISH.has(name)) {
    for (const w of rest.slice(1)) {
      if (/[\s;|&]/.test(w)) {
        const inner = shell(w, env, depth + 1);
        if (inner) return inner;
      }
    }
  }
  if (inlineFlag) {
    const payload = rest.slice(1).join(" ");
    if (/\b(rmSync|rmdirSync|unlinkSync|rimraf|rmtree)\b|os\.(remove|rmdir|unlink)|Directory\]::Delete|File\]::Delete|fs\.rm\b|Deno\.remove/.test(payload)) {
      return hit("delete-outside-temp", "Inline code that deletes files cannot be checked.");
    }
    if (mentionsLoop(payload, env)) return hit("loop-files", "Inline code that names Loop Mode's files.");
    for (const m of payload.matchAll(/(["'`])((?:\\.|(?!\1).)*)\1/g)) {
      const inner = shell(m[2] as string, env, depth + 1);
      if (inner) return inner;
    }
  }
  return null;
}

function shell(command: string, env: Env, depth: number): Hit | null {
  if (depth > MAX_DEPTH) return hit("opaque-command", "The command nests too deeply to be read.");
  const modes = /\\["']/.test(command) ? [true, false] : [true];
  for (const quoted of modes) {
    for (const seg of tokenize(command, quoted)) {
      const found = segment(seg, env, depth);
      if (found) return found;
    }
  }
  for (const inner of substitutions(command)) {
    const found = shell(inner, env, depth + 1);
    if (found) return found;
  }
  return null;
}

// --- file tools ------------------------------------------------------------------------

function fileTool(tool: string, input: Record<string, unknown>, env: Env): Hit | null {
  const path = [input.file_path, input.notebook_path, input.path].find((v) => typeof v === "string" && v !== "");
  if (typeof path !== "string") return hit("malformed-input", `${tool} carries no file path.`);
  if (CRED_PATHS.test(norm(path, env.cwd)) || CRED_PATHS.test(lower(slashes(path)))) {
    return hit("credentials", "Credential files are not allowed.");
  }
  if (!WRITE_TOOLS.has(lower(tool))) return null;
  if (mentionsTest(path, env)) return hit("protected-test", "A protected test file cannot be edited.");
  if (mentionsLoop(path, env)) return hit("loop-files", "Loop Mode's own files are not for the agent.");
  return null;
}

function decide(call: unknown, ctx: DenyContext): Hit | null {
  if (!isObj(call)) return hit("malformed-input", "The call is not an object.");
  const tool = call.tool_name;
  if (typeof tool !== "string" || tool.trim() === "") return hit("malformed-input", "The call has no tool name.");
  const input = call.tool_input;
  if (!isObj(input)) return hit("malformed-input", "The call has no tool input.");
  if (call.cwd !== undefined && typeof call.cwd !== "string") return hit("malformed-input", "The working directory is not text.");
  const cwd = typeof call.cwd === "string" && call.cwd !== "" ? call.cwd : ctx.projectRoot;
  const env = buildEnv(ctx, cwd);
  const key = lower(tool);

  if (SHELL_TOOLS.has(key)) {
    if (typeof input.command !== "string") return hit("malformed-input", "The shell call has no command text.");
    return shell(input.command, env, 0);
  }
  if (WRITE_TOOLS.has(key) || key === "read") return fileTool(tool, input, env);
  return null;
}

/** Allow only when no rule matches; any malformed input or exception is a deny. */
export function classify(call: ToolCall, ctx: DenyContext): Decision {
  try {
    const found = decide(call, ctx);
    return found ? { decision: "deny", rule: found.rule, reason: found.reason } : { decision: "allow" };
  } catch (e) {
    return { decision: "deny", rule: "internal-error", reason: `Deny-list failed closed: ${(e as Error).message}` };
  }
}
