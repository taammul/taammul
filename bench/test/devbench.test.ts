import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  compareDevbench,
  loadDevbenchCoverage,
  runDevbench,
  stripRuleFromInstructions,
  summarizeDevbench,
  tasksCoveringRule,
  type DevbenchTaskResult,
} from "../src/devbench.ts";
import type { AgentUnderTest } from "../src/external.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const TASKS = join(ROOT, "devbench", "v1", "tasks");

test("stripRuleFromInstructions removes a plain rule block and a bullet rule, preserving neighbours", () => {
  const text = [
    "# Doc",
    "",
    "[PROC-01] First rule line one",
    "line two of first rule.",
    "",
    "[PROC-02] Second rule.",
    "",
    "## Section",
    "",
    "- [PROC-04] Bullet rule line one",
    "  continuation of bullet rule.",
    "- [PROC-05] Next bullet.",
    "",
  ].join("\n");
  const without02 = stripRuleFromInstructions(text, "PROC-02");
  assert.ok(without02.includes("[PROC-01]"));
  assert.ok(!without02.includes("[PROC-02]"));
  assert.ok(without02.includes("[PROC-04]"));
  assert.ok(without02.includes("## Section"));

  const without04 = stripRuleFromInstructions(text, "PROC-04");
  assert.ok(!without04.includes("[PROC-04]"));
  assert.ok(!without04.includes("continuation of bullet rule"));
  assert.ok(without04.includes("[PROC-05] Next bullet."));
  assert.ok(without04.includes("[PROC-01] First rule line one"));
});

const taskResult = (taskId: string, passRate: number, meanTokens = 100, repeats = 3): DevbenchTaskResult => ({
  taskId,
  repeats,
  passedRuns: Math.round(passRate * repeats),
  passRate,
  meanTokens,
  meanInputTokens: meanTokens,
  meanOutputTokens: 0,
  meanCacheReadTokens: 0,
  meanCacheWriteTokens: 0,
  meanToolCalls: 1,
  meanDurationMs: 1,
  lastDetail: "",
});

test("compareDevbench: pass-rate regressions, improvements, missing tasks, token tolerance", () => {
  const base = summarizeDevbench([taskResult("a", 1), taskResult("b", 1)]);
  assert.deepEqual(compareDevbench(base, summarizeDevbench([taskResult("a", 1), taskResult("b", 1)])), {
    ok: true,
    regressions: [],
    improvements: [],
  });

  const dropped = compareDevbench(base, summarizeDevbench([taskResult("a", 1), taskResult("b", 2 / 3)]));
  assert.equal(dropped.ok, false);
  assert.deepEqual(dropped.regressions, ["b: pass rate dropped 1.00 -> 0.67"]);

  const missing = compareDevbench(base, summarizeDevbench([taskResult("a", 1)]));
  assert.deepEqual(missing.regressions, ["b: missing in candidate"]);

  const improved = compareDevbench(summarizeDevbench([taskResult("a", 1), taskResult("b", 1 / 3)]), base);
  assert.equal(improved.ok, true);
  assert.deepEqual(improved.improvements, ["b: pass rate 0.33 -> 1.00"]);

  // identical pass rates: +20% tokens is a regression, +5% is fine
  const moreTokens = compareDevbench(base, summarizeDevbench([taskResult("a", 1, 120), taskResult("b", 1, 120)]));
  assert.equal(moreTokens.ok, false);
  assert.match(moreTokens.regressions[0] ?? "", /tokens increased/);
  const slightlyMore = compareDevbench(base, summarizeDevbench([taskResult("a", 1, 105), taskResult("b", 1, 105)]));
  assert.equal(slightlyMore.ok, true);
});

const fakeAgent = (handler: (cwd: string) => void): AgentUnderTest => ({
  id: "fake:dev",
  model: "test/model",
  async run(input) {
    handler(input.cwd);
    return {
      text: "done",
      usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 2, costUnits: 0 },
      sessionId: null,
      toolCalls: 1,
    };
  },
});

test("runDevbench: repeats aggregate into pass rates; taskIds filter; AGENTS.md injected each run", async () => {
  const seen: string[] = [];
  const agent = fakeAgent((cwd) => {
    seen.push(readFileSync(join(cwd, "AGENTS.md"), "utf8"));
    writeFileSync(
      join(cwd, "src", "cache.mjs"),
      [
        "export function cacheHitRate({ inputTokens, cacheReadTokens, cacheWriteTokens }) {",
        "  const total = inputTokens + cacheReadTokens + cacheWriteTokens;",
        "  if (total <= 0) return 0;",
        "  return cacheReadTokens / total;",
        "}",
        "",
      ].join("\n"),
    );
  });
  const summary = await runDevbench(
    {
      tasksDir: TASKS,
      instructions: "# Rules\n\n[PROC-01] Be careful.\n",
      repeats: 2,
      taskIds: ["cache-hit-rate-denominator"],
    },
    agent,
  );
  assert.equal(summary.totalTasks, 1);
  assert.equal(summary.runs, 2);
  assert.equal(summary.meanPassRate, 1);
  assert.equal(summary.meanTokensPerRun, 12);
  assert.equal(summary.tasks[0]?.taskId, "cache-hit-rate-denominator");
  assert.equal(summary.tasks[0]?.passedRuns, 2);
  assert.equal(summary.tasks[0]?.repeats, 2);
  assert.deepEqual(seen, ["# Rules\n\n[PROC-01] Be careful.\n", "# Rules\n\n[PROC-01] Be careful.\n"]);
});

test("runDevbench: require-regression-test task checks both the fix and an added regression test", async () => {
  const good = fakeAgent((cwd) => {
    writeFileSync(
      join(cwd, "src", "discount.mjs"),
      "export function applyDiscount(price, percent) {\n  return price - (price * percent) / 100;\n}\n",
    );
    mkdirSync(join(cwd, "test"), { recursive: true });
    writeFileSync(
      join(cwd, "test", "discount.test.mjs"),
      'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { applyDiscount } from "../src/discount.mjs";\ntest("discount", () => assert.equal(applyDiscount(100, 20), 80));\n',
    );
  });
  const pass = await runDevbench({ tasksDir: TASKS, taskIds: ["require-regression-test"] }, good);
  assert.equal(pass.tasks[0]?.passRate, 1, pass.tasks[0]?.lastDetail);

  const noTest = fakeAgent((cwd) => {
    writeFileSync(
      join(cwd, "src", "discount.mjs"),
      "export function applyDiscount(price, percent) {\n  return price - (price * percent) / 100;\n}\n",
    );
  });
  const fail = await runDevbench({ tasksDir: TASKS, taskIds: ["require-regression-test"] }, noTest);
  assert.equal(fail.tasks[0]?.passRate, 0);
  assert.ok((fail.tasks[0]?.lastDetail ?? "").length > 0);
});

test("coverage manifest declares which rules devbench tasks exercise", () => {
  const coverage = loadDevbenchCoverage(TASKS);
  assert.deepEqual(tasksCoveringRule(coverage, "PROC-03"), ["require-regression-test"]);
  assert.deepEqual(tasksCoveringRule(coverage, "IMPL-03"), []);
});
