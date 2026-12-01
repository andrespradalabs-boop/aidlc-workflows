# ADR 0001: Loop Mode as a hardening of autonomy, with a delegated reviewer

> Part of the [AI-DLC documentation](../README.md) · [Loop Mode guide](../fork/loop-mode.md)

- **Status:** Accepted (fork). Decided 2026-11-27 by the architect and the person who owns the fork.
- **Scope:** Construction only, on a plan a person already approved.

## Context

The goal: close Inception by day and find Construction built by morning, with the lots of units reviewed by a stronger model and the person deciding only what gets pushed.

Upstream stops an unattended night in three places: each gate wants a `HUMAN_TURN`, a failed unit sends the work back to a person, and `AskUserQuestion` blocks a session with no timeout.

The original spec proposed to get past the first one by adding a new approval path: `approve --delegate`, a new autonomy value `loop`, an `ask` event with a `delegable` field, and a roster subagent `aidlc-delegate-approver`.

Reading the engine showed that this is not needed. Under `Construction Autonomy Mode: autonomous`, which a person grants with an existing mechanism, Construction gates are already approved without a `HUMAN_TURN` (`autonomyGranted` makes `human_required=false` and the engine emits `GATE_APPROVED` with `Autonomous: "true"`). What upstream lacks is a way for a reviewer to **stop** a batch, plus failure policy, budget, push control, a report and a deny-list.

## Decision

Option C: harden the autonomy that already exists and run it from an external runner. Do not add an approval path.

1. **Predicate that only tightens.** `delegatedGate` (`core/tools/aidlc-loop/gate.ts`) is ORed into `human_required` of the swarm checkpoint. It can turn an autonomous allowance into a wait for a person; it cannot create an allowance, and an error inside it is a refusal. Without `arm.json` it allows and adds nothing, so behaviour is upstream's.
2. **Armed = a file.** `<record>/.aidlc-engine/loop/arm.json`, written by `cli.ts arm` from a person's TTY outside Claude Code. The engine never reads the environment to decide this.
3. **Lot approval needs a bound verdict.** The batch that closes a lot of `gateEveryUoW` units is allowed only with an approving ledger verdict bound to `{batch, units, fingerprint}` (copied from the engine, not computed), the project check at exit 0 and the protected tests intact. A reject is terminal for the run.
4. **The reviewer is a separate process**, `claude -p --model <fable>` (fallback Opus, flagged for human review), read-only, clean context. The runner writes its verdict; nothing inside the builder session can.
5. **The runner never pushes.** Push is requested, then carried out by `scripts/loop/push-runner.ps1`, started by the person, only for `loop/*`, never forced, idempotent. `push.mode` is `never` or `ask`; `auto` is rejected.
6. **Own ledger.** `LOOP_*` events in a JSONL ledger outside `<record>/audit/`. The batch's `GATE_APPROVED` keeps `Autonomous: "true"` and gains `Delegate *` fields.
7. **Deny-list in code**, as a `PreToolUse` hook in a settings overlay (fail closed, exit 2 on any failure), plus a runtime-integrity extension that protects the loop files and tools from the agent.

Engine files touched: two (`core/hooks/runtime-integrity.ts`, `core/tools/aidlc-swarm-checkpoints.ts`), within the spec's limit of three (NFR-01). Fork-only files: `core/tools/aidlc-loop/`, `scripts/loop/`, `docs/fork/`, this ADR, `knip.json`.

## Alternatives considered

- **The spec as written** (`approve --delegate`, `loop` value, `delegable`, roster subagent). Rejected: it adds a second way to approve, touches the state machine, the CLI protocol and the agent roster (the roster change alone breaks about nine inventory tests of the 14 agents), and would sit in permanent conflict with upstream.
- **Making the person's autonomy grant stricter inside the engine** (no runner). Rejected: the reviewer, budget, failure policy and push need a process outside the builder session anyway.

## Consequences

Positive:

- Behaviour with no `arm.json` is upstream's; the rebase surface is two small engine edits.
- The only new thing that can approve is one that already existed, and the new code can only make it refuse more.
- Every approval of a lot is bound to a reviewed fingerprint and a green check, and is traceable in both the ledger and the audit.

Negative and accepted:

- The deny-list is a regex heuristic, not a sandbox, and the agent runs as the same OS user as the person. Anti-tamper and credential isolation are mitigations, not guarantees (see the [limits](../fork/loop-mode.md#8-limits)).
- Batches inside an open lot are not individually reviewed.
- A deny or a reject ends the night; the person re-arms.
- The overlay adds no `permissions.allow`, so the person must provide a Bash allowlist or the night ends by no progress.
- It has not run against a real `claude`; the agent prompt is an assumption.

## Deviations from the spec

| Spec | Here | Why |
|---|---|---|
| FR-07: a blocked unit skips its dependents and the run continues | MVP stops the intent's line (`LOOP_UNIT_BLOCKED`, `LOOP_UNIT_NOT_RUN`; independent units of the same batch land) and moves to the next armed intent. `failure.onBlocked` accepts only `stop-intent` | Continuing past a failed unit under the swarm referee needs at least two more engine files. Phase 2 is an upstream proposal |
| `set-autonomy loop`, `delegable` on `ask` | No new autonomy value, no `delegable` | Upstream `autonomous` already carries the grant; Loop Mode only hardens it |
| Roster subagent `aidlc-delegate-approver` | A separate `claude -p` process, not in the roster | Avoids breaking the agent-inventory tests and keeps the reviewer's context clean |
| Events `UNIT_SKIPPED`, `DELEGATE_DENIED`, `PUSH_DENIED_TIMEOUT` in `<record>/audit/` | `LOOP_*` events in a separate ledger | `UNIT_SKIPPED` already exists upstream with another meaning; the audit gets no new event |
| At most 3 engine files | 2 | |
| `AIDLC_DELEGATE_APPROVER=fable` as the activator | `arm.json`; the env name is only protected from the agent | The engine must not decide on an environment the agent can influence |
| Config `skip-dependents`, GLM, `push.mode: ask` by default | Rejected or not default; own strict `aidlc/loop.config.json` | See above; GLM is out of the MVP |
| Global installer in `~/.claude` (UoW-8c) | Deferred | Needs separate confirmation and clashes with the user's own `aidlc` skill |
| Day-of preconditions the spec did not name | Plan approval per unit off, summary confirmation off, skeleton approved, Verification Command authorized, Guard Policy strict, swarm stage-major, checkpoints on | A night would stall or run unreviewed without them |
| Window start/end as a run limit | Used only to name the night | Caps and stop conditions bound the run |

## Not verified

A real night (AC-02), the zero-diff criterion against the evaluation framework (AC-01; substitute is the upstream suite plus an unarmed `delegatedGate` test), the rebase surface (AC-10; substitute is `git diff --stat`), and that the agent never sees a credential.
