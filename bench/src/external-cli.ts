// External calibration CLI (L6; not a merge gate):
//   pnpm external --model opencode-go/deepseek-v4.1-flash [--agent build]
//                 [--tasks-dir bench/external/v1/tasks] [--no-write] [--json]

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openCodeAgent, runExternalSuite, taammulCliAgent } from "./external.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const args = process.argv.slice(2);
const has = (flag: string): boolean => args.includes(flag);
const valueOf = (flag: string): string | undefined => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
};

const model = valueOf("--model") ?? process.env["TAAMMUL_EXTERNAL_MODEL"] ?? "opencode-go/deepseek-v4.1-flash";
const arm = valueOf("--arm") ?? "opencode";
const agentName = valueOf("--agent") ?? "build";
const tasksDir = valueOf("--tasks-dir") ?? join(root, "bench", "external", "v1", "tasks");

async function main(): Promise<void> {
  const cliDir = valueOf("--cli-dir");
  const brainDir = valueOf("--brain-dir");
  const agent =
    arm === "taammul"
      ? taammulCliAgent({
          model,
          ...(cliDir !== undefined ? { cliDir } : {}),
          ...(brainDir !== undefined ? { brainDir } : {}),
        })
      : openCodeAgent({ model, agent: agentName });
  const label = arm === "taammul" ? "taammul" : agentName;
  const summary = await runExternalSuite(tasksDir, agent, { log: (line) => console.error(line) });
  const report = {
    ts: new Date().toISOString(),
    agent: agent.id,
    model,
    ...summary,
  };
  if (has("--json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `External calibration — ${summary.passed}/${summary.total} passed (rate ${(summary.passRate * 100).toFixed(0)}%), cache hit ${(summary.cacheHitRate * 100).toFixed(1)}%, tokens ${summary.inputTokens} in + ${summary.cacheReadTokens} cacheRead + ${summary.cacheWriteTokens} cacheWrite + ${summary.outputTokens} out, toolCalls ${summary.toolCalls}, ${summary.durationMs}ms`,
    );
    for (const task of summary.tasks) {
      if (!task.passed) console.log(`  FAIL ${task.taskId}: ${task.detail.slice(0, 300)}`);
    }
  }
  if (!has("--no-write")) {
    const dir = join(root, "ledger", "external");
    mkdirSync(dir, { recursive: true });
    const stamp = report.ts.replace(/[:.]/g, "-");
    const safeModel = model.replace(/[^a-zA-Z0-9._-]+/g, "_");
    const file = join(dir, `${stamp}-${label}-${safeModel}.json`);
    writeFileSync(file, JSON.stringify(report, null, 2) + "\n");
    console.error(`report: ${file}`);
  }
  process.exit(summary.passed === summary.total ? 0 : 1);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
