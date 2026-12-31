// Ablation pass (PROC-07): drop a rule from the instruction bundle, run the dev
// bench (with repeats) on the tasks that cover that rule, compare against a
// baseline report, and record lastAblated/effect.
//   pnpm ablate --rules PROC-03 --baseline ledger/devbench/<report>.json [--repeats 3]
// Rules without coverage in devbench/v1/coverage.json are skipped ("uncovered").

import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  compareDevbench,
  loadDefaultInstructions,
  loadDevbenchCoverage,
  runDevbench,
  stripRuleFromInstructions,
  summarizeDevbench,
  tasksCoveringRule,
  type DevbenchSummary,
} from "../bench/src/devbench.ts";
import { openCodeAgent, taammulCliAgent } from "../bench/src/external.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
const valueOf = (flag: string): string | undefined => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
};
const ruleIds = (valueOf("--rules") ?? "").split(",").map((id) => id.trim()).filter((id) => id !== "");
if (ruleIds.length === 0) {
  console.error("usage: pnpm ablate --rules PROC-03,REV-02 [--baseline <report.json>] [--arm taammul] [--model id] [--repeats 3]");
  process.exit(2);
}
const arm = valueOf("--arm") ?? "taammul";
const model = valueOf("--model") ?? process.env["TAAMMUL_EXTERNAL_MODEL"] ?? "opencode-go/deepseek-v4.1-flash";
const repeatsArg = Number.parseInt(valueOf("--repeats") ?? "3", 10);
const repeats = Number.isFinite(repeatsArg) && repeatsArg > 0 ? repeatsArg : 3;
const tasksDir = join(root, "devbench", "v1", "tasks");
const coverage = loadDevbenchCoverage(tasksDir);

const baselinePath =
  valueOf("--baseline") ?? (() => {
    const dir = join(root, "ledger", "devbench");
    const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")).sort() : [];
    return files.length > 0 ? join(dir, files[files.length - 1] as string) : undefined;
  })();
if (baselinePath === undefined || !existsSync(baselinePath)) {
  console.error("no baseline devbench report found (run pnpm devbench --repeats 3 first)");
  process.exit(2);
}
const baseline = JSON.parse(readFileSync(baselinePath, "utf8")) as DevbenchSummary;
if (!Array.isArray(baseline.tasks)) {
  console.error("baseline report is in the old format (no task pass rates); re-run pnpm devbench --repeats 3");
  process.exit(2);
}
const instructions = loadDefaultInstructions(root);
const agent = arm === "taammul" ? taammulCliAgent({ model }) : openCodeAgent({ model, agent: valueOf("--agent") ?? "build" });
const rulesPath = join(root, "ledger", "rules.jsonl");
const rules = readFileSync(rulesPath, "utf8")
  .split("\n")
  .filter((line) => line.trim() !== "")
  .map((line) => JSON.parse(line) as Record<string, unknown>);

for (const ruleId of ruleIds) {
  const covered = tasksCoveringRule(coverage, ruleId);
  if (covered.length === 0) {
    const entry = {
      ts: new Date().toISOString(),
      ruleId,
      arm,
      model,
      baseline: baselinePath.replace(root, ""),
      effect: "uncovered",
      note: "no devbench task declares coverage for this rule (devbench/v1/coverage.json); not eligible for ablation-based pruning",
    };
    appendFileSync(join(root, "ledger", "ablations.jsonl"), JSON.stringify(entry) + "\n");
    console.log(`${ruleId}: uncovered (no devbench task exercises it) -> skipped`);
    continue;
  }
  const baselineSubset = summarizeDevbench(baseline.tasks.filter((task) => covered.includes(task.taskId)));
  if (baselineSubset.tasks.length === 0) {
    console.error(`[ablate] ${ruleId}: baseline report has no results for covered tasks (${covered.join(", ")}); re-run devbench --repeats ${repeats}`);
    continue;
  }
  const stripped = stripRuleFromInstructions(instructions, ruleId);
  if (stripped.trim() === instructions.trim()) {
    console.error(`[ablate] ${ruleId}: rule not found in the instruction bundle, skipping`);
    continue;
  }
  console.error(
    `[ablate] ${ruleId}: running devbench without it on [${covered.join(", ")}] x${repeats} (${instructions.length} -> ${stripped.length} chars)`,
  );
  const summary = await runDevbench(
    { tasksDir, instructions: stripped, repeats, taskIds: covered, log: (line) => console.error(line) },
    agent,
  );
  const comparison = compareDevbench(baselineSubset, summary);
  const taskLevelRegression = comparison.regressions.some((r) => /pass rate dropped|missing in candidate/.test(r));
  const effect = taskLevelRegression
    ? "load_bearing"
    : comparison.improvements.length > 0
      ? "improved_without_rule"
      : comparison.ok
        ? "no_effect_observed"
        : "possible_token_cost";
  const entry = {
    ts: new Date().toISOString(),
    ruleId,
    arm,
    model,
    baseline: baselinePath.replace(root, ""),
    coveredTasks: covered,
    repeats,
    baselineMeanPassRate: baselineSubset.meanPassRate,
    candidateMeanPassRate: summary.meanPassRate,
    baselineMeanTokensPerRun: Math.round(baselineSubset.meanTokensPerRun),
    candidateMeanTokensPerRun: Math.round(summary.meanTokensPerRun),
    regressions: comparison.regressions,
    improvements: comparison.improvements,
    effect,
  };
  appendFileSync(join(root, "ledger", "ablations.jsonl"), JSON.stringify(entry) + "\n");
  for (const rule of rules) {
    if (rule["id"] === ruleId) {
      rule["lastAblated"] = entry.ts.slice(0, 10);
      rule["effect"] = effect;
    }
  }
  console.log(
    `${ruleId}: pass rate ${baselineSubset.meanPassRate.toFixed(2)} -> ${summary.meanPassRate.toFixed(2)}, tokens/run ${Math.round(baselineSubset.meanTokensPerRun)} -> ${Math.round(summary.meanTokensPerRun)} -> ${effect}`,
  );
}
writeFileSync(rulesPath, rules.map((r) => JSON.stringify(r)).join("\n") + "\n");
