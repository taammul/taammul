// Ablation pass (PROC-07): drop rules from the instruction bundle, run the dev
// bench, compare against a baseline report, and record lastAblated/effect.
//   pnpm ablate --rules PROC-03,REV-02 --baseline ledger/devbench/<report>.json
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { compareDevbench, loadDefaultInstructions, runDevbench, stripRuleFromInstructions } from "../bench/src/devbench.ts";
import { openCodeAgent, taammulCliAgent, type ExternalSuiteSummary } from "../bench/src/external.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
const valueOf = (flag: string): string | undefined => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
};
const rulesArg = valueOf("--rules") ?? "";
const ruleIds = rulesArg.split(",").map((id) => id.trim()).filter((id) => id !== "");
if (ruleIds.length === 0) {
  console.error("usage: pnpm ablate --rules PROC-03,REV-02 [--baseline <report.json>] [--arm taammul] [--model id]");
  process.exit(2);
}
const arm = valueOf("--arm") ?? "taammul";
const model = valueOf("--model") ?? process.env["TAAMMUL_EXTERNAL_MODEL"] ?? "opencode-go/deepseek-v4.1-flash";
const tasksDir = join(root, "devbench", "v1", "tasks");
const baselinePath =
  valueOf("--baseline") ?? (() => {
    const dir = join(root, "ledger", "devbench");
    const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")).sort() : [];
    return files.length > 0 ? join(dir, files[files.length - 1] as string) : undefined;
  })();
if (baselinePath === undefined || !existsSync(baselinePath)) {
  console.error("no baseline devbench report found (run pnpm devbench first)");
  process.exit(2);
}
const baseline = JSON.parse(readFileSync(baselinePath, "utf8")) as ExternalSuiteSummary;
const instructions = loadDefaultInstructions(root);
const agent = arm === "taammul" ? taammulCliAgent({ model }) : openCodeAgent({ model, agent: valueOf("--agent") ?? "build" });
const rulesPath = join(root, "ledger", "rules.jsonl");
const rules = readFileSync(rulesPath, "utf8")
  .split("\n")
  .filter((line) => line.trim() !== "")
  .map((line) => JSON.parse(line) as Record<string, unknown>);

function tokensOf(summary: ExternalSuiteSummary): number {
  return summary.inputTokens + summary.cacheReadTokens + summary.cacheWriteTokens + summary.outputTokens;
}

for (const ruleId of ruleIds) {
  const stripped = stripRuleFromInstructions(instructions, ruleId);
  if (stripped.trim() === instructions.trim()) {
    console.error(`[ablate] ${ruleId}: rule not found in instruction bundle, skipping`);
    continue;
  }
  console.error(`[ablate] ${ruleId}: running devbench without this rule (${instructions.length} -> ${stripped.length} chars)`);
  const summary = await runDevbench({ tasksDir, instructions: stripped, log: (line) => console.error(line) }, agent);
  const comparison = compareDevbench(baseline, summary);
  // Single-run pass-set flips are dominated by model nondeterminism (see PB-03):
  // never classify them as load-bearing/improved without repeated runs.
  const taskSetChanged =
    comparison.regressions.some((r) => r.includes("regressed from pass") || r.includes("missing in candidate")) ||
    comparison.improvements.length > 0;
  const effect = taskSetChanged
    ? "inconclusive_single_run"
    : comparison.ok
      ? "no_effect_observed"
      : "possible_token_cost";
  const entry = {
    ts: new Date().toISOString(),
    ruleId,
    arm,
    model,
    baseline: baselinePath.replace(root, ""),
    passed: summary.passed,
    total: summary.total,
    tokens: tokensOf(summary),
    baselineTokens: tokensOf(baseline),
    regressions: comparison.regressions,
    improvements: comparison.improvements,
    effect,
    ...(taskSetChanged
      ? { note: "N=1 devbench run per task: pass-set flips are within model nondeterminism; repeat (N>=3) before pruning (PB-03)" }
      : {}),
  };
  appendFileSync(join(root, "ledger", "ablations.jsonl"), JSON.stringify(entry) + "\n");
  for (const rule of rules) {
    if (rule["id"] === ruleId) {
      rule["lastAblated"] = entry.ts.slice(0, 10);
      rule["effect"] = effect;
    }
  }
  console.log(`${ruleId}: ${summary.passed}/${summary.total} passed, ${entry.tokens} tokens (baseline ${entry.baselineTokens}) -> ${effect}`);
}
writeFileSync(rulesPath, rules.map((r) => JSON.stringify(r)).join("\n") + "\n");
