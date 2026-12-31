// Dev bench CLI: pnpm devbench [--arm taammul|opencode] [--model id]
//   [--instructions-file <file>]... [--drop-rule PROC-09]... [--baseline report.json]
//   [--tasks-dir devbench/v1/tasks] [--no-write] [--json]
// Default instructions = PROCESS.md + playbooks/lessons.md (all .md under playbooks/).

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { compareDevbench, runDevbench, stripRuleFromInstructions } from "./devbench.ts";
import { openCodeAgent, taammulCliAgent, type AgentUnderTest, type ExternalSuiteSummary } from "./external.ts";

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

function walkMd(dir: string, base = dir): string[] {
  const abs = join(root, dir);
  if (!existsSync(abs)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = `${base}/${entry.name}`;
    if (entry.isDirectory()) out.push(...walkMd(join(dir, entry.name), rel));
    else if (entry.name.endsWith(".md")) out.push(rel);
  }
  return out;
}

function defaultInstructions(): string {
  const files = ["PROCESS.md", ...walkMd("playbooks")];
  return files
    .map((rel) => readFileSync(join(root, rel), "utf8").trim())
    .join("\n\n") + "\n";
}

async function main(): Promise<void> {
  const arm = valueOf("--arm") ?? "taammul";
  const model = valueOf("--model") ?? process.env["TAAMMUL_EXTERNAL_MODEL"] ?? "opencode-go/deepseek-v4.1-flash";
  const tasksDir = valueOf("--tasks-dir") ?? join(root, "devbench", "v1", "tasks");
  const baselinePath = valueOf("--baseline");
  const cliDir = valueOf("--cli-dir");
  const brainDir = valueOf("--brain-dir");

  const instructionFiles = valuesOf("--instructions-file");
  let instructions = instructionFiles.length > 0
    ? instructionFiles.map((file) => readFileSync(file, "utf8").trim()).join("\n\n") + "\n"
    : defaultInstructions();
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

  const summary = await runDevbench({ tasksDir, instructions, log: (line) => console.error(line) }, agent);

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
      `Devbench — ${summary.passed}/${summary.total} passed (${(summary.passRate * 100).toFixed(0)}%), ${summary.inputTokens + summary.cacheReadTokens + summary.cacheWriteTokens + summary.outputTokens} tokens, ${summary.toolCalls} tool calls, ${(summary.durationMs / 1000).toFixed(1)}s`,
    );
    for (const task of summary.tasks) {
      if (!task.passed) console.log(`  FAIL ${task.taskId}: ${task.detail.slice(0, 200)}`);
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

  let exitCode = summary.passed === summary.total ? 0 : 1;
  if (baselinePath !== undefined) {
    const baseline = JSON.parse(readFileSync(baselinePath, "utf8")) as { tasks: ExternalSuiteSummary["tasks"] } & ExternalSuiteSummary;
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
