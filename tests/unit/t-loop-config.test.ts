// covers: function:loadLoopConfig, function:parseLoopConfig, function:loopConfigSha256

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadLoopConfig, loopConfigSha256, parseLoopConfig } from "../../dist/claude/.claude/tools/aidlc-loop/config.ts";
import { cleanupTestProject, createTestProject } from "../harness/fixtures.ts";

const projects: string[] = [];
afterEach(() => {
  while (projects.length) cleanupTestProject(projects.pop());
});

function project(config?: unknown, raw?: string): string {
  const pd = createTestProject();
  projects.push(pd);
  if (config !== undefined || raw !== undefined) {
    mkdirSync(join(pd, "aidlc"), { recursive: true });
    writeFileSync(join(pd, "aidlc", "loop.config.json"), raw ?? JSON.stringify(config));
  }
  return pd;
}

const MIN = { protectedTests: ["tests/protected.test.ts"] };

describe("loadLoopConfig", () => {
  test("a minimal file gets the defaults, with push never", () => {
    const cfg = loadLoopConfig(project(MIN));
    expect(cfg.push.mode).toBe("never");
    expect(cfg.push.timeoutMin).toBe(30);
    expect(cfg.failure.onBlocked).toBe("stop-intent");
    expect(cfg.budget.maxUsdPerGate).toBe(3);
    expect(cfg.budget.fableGatesPerNight).toBe(3);
    expect(cfg.gateEveryUoW).toBe(3);
    expect(cfg.approver).toEqual({ model: "fable", fallbackModel: "opus" });
    expect(cfg.stageAnswerer.model).toBe("opus");
    expect(cfg.window).toEqual({ start: "23:00", end: "06:30", tz: "America/Bogota" });
    expect(cfg.protectedTests).toEqual(MIN.protectedTests);
  });

  test("explicit values are kept and push ask is accepted", () => {
    const cfg = loadLoopConfig(project({
      ...MIN,
      gateEveryUoW: 2,
      budget: { fableGatesPerNight: 1, maxUsdPerGate: 5, maxBudgetUsd: 10, maxTurns: 50 },
      push: { mode: "ask", timeoutMin: 10, onTimeout: "deny", notify: ["whatsapp"] },
      failure: { maxRetries: 1, onBlocked: "stop-intent" },
    }));
    expect(cfg.push).toEqual({ mode: "ask", timeoutMin: 10, onTimeout: "deny", notify: ["whatsapp"] });
    expect(cfg.budget).toEqual({ fableGatesPerNight: 1, maxUsdPerGate: 5, maxBudgetUsd: 10, maxTurns: 50 });
    expect(cfg.gateEveryUoW).toBe(2);
    expect(cfg.failure.maxRetries).toBe(1);
  });

  test("a missing file refuses", () => {
    expect(() => loadLoopConfig(project())).toThrow(/not found/);
  });

  test("invalid JSON refuses", () => {
    expect(() => loadLoopConfig(project(undefined, "{nope"))).toThrow(/not valid JSON/);
  });

  test("an unknown top-level or nested key refuses", () => {
    expect(() => loadLoopConfig(project({ ...MIN, surprise: 1 }))).toThrow(/unknown key "surprise"/);
    expect(() => loadLoopConfig(project({ ...MIN, push: { mode: "ask", extra: true } }))).toThrow(/unknown key "push.extra"/);
  });

  test("push mode auto is never accepted", () => {
    expect(() => loadLoopConfig(project({ ...MIN, push: { mode: "auto" } }))).toThrow(/"auto" is never allowed/);
    expect(() => loadLoopConfig(project({ ...MIN, push: { mode: "yolo" } }))).toThrow(/"never" or "ask"/);
  });

  test("onBlocked skip-dependents is refused with a clear message", () => {
    expect(() => loadLoopConfig(project({ ...MIN, failure: { onBlocked: "skip-dependents" } })))
      .toThrow(/skip-dependents.*not supported in the MVP.*stop-intent/);
  });

  test("a GLM or non-Claude model is refused", () => {
    expect(() => loadLoopConfig(project({ ...MIN, stageAnswerer: { model: "glm-4.6" } })))
      .toThrow(/GLM no soportado en el MVP/);
    expect(() => loadLoopConfig(project({ ...MIN, approver: { model: "gpt-5" } }))).toThrow(/only Claude models/);
    expect(loadLoopConfig(project({ ...MIN, stageAnswerer: { model: "claude-opus-4-1" } })).stageAnswerer.model)
      .toBe("claude-opus-4-1");
  });

  test("protectedTests is required, non-empty and project-relative", () => {
    expect(() => loadLoopConfig(project({}))).toThrow(/protectedTests/);
    expect(() => loadLoopConfig(project({ protectedTests: [] }))).toThrow(/protectedTests/);
    expect(() => loadLoopConfig(project({ protectedTests: ["../outside.test.ts"] }))).toThrow(/project-relative/);
    expect(() => loadLoopConfig(project({ protectedTests: ["C:/abs.test.ts"] }))).toThrow(/project-relative/);
  });

  test("numbers outside their range refuse", () => {
    expect(() => loadLoopConfig(project({ ...MIN, budget: { maxUsdPerGate: 0 } }))).toThrow(/maxUsdPerGate/);
    expect(() => loadLoopConfig(project({ ...MIN, gateEveryUoW: 0 }))).toThrow(/gateEveryUoW/);
    expect(() => loadLoopConfig(project({ ...MIN, window: { start: "25:00" } }))).toThrow(/window.start/);
    expect(() => loadLoopConfig(project({ ...MIN, window: { tz: "Mars/Olympus" } }))).toThrow(/time zone/);
  });
});

describe("parseLoopConfig and loopConfigSha256", () => {
  test("a non-object refuses", () => {
    expect(() => parseLoopConfig([])).toThrow(/JSON object/);
  });

  test("the digest follows the file bytes", () => {
    const pd = project(MIN);
    const first = loopConfigSha256(pd);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(loopConfigSha256(pd)).toBe(first);
    writeFileSync(join(pd, "aidlc", "loop.config.json"), JSON.stringify({ ...MIN, gateEveryUoW: 4 }));
    expect(loopConfigSha256(pd)).not.toBe(first);
  });
});

describe("gateEveryUoW has a ceiling", () => {
  test("accepts 1 through 20 and refuses 0, 21, fractions and text", () => {
    for (const ok of [1, 3, 20]) expect(parseLoopConfig({ ...MIN, gateEveryUoW: ok }).gateEveryUoW).toBe(ok);
    for (const bad of [0, 21, 100, 2.5, "3", null]) {
      expect(() => parseLoopConfig({ ...MIN, gateEveryUoW: bad }), String(bad)).toThrow(/gateEveryUoW.*1 to 20|gateEveryUoW.*>= 1/);
    }
    expect(() => parseLoopConfig({ ...MIN, gateEveryUoW: 21 })).toThrow(/from 1 to 20/);
  });
});
