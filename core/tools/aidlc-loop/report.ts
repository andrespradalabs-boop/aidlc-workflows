// The morning report of Loop Mode (FR-11): one markdown file per run date that
// turns the ledger into the six sections the person reads first, plus a three
// line summary for the notification. buildSnapshot and the renderers are pure;
// only writeReport touches the disk, and rewriting yields the same bytes.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loopRunsDir } from "./paths.ts";
import type { BudgetSessionData, LoopEvent, PushRequestedData } from "./types.ts";

export const REPORT_FILE_NAME = "loop-report.md";

const ASSUMPTION_PREFIX = "ASSUMPTION:";

export interface PendingPush {
  requestId: string;
  branch: string;
  commits: string[];
  diffLink: string;
}

export interface ReviewGate {
  gate: string;
  approver: string;
  reasons: string[];
}

export interface AssumptionRow {
  unit: string;
  detail: string;
}

export interface UnitIssue {
  unit: string;
  kind: "blocked" | "not-run";
  error: string;
  attempts: number | null;
}

export interface ApprovedGate {
  gate: string;
  /** One line: the first reason Fable gave. */
  reason: string;
}

export interface Usage {
  fableGatesUsed: number;
  fableGatesQuota: number;
  usd: number;
  turns: number;
  durationMin: number;
}

export interface ReportSnapshot {
  /** Local run date, YYYY-MM-DD. */
  date: string;
  /** Project root the push command points at. */
  projectDir: string;
  /** Where the report is written, for the summary's link. */
  reportPath: string;
  pushes: PendingPush[];
  needsHumanReview: ReviewGate[];
  assumptions: AssumptionRow[];
  unitIssues: UnitIssue[];
  approvedByFable: ApprovedGate[];
  usage: Usage;
}

export interface SnapshotExtra {
  date: string;
  projectDir: string;
  reportPath: string;
  /** `budget.fableGatesPerNight` of the config. */
  fableGatesQuota: number;
}

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function strList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/** A double-quoted PowerShell argument: a path with spaces stays one argument, and `$` or a backtick stays literal. */
function psQuote(text: string): string {
  return `"${text.replace(/`/g, "``").replace(/\$/g, "`$").replace(/"/g, "`\"")}"`;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Folds the ledger into what the report shows. Pure: same events and extra, same snapshot. */
export function buildSnapshot(events: readonly LoopEvent[], extra: SnapshotExtra): ReportSnapshot {
  const requested = new Map<string, PendingPush>();
  const settled = new Set<string>();
  const needsHumanReview: ReviewGate[] = [];
  const assumptions: AssumptionRow[] = [];
  const unitIssues: UnitIssue[] = [];
  const approvedByFable: ApprovedGate[] = [];
  let fableGatesUsed = 0;
  let usd = 0;
  let turns = 0;
  let durationMs = 0;

  for (const ev of events) {
    const d = ev.data;
    switch (ev.kind) {
      case "LOOP_PUSH_REQUESTED": {
        const data = d as Partial<PushRequestedData>;
        const requestId = str(data.requestId, ev.key);
        requested.set(requestId, {
          requestId,
          branch: str(data.branch),
          commits: strList(data.commits),
          diffLink: str(data.diffLink),
        });
        break;
      }
      case "LOOP_PUSH_DONE":
      case "LOOP_PUSH_DENIED":
      case "LOOP_PUSH_DENIED_TIMEOUT":
        settled.add(str(d.requestId, ev.key));
        break;
      case "LOOP_GATE_VERDICT": {
        const gate = str(d.gate, ev.key);
        const approver = ev.approver ?? "";
        const reasons = strList(d.reasons);
        if (approver === "fable") fableGatesUsed++;
        if (d.verdict !== "approve") break;
        if (d.needsHumanReview === true || approver === "opus") {
          needsHumanReview.push({ gate, approver, reasons });
        } else if (approver === "fable") {
          approvedByFable.push({ gate, reason: oneLine(reasons[0] ?? "") });
        }
        break;
      }
      case "LOOP_ASSUMPTION": {
        const detail = oneLine(str(d.detail));
        if (detail.startsWith(ASSUMPTION_PREFIX)) assumptions.push({ unit: str(d.unit), detail });
        break;
      }
      case "LOOP_UNIT_BLOCKED":
        unitIssues.push({
          unit: str(d.unit, ev.key),
          kind: "blocked",
          error: oneLine(str(d.error)),
          attempts: typeof d.attempts === "number" ? d.attempts : null,
        });
        break;
      case "LOOP_UNIT_NOT_RUN":
        unitIssues.push({
          unit: str(d.unit, ev.key),
          kind: "not-run",
          error: oneLine(str(d.error) || (str(d.blockedBy) ? `depends on ${str(d.blockedBy)}` : "")),
          attempts: null,
        });
        break;
      case "LOOP_BUDGET_SESSION":
        usd += num((d as Partial<BudgetSessionData>).costUsd);
        turns += num((d as Partial<BudgetSessionData>).numTurns);
        durationMs += num((d as Partial<BudgetSessionData>).durationMs);
        break;
      default:
        break;
    }
  }

  return {
    date: extra.date,
    projectDir: extra.projectDir,
    reportPath: extra.reportPath,
    pushes: [...requested.values()].filter((push) => !settled.has(push.requestId)),
    needsHumanReview,
    assumptions,
    unitIssues,
    approvedByFable,
    usage: {
      fableGatesUsed,
      fableGatesQuota: extra.fableGatesQuota,
      usd: Math.round(usd * 10000) / 10000,
      turns,
      durationMin: Math.round(durationMs / 60000),
    },
  };
}

function section(title: string, lines: string[]): string[] {
  return [`## ${title}`, "", ...(lines.length > 0 ? lines : ["None."]), ""];
}

/** The full markdown report, sections in the order the spec fixes. */
export function renderReport(snapshot: ReportSnapshot): string {
  const out: string[] = [`# Loop report ${snapshot.date}`, ""];

  out.push(
    ...section(
      "Push pendientes",
      snapshot.pushes.flatMap((push) => [
        `- Branch \`${push.branch}\` (request ${push.requestId})`,
        ...push.commits.map((commit) => `  - ${oneLine(commit)}`),
        `  - Diff: ${push.diffLink === "" ? "n/a" : push.diffLink}`,
        `  - Approve: \`powershell -NoProfile -File scripts/loop/push-runner.ps1 -Project ${psQuote(snapshot.projectDir)} -RequestId ${psQuote(push.requestId)} -Approve\``,
      ]),
    ),
  );

  out.push(
    ...section(
      "Gates con NEEDS_HUMAN_REVIEW",
      snapshot.needsHumanReview.map(
        (g) => `- ${g.gate}: approved by ${g.approver || "unknown"} without Fable${g.reasons.length > 0 ? ` (${oneLine(g.reasons.join("; "))})` : ""}`,
      ),
    ),
  );

  out.push(...section("Supuestos de producto", snapshot.assumptions.map((a) => `- ${a.unit === "" ? "" : `${a.unit}: `}${a.detail}`)));

  out.push(
    ...section(
      "Unidades bloqueadas y omitidas",
      snapshot.unitIssues.map((u) => {
        const label = u.kind === "blocked" ? "LOOP_UNIT_BLOCKED" : "LOOP_UNIT_NOT_RUN";
        const attempts = u.attempts === null ? "" : `, attempts: ${u.attempts}`;
        return `- ${u.unit} [${label}]${attempts}${u.error === "" ? "" : `, error: ${u.error}`}`;
      }),
    ),
  );

  out.push(...section("Unidades aprobadas por Fable", snapshot.approvedByFable.map((g) => `- ${g.gate}: ${g.reason === "" ? "no reason given" : g.reason}`)));

  const u = snapshot.usage;
  out.push(
    ...section("Consumo", [
      `- Fable gates: ${u.fableGatesUsed} of ${u.fableGatesQuota}`,
      `- USD: ${u.usd}`,
      `- Turns: ${u.turns}`,
      `- Duration: ${u.durationMin} min`,
    ]),
  );

  return `${out.join("\n").trimEnd()}\n`;
}

/** Three lines for the notification: outcome, what needs the person, and the report link. */
export function summary3(snapshot: ReportSnapshot): string {
  const blocked = snapshot.unitIssues.filter((u) => u.kind === "blocked").length;
  const notRun = snapshot.unitIssues.length - blocked;
  return [
    `Loop ${snapshot.date}: ${snapshot.approvedByFable.length} gates approved by Fable, ${snapshot.needsHumanReview.length} need human review.`,
    `Units blocked: ${blocked}, not run: ${notRun}. Pending pushes: ${snapshot.pushes.length}. Assumptions: ${snapshot.assumptions.length}.`,
    `Report: ${snapshot.reportPath}`,
  ].join("\n");
}

/** Where the report for `date` lives. */
export function reportPath(pd: string, date: string): string {
  return join(loopRunsDir(pd, date), REPORT_FILE_NAME);
}

/** Writes the report; an unchanged file is left alone, so a rerun is a no-op. Returns the path. */
export function writeReport(pd: string, snapshot: ReportSnapshot): string {
  const path = reportPath(pd, snapshot.date);
  const text = renderReport(snapshot);
  mkdirSync(loopRunsDir(pd, snapshot.date), { recursive: true });
  if (existsSync(path) && readFileSync(path, "utf-8") === text) return path;
  writeFileSync(path, text, "utf-8");
  return path;
}
