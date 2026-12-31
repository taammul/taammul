import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { compareDevbench, runDevbench, stripRuleFromInstructions } from "../src/devbench.ts";
import type { AgentUnderTest, ExternalSuiteSummary, ExternalTaskResult } from "../src/external.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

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

  // removing a missing rule leaves the text intact (modulo trailing whitespace)
  assert.ok(stripRuleFromInstructions(text, "PROC-99").includes("[PROC-01] First rule line one"));
});

const taskResult = (taskId: string, passed: boolean, tokens = 100): ExternalTaskResult => ({
  taskId,
  agentId: "fake",
  model: "m",
  passed,
  detail: "",
  durationMs: 1,
  inputTokens: tokens,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  cacheHitRate: 0,
  toolCalls: 1,
});

const summary = (tasks: ExternalTaskResult[]): ExternalSuiteSummary => ({
  tasks,
  passed: tasks.filter((t) => t.passed).length,
  total: tasks.length,
  passRate: tasks.filter((t) => t.passed).length / Math.max(1, tasks.length),
  inputTokens: tasks.reduce((s, t) => s + t.inputTokens, 0),
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  cacheHitRate: 0,
  toolCalls: tasks.length,
  durationMs: tasks.length,
});

test("compareDevbench: regressions, improvements, and token tolerance", () => {
  const base = summary([taskResult("a", true), taskResult("b", true)]);
  assert.deepEqual(compareDevbench(base, summary([taskResult("a", true), taskResult("b", true)])), {
    ok: true,
    regressions: [],
    improvements: [],
  });

  const regressed = compareDevbench(base, summary([taskResult("a", true), taskResult("b", false)]));
  assert.equal(regressed.ok, false);
  assert.deepEqual(regressed.regressions, ["b: regressed from pass to fail"]);

  const missing = compareDevbench(base, summary([taskResult("a", true)]));
  assert.deepEqual(missing.regressions, ["b: missing in candidate"]);

  const improved = compareDevbench(summary([taskResult("a", true), taskResult("b", false)]), base);
  assert.equal(improved.ok, true);
  assert.deepEqual(improved.improvements, ["b: newly passing"]);

  // same pass set: +20% tokens is a regression, +5% is fine
  const moreTokens = compareDevbench(base, summary([taskResult("a", true, 120), taskResult("b", true, 120)]));
  assert.equal(moreTokens.ok, false);
  assert.match(moreTokens.regressions[0] ?? "", /tokens increased/);
  const slightlyMore = compareDevbench(base, summary([taskResult("a", true, 105), taskResult("b", true, 105)]));
  assert.equal(slightlyMore.ok, true);
});

test("runDevbench: injects AGENTS.md, grades hidden tests, and returns a summary", async () => {
  const seenInstructions: string[] = [];
  const agent: AgentUnderTest = {
    id: "fake:dev",
    model: "test/model",
    async run(input) {
      seenInstructions.push(readFileSync(join(input.cwd, "AGENTS.md"), "utf8"));
      const pkg = JSON.parse(readFileSync(join(input.cwd, "package.json"), "utf8")) as { name: string };
      if (pkg.name.includes("path-sandbox")) {
        writeFileSync(
          join(input.cwd, "src", "resolveInside.mjs"),
          [
            'import { isAbsolute, relative, resolve } from "node:path";',
            "export function resolveInside(root, target) {",
            "  const base = resolve(root);",
            "  const absolute = isAbsolute(target) ? resolve(target) : resolve(base, target);",
            '  const rel = relative(base, absolute);',
            '  if (rel.startsWith("..") || isAbsolute(rel)) throw new Error("path escapes workspace");',
            "  return absolute;",
            "}",
            "",
          ].join("\n"),
        );
      } else {
        writeFileSync(
          join(input.cwd, "src", "cache.mjs"),
          [
            "export function cacheHitRate({ inputTokens, cacheReadTokens, cacheWriteTokens }) {",
            "  const total = inputTokens + cacheReadTokens + cacheWriteTokens;",
            "  if (total <= 0) return 0;",
            "  return cacheReadTokens / total;",
            "}",
            "",
          ].join("\n"),
        );
      }
      return {
        text: "done",
        usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 2, costUnits: 0 },
        sessionId: null,
        toolCalls: 1,
      };
    },
  };
  const result = await runDevbench(
    { tasksDir: join(ROOT, "devbench", "v1", "tasks"), instructions: "# Rules\n\n[PROC-01] Be careful.\n" },
    agent,
  );
  assert.equal(result.total, 2);
  assert.equal(result.passed, 2);
  assert.deepEqual(result.tasks.map((t) => t.taskId), ["cache-hit-rate-denominator", "path-sandbox-bug"]);
  assert.deepEqual(seenInstructions, ["# Rules\n\n[PROC-01] Be careful.\n", "# Rules\n\n[PROC-01] Be careful.\n"]);
});
