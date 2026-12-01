# Loop Mode (fork)

> Part of the [AI-DLC documentation](../README.md) · [ADR 0001](../adr/0001-loop-mode-delegated-approver.md) · [State Machine](../reference/12-state-machine.md) · [Hooks and Tools](../reference/06-hooks-and-tools.md)

> **Status: fork feature, not upstream.** Loop Mode lives in `core/tools/aidlc-loop/`, `scripts/loop/` and two small edits to the engine. It has only been exercised against a fake `claude` binary. Read [What is not verified](#what-is-not-verified) before trusting a real night to it.

Loop Mode lets Construction run unattended overnight. The person closes Inception by day; at night a separate runner builds the units, a clean-context reviewer (Fable, falling back to Opus) must approve every lot of units before the engine lets it through, and the person decides in the morning what, if anything, gets pushed.

---

## 1. Design in one page

Upstream already approves Construction gates without a `HUMAN_TURN` when the person has granted `Construction Autonomy Mode: autonomous` (the engine sets `human_required=false` and emits `GATE_APPROVED` with `Autonomous: "true"`). What was missing is not a way to skip the person; it is a way to **stop** a batch that should not pass, plus failure policy, budget, push control and a report.

So Loop Mode is a **hardening of autonomy**, not a new approval path (option C of the [ADR](../adr/0001-loop-mode-delegated-approver.md)):

- **It runs on top of upstream autonomy.** The person grants autonomy with the existing mechanism; Loop Mode adds no new autonomy value.
- **`delegatedGate` only tightens.** The swarm checkpoint (`core/tools/aidlc-swarm-checkpoints.ts`) ORs a predicate, `delegatedGate` (`core/tools/aidlc-loop/gate.ts`), into `human_required`. It can turn "autonomous allow" into "wait for a person". It can never turn a refusal into an allowance, and any error inside it is a refusal.
- **Armed means a file exists.** "Armed" is `<record>/.aidlc-engine/loop/arm.json`, written by `cli.ts arm` from a person's TTY outside Claude Code. The engine never reads the environment to decide. **Without `arm.json` the predicate allows and adds nothing: behaviour is upstream's.**
- **Closing a lot needs a bound verdict.** When armed, a batch that closes a lot (every `gateEveryUoW` units, default 3, or the last batch) is allowed only if the ledger holds an approving verdict bound to that batch, its exact unit list and its fingerprint, with the project check at exit 0 and the protected tests intact. Otherwise the batch goes back to waiting for a person.
- **The reviewer is not a roster agent.** It is a separate read-only `claude -p --model <fable>` process. The runner (not the agent) records its verdict.
- **Nothing the agent can write counts as approval.** The builder session resumes the workflow; the engine itself emits `GATE_APPROVED` once a runner-written verdict is on the ledger.
- **The runner never pushes.** At most it requests a push; the person carries it out.

Two files of the engine change: `core/hooks/runtime-integrity.ts` (protects the loop files, the loop tools and `AIDLC_DELEGATE_APPROVER` from the agent) and `core/tools/aidlc-swarm-checkpoints.ts` (calls `delegatedGate`, adds `Delegate *` fields to `GATE_APPROVED`). `knip.json` is the only other tracked file touched.

---

## 2. Preconditions

`cli.ts arm` refuses, listing every unmet item, unless all of these hold:

| Precondition | Why |
|---|---|
| The person has granted autonomy (`AUTONOMY_MODE_SET`, `autonomous`, with a Message Id) | The grant is the person's; the arm record pins it |
| `Construction Execution: swarm`, `Construction Iteration: stage-major` | Lots and batches come from the swarm DAG |
| Construction Checkpoints enabled and applying | Without them no gate runs and no reviewer is called |
| A human-authorized Verification Command on record | The check the reviewer may not argue with |
| Plan approval per unit **off**, summary confirmation **off** | They would wait for a person all night |
| Walking skeleton approved (when on) | The skeleton is always a human gate |
| No unit built or approved inline other than the skeleton | The engine could approve such a unit without the reviewer |
| Guard Policy `strict` | |
| Branch is not `main`, `master`, `develop` or detached | |
| Working tree clean outside `aidlc/` | |
| Every `protectedTests` file committed at `HEAD` | Their git blob ids are the baseline |
| `claude` found on `PATH` | Its absolute path is recorded |
| `aidlc/loop.config.json` valid | See [Configuration](#4-configuration) |

Arming is approximate on a few points (skeleton, plan-approval and summary checks); `gate.ts` re-checks the dangerous ones at every gate.

---

## 3. Arm and disarm

Both run **only from your own terminal, outside Claude Code**:

```powershell
bun .claude\tools\aidlc-loop\cli.ts arm    --project C:\work\app
bun .claude\tools\aidlc-loop\cli.ts disarm --project C:\work\app
bun .claude\tools\aidlc-loop\cli.ts status --project C:\work\app
```

`arm` and `disarm` refuse when `CLAUDECODE` is set, when `AIDLC_UNATTENDED` is set, or when there is no interactive TTY; there is no non-interactive form. `arm` makes you type the intent name. It records: the intent, the autonomy grant, the SHA-256 of `loop.config.json`, the git blob id of each protected test, the branch, the absolute `claude` path, the approver model, and a digest of the installed `aidlc-loop/` tools. **Re-arm after reinstalling or updating the tools**, and after any config change; both invalidate the recorded digests.

---

## 4. Configuration

`aidlc/loop.config.json` is loaded strictly: an unknown key, an unsupported value or a missing file refuses to start. The spec's `loop.config.example.json` is not loadable as is: its `failure.onBlocked: "skip-dependents"` is rejected, and `protectedTests` (required here) is missing. Use the values below; `push.mode: "ask"` is accepted but start with `"never"`.

```json
{
  "gateEveryUoW": 3,
  "approver": { "model": "fable", "fallbackModel": "opus" },
  "stageAnswerer": { "model": "opus" },
  "budget": { "fableGatesPerNight": 3, "maxBudgetUsd": 40, "maxTurns": 600, "maxUsdPerGate": 3 },
  "failure": { "maxRetries": 3, "onBlocked": "stop-intent" },
  "push": { "mode": "never", "timeoutMin": 30, "onTimeout": "deny", "notify": [] },
  "stopHookBlockCap": 40,
  "window": { "start": "23:00", "end": "06:30", "tz": "America/Bogota" },
  "protectedTests": ["tests/integration/checkout.test.ts"]
}
```

| Key | Meaning / limits |
|---|---|
| `gateEveryUoW` | Units per lot, integer 1 to 20 (default 3). A batch is never split |
| `approver.model` / `fallbackModel` | Claude models only (`fable`, `opus`, `sonnet`, `haiku`, or a `claude-*` name). GLM is rejected |
| `stageAnswerer.model` | Model of the builder session (not a separate answerer process) |
| `budget.fableGatesPerNight` | Fable gates per night; when spent, Opus reviews and the gate is flagged Needs Human Review (default 3) |
| `budget.maxBudgetUsd`, `maxTurns` | Caps summed over the night's sessions; reaching either stops the night cleanly |
| `budget.maxUsdPerGate` | Cost assumed for a reviewer session whose cost could not be read |
| `failure.maxRetries` | Retries of a failing unit (default 3) |
| `failure.onBlocked` | Only `stop-intent`. `skip-dependents` is rejected ([limit](#fr-07-is-cut-down)) |
| `push.mode` | `never` or `ask`. `auto` is rejected. Use `never` for the first nights |
| `push.onTimeout` | Only `deny` |
| `window.*` | Used **only** to name the night ([limit](#the-window-only-names-the-night)) |
| `protectedTests` | Required, at least one project-relative path, no `..` |

---

## 5. A night

```powershell
.\scripts\loop\aidlc-loop-night.ps1 -Project C:\work\app
```

Run it from your own terminal or Task Scheduler. It refuses when `CLAUDECODE` or `AIDLC_UNATTENDED` is set and calls `cli.ts run`. Exit codes: `0` finished, `1` stopped early (read the report), `2` refused to start, `3` tampering detected.

The runner, in order:

1. Refuses unless armed, the config and tools digests match `arm.json`, and the checkout is on the armed branch.
2. Derives a deterministic `runId` (`night-<date>-<intent>`), writes `LOOP_RUN_STARTED`, and fixes in memory the hashes of `arm.json`, the config, the settings overlay, the tools and every ledger line.
3. Loops over sessions. Before each one it re-verifies those hashes and the audit trail; any mismatch writes `LOOP_TAMPER_DETECTED` and stops with no push request.
4. Starts a builder session (`claude -p` with a settings overlay holding the deny-hook, `--strict-mcp-config`, `--disallowedTools AskUserQuestion`, `--permission-mode acceptEdits`, per-session turn and USD caps, and an environment stripped of push credentials).
5. When a batch closes a lot, takes the check result, the protected-test digests and the diff **from one immutable commit**, asks the reviewer, and writes `LOOP_GATE_VERDICT`. The `{batch, units, fingerprint}` triple is copied from `swarm-checkpoint`, never computed.
6. Resumes the builder; the engine approves (or not).
7. Stops on: the work finished, budget, a denial, a blocked unit, a reject, no progress for two sessions, tampering, or an error.
8. Writes the report, and, only if `push.mode` allows and the branch is `loop/*` with new commits, **requests** a push.

Sessions are idempotent: rerunning a night recomputes spend from the ledger and never duplicates events or verdicts.

### Budget

Spend is summed per `runId` and per session id from `LOOP_BUDGET_SESSION` events (reviewer sessions included; an unreadable cost counts as `maxUsdPerGate`). USD is checked first, then turns. Unreadable result JSON stops the night. The Fable quota counts gates of this night only.

### Reviewer

A separate process with read-only tools (`Read,Grep,Glob`), a clean environment and no MCP. The answer must match a strict JSON schema; anything else is no verdict, which is a rejection. The reviewer is not invoked when the check is red or the protected tests moved. Quota exhausted: Opus reviews, and the verdict carries Needs Human Review.

---

## 6. Push

`push.mode: "never"` (the default; keep it for the first three nights) means no push is ever requested. With `"ask"`, the runner writes a request and notifies (file notifier; WhatsApp is a stub). It does not push.

You push, from your own terminal:

```powershell
.\scripts\loop\push-runner.ps1 -Project C:\work\app -RequestId "<runId>:loop/<name>:<sha12>" -Approve
```

`push-runner.ps1` writes your answer under `%LOCALAPPDATA%\aidlc-loop\<projectHash>\responses`, asks `cli.ts push-check`, and pushes only on a matching, in-time, clean approval. It pushes `loop/*` branches only, never forces, never sends tags, compares the head SHA of the request with the branch tip, and is idempotent (`push-record` writes `LOOP_PUSH_DONE` once). A branch with an open `ASSUMPTION`, a Needs Human Review verdict or a rejected gate needs an explicit `-Override`. A "deny" is never overridable. No answer by the deadline is `LOOP_PUSH_DENIED_TIMEOUT`.

---

## 7. Report and ledger

The morning report is `aidlc/loop-runs/<date>/loop-report.md` (what was built, gates and who approved them, assumptions, blocked units, usage, pending pushes). Rebuild it with `cli.ts report [--date YYYY-MM-DD]`.

The ledger is `<record>/.aidlc-engine/loop/ledger.jsonl`, append-only JSONL, one event per dedup key, separate from `<record>/audit/`. Event kinds: `LOOP_RUN_STARTED`, `LOOP_RUN_ENDED`, `LOOP_GATE_VERDICT`, `LOOP_DELEGATE_DENIED`, `LOOP_ASSUMPTION`, `LOOP_UNIT_BLOCKED`, `LOOP_UNIT_NOT_RUN`, `LOOP_PUSH_REQUESTED`, `LOOP_PUSH_APPROVED`, `LOOP_PUSH_DONE`, `LOOP_PUSH_DENIED`, `LOOP_PUSH_DENIED_TIMEOUT`, `LOOP_BUDGET_SESSION`, `LOOP_BUDGET_EXHAUSTED`, `LOOP_NOTIFY_SENT`, `LOOP_TAMPER_DETECTED`. The upstream audit gains no new event: the batch's `GATE_APPROVED` keeps `Autonomous: "true"` and adds `Delegate Approver`, `Delegate Model`, `Delegate Verdict`, `Delegate Lot`, `Loop Run` (and `Needs Human Review`). Filter person from agent with `Autonomous` and those fields.

---

## 8. Limits

This is the section to read twice. Loop Mode reduces risk; it does not remove it.

### The deny-list is a regex, not a sandbox

`deny-list.ts` classifies one tool call at a time by reading command text. It splits on bash and PowerShell separators, looks inside `bash -c`, `cmd /c`, `powershell -Command`, `$(...)` and inline interpreter code, refuses encoded commands and `eval`, and fails closed on malformed input or any internal error. It cannot see what a command hides. Known bypasses (from the G2 review) are accepted limits, not bugs to be fixed by adding regexes:

- Obfuscated tokens: `git p\ush`, `$g push` through a variable, backtick escapes.
- In-place writers that are not an edit tool: `awk -i inplace`, `sort -o`, `git apply`.
- Running a script file (`bun script.ts`) whose content the hook never sees.
- MCP tools (the overlay passes `--strict-mcp-config`, so run night sessions with no MCP servers).
- Editing `settings.local.json`, and `set-construction-checkpoints`.

The real mitigations are: no MCP, no push credentials in the session, the settings overlay, the digests re-checked before every session, and the person reading the report. Treat the deny-list as a seatbelt.

### NFR-04 is a mitigation, not a guarantee

"No push credentials in the agent's environment" holds for the *process environment* the runner builds (it strips known token names, anything that looks like a secret, askpass and the credential helper). The agent still runs as **the same Windows user** as you: it could in principle reach your credential manager, your SSH agent files or `~/.git-credentials`. There is no separation of users. Verified: the environment the runner hands over. Not verified: that the agent can never see a credential.

### Tamper detection can be evaded by a same-user agent

- `CLAUDECODE` can be deleted by a child process, so "refuses inside Claude Code" is a guard against accidents, not an adversary.
- The ledger is not authenticated. The runner's anti-tamper baseline is taken in memory at start. **On a resume of a night the baseline is read from the ledger as it then stands, so a line forged before the resume is accepted as baseline.** Disarming and the digests are likewise only as strong as file permissions between you and the agent, which are the same.

### A denial ends the night (sticky)

Any `LOOP_DELEGATE_DENIED` in the run (even a benign `rm -rf dist`) makes `delegatedGate` refuse every later batch and the runner stops with `delegate-denied`. This fails closed on purpose. Re-arm and rerun.

### A reject is terminal for the run

A reject verdict for a batch is not lifted by a later approval of another fingerprint; every later batch stays refused and a rerun of that night refuses to start. You re-arm after reading why. Clean, but there is no automatic "fix and try again" inside a night.

### Intermediate batches have no verdict

Batches that do not close a lot are allowed without a reviewer (they are ordinary upstream autonomy). Review happens once per `gateEveryUoW` units (3 by default). Up to a lot's worth of unreviewed work exists at any moment; the diff of the whole lot is what the reviewer sees. Lower `gateEveryUoW` to review more often (1 is the strictest).

### FR-07 is cut down

The spec asked a failed unit to skip only its dependents and continue with the independent ones. Under the swarm referee this cannot be done without touching at least two more engine files. The MVP **stops the intent's line**: the failed unit is `LOOP_UNIT_BLOCKED`, its not-run dependents `LOOP_UNIT_NOT_RUN` (independent units of the same batch still land), and the runner moves on to the next armed intent. `failure.onBlocked` accepts only `stop-intent`. Phase 2 is an upstream proposal.

### The window only names the night

`window.start/end/tz` are used by `nightDate` to compute the `runId` (a window crossing midnight belongs to the day it started). **Nothing stops a session at the window end**; the caps and the stop conditions do. Start it from Task Scheduler at the hour you want and rely on the budget to bound it.

### Session permissions: the overlay adds no `permissions.allow`

The settings overlay contains only the deny-hook. It deliberately does not grant permissions. With `--permission-mode acceptEdits`, file edits are accepted but **Bash is not**: if your own settings have no matching Bash allow rules, `claude -p` will deny every Bash call (the engine's `bun` commands, `git`, the check), nothing progresses, and the night ends with `no-progress` after two idle sessions. You must decide the allowlist; Loop Mode will not widen your permissions for you.

A minimal list to consider in the project's `.claude/settings.local.json` (verify each against the commands your project uses; this is a recommendation, not a tested set):

```json
{
  "permissions": {
    "allow": [
      "Bash(git status:*)",
      "Bash(git diff:*)",
      "Bash(git log:*)",
      "Bash(git add:*)",
      "Bash(git commit:*)",
      "Bash(git rev-parse:*)",
      "Bash(bun .claude/tools/aidlc-orchestrate.ts:*)",
      "Bash(<your verification command>)"
    ]
  }
}
```

Trade-offs: `Bash(bun:*)` is simpler but also lets the agent run any script (see the deny-list bypasses). Do not allow `git push`, `gh`, `rm`, or anything that touches `aidlc/loop.config.json` or `.aidlc-engine/loop/`. The deny-hook still classifies every call even when permissions allow it.

### The agent prompt is an untested assumption

`DEFAULT_AGENT_PROMPT` in `runner.ts` ("resume the workflow, build the next batch, stop when a verdict is needed, never ask, never push") has never run against a real `claude`. Whether the model resumes the AI-DLC workflow from that text, stops cleanly at a pending verdict and reports `ASSUMPTION:` lines as expected is unknown. Expect to tune it on the first supervised nights.

---

## What is not verified

| Item | State |
|---|---|
| AC-02, a real night | Not run. Only a fake `claude` was used |
| AC-01, zero behavioural diff when disarmed, against the evaluation framework | The framework is not in the tree. Substitute: the upstream suite plus a test that `delegatedGate` unarmed equals upstream |
| AC-10, small rebase surface | Substitute is `git diff --stat` showing only the two engine `.ts` files |
| The agent never sees credentials | Not verifiable here (see NFR-04) |
| The agent prompt and the permission behaviour of real `claude -p` | Assumed, not tested |
| Hook semantics of `--settings` overlays summing with user hooks | Documentation only, not exercised on a real session |
| Full upstream suite on a clean baseline | The baseline taken during development was not clean; T13 redoes it |

First nights: `push.mode: "never"`, supervise the first one, read `loop-report.md` and the ledger before the next.
