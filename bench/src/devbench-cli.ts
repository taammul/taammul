// Dev bench CLI: pnpm devbench [--arm taammul|opencode] [--model id] [--repeats N]
//   [--instructions-file <file>]... [--drop-rule PROC-09]... [--baseline report.json]
//   [--tasks-dir devbench/v1/tasks] [--no-write] [--json]
// Default instructions = PROCESS.md + playbooks/**/*.md.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  compareDevbench,
  loadDefaultInstructions,
  runDevbench,
  stripRuleFromInstructions,
  type DevbenchSummary,
} from "./devbench.ts";
import { openCodeAgent, taammulCliAgent, type AgentUnderTest } from "./external.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const args = process.argv.slice(2);
const has = (flag: string): boolean => args.includes(flag);
const valueOf = (flag: string): string | undefined => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
};
const valuesOf = (flag: string): string[] => {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag && args[i + 1] !== undefined) out.push(args[i + 1] as string);
  }
  return out;
};

async function main(): Promise<void> {
  const arm = valueOf("--arm") ?? "taammul";
  const model = valueOf("--model") ?? process.env["TAAMMUL_EXTERNAL_MODEL"] ?? "opencode-go/deepseek-v4.1-flash";
  const tasksDir = valueOf("--tasks-dir") ?? join(root, "devbench", "v1", "tasks");
  const repeatsArg = Number.parseInt(valueOf("--repeats") ?? "1", 10);
  const repeats = Number.isFinite(repeatsArg) && repeatsArg > 0 ? repeatsArg : 1;
  const baselinePath = valueOf("--baseline");
  const cliDir = valueOf("--cli-dir");
  const brainDir = valueOf("--brain-dir");

  const instructionFiles = valuesOf("--instructions-file");
  let instructions = instructionFiles.length > 0
    ? instructionFiles.map((file) => readFileSync(file, "utf8").trim()).join("\n\n") + "\n"
    : loadDefaultInstructions(root);
  for (const ruleId of valuesOf("--drop-rule")) {
    instructions = stripRuleFromInstructions(instructions, ruleId);
  }

  const agent: AgentUnderTest =
    arm === "taammul"
      ? taammulCliAgent({
          model,
          ...(cliDir !== undefined ? { cliDir } : {}),
          ...(brainDir !== undefined ? { brainDir } : {}),
        })
      : openCodeAgent({ model, agent: valueOf("--agent") ?? "build" });

  const summary = await runDevbench(
    { tasksDir, instructions, repeats, log: (line) => console.error(line) },
    agent,
  );

  const report = {
    ts: new Date().toISOString(),
    arm,
    agent: agent.id,
    model,
    instructionsChars: instructions.length,
    droppedRules: valuesOf("--drop-rule"),
    ...summary,
  };

  if (has("--json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `Devbench — mean pass rate ${(summary.meanPassRate * 100).toFixed(0)}% (${summary.totalTasks} tasks, ${summary.runs} runs), ${Math.round(summary.meanTokensPerRun)} tokens/run, ${summary.meanToolCalls.toFixed(1)} tools/run, ${(summary.meanDurationMs / 1000).toFixed(1)}s/run`,
    );
    for (const task of summary.tasks) {
      console.log(`  ${task.taskId}: ${task.passedRuns}/${task.repeats} passed`);
    }
  }

  if (!has("--no-write")) {
    const dir = join(root, "ledger", "devbench");
    mkdirSync(dir, { recursive: true });
    const stamp = report.ts.replace(/[:.]/g, "-");
    const file = join(dir, `${stamp}-${arm}.json`);
    writeFileSync(file, JSON.stringify(report, null, 2) + "\n");
    console.error(`report: ${file}`);
  }

  let exitCode = summary.tasks.every((task) => task.passRate >= 1) ? 0 : 1;
  if (baselinePath !== undefined) {
    const baseline = JSON.parse(readFileSync(baselinePath, "utf8")) as DevbenchSummary;
    const comparison = compareDevbench(baseline, summary);
    if (!comparison.ok) {
      exitCode = 1;
      console.error("devbench regressions vs baseline:");
      for (const regression of comparison.regressions) console.error(`  ${regression}`);
    } else {
      console.error(`no devbench regressions vs ${baselinePath}`);
    }
    for (const improvement of comparison.improvements) console.error(`improvement: ${improvement}`);
  }
  process.exit(exitCode);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
