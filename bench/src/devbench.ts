// Dev bench (SPEC §6.6): small repo tasks with hidden acceptance tests used to
// evaluate process/instruction changes (old vs new instructions, rule ablation).
// Tasks use the external-calibration format; the instruction bundle is injected
// as AGENTS.md into the task repo, which both the Taammul brain and OpenCode read.

import { readdirSync } from "node:fs";
import { join } from "node:path";
import {
  runExternalTask,
  summarizeExternalResults,
  type AgentUnderTest,
  type ExternalSuiteSummary,
  type ExternalTaskResult,
} from "./external.ts";

export interface DevbenchOptions {
  tasksDir: string;
  instructions?: string;
  log?: (line: string) => void;
}

export async function runDevbench(
  options: DevbenchOptions,
  agent: AgentUnderTest,
): Promise<ExternalSuiteSummary> {
  const dirs = readdirSync(options.tasksDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(options.tasksDir, entry.name))
    .sort();
  const results: ExternalTaskResult[] = [];
  for (const taskDir of dirs) {
    const result = await runExternalTask(
      taskDir,
      agent,
      options.instructions !== undefined ? { extraFiles: { "AGENTS.md": options.instructions } } : {},
    );
    results.push(result);
    options.log?.(
      `[devbench] ${result.taskId}: ${result.passed ? "PASS" : "FAIL"} (${result.toolCalls} tools, ${result.inputTokens + result.cacheReadTokens + result.cacheWriteTokens + result.outputTokens} tokens, ${result.durationMs}ms)`,
    );
  }
  return summarizeExternalResults(results);
}

export interface DevbenchComparison {
  ok: boolean;
  regressions: string[];
  improvements: string[];
}

function totalTokens(summary: ExternalSuiteSummary): number {
  return summary.inputTokens + summary.cacheReadTokens + summary.cacheWriteTokens + summary.outputTokens;
}

/**
 * Process-change acceptance rule: candidate must not turn any baseline-passing
 * task into a failure; if pass sets are identical, token usage may not grow more
 * than 10%. Newly passing tasks are improvements (always ok).
 */
export function compareDevbench(
  baseline: ExternalSuiteSummary,
  candidate: ExternalSuiteSummary,
): DevbenchComparison {
  const regressions: string[] = [];
  const improvements: string[] = [];
  const baselinePassed = new Set(baseline.tasks.filter((task) => task.passed).map((task) => task.taskId));
  const candidateById = new Map(candidate.tasks.map((task) => [task.taskId, task]));

  for (const id of baselinePassed) {
    const match = candidateById.get(id);
    if (match === undefined) regressions.push(`${id}: missing in candidate`);
    else if (!match.passed) regressions.push(`${id}: regressed from pass to fail`);
  }
  for (const task of candidate.tasks) {
    if (task.passed && !baselinePassed.has(task.taskId)) improvements.push(`${task.taskId}: newly passing`);
  }
  if (regressions.length === 0 && improvements.length === 0 && baseline.tasks.length === candidate.tasks.length) {
    const baseTokens = totalTokens(baseline);
    const candTokens = totalTokens(candidate);
    if (baseTokens > 0 && candTokens > baseTokens * 1.1) {
      regressions.push(`tokens increased: ${candTokens} > 110% of baseline ${baseTokens}`);
    }
  }
  return { ok: regressions.length === 0, regressions, improvements };
}

/** Remove one `[ID] rule` block from an instruction bundle (for ablation runs). */
export function stripRuleFromInstructions(instructions: string, ruleId: string): string {
  const escaped = ruleId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `(^|\\n)(?:- )?\\[${escaped}\\][\\s\\S]*?(?=\\n\\s*\\n|\\n(?:- )?\\[[A-Z]{2,6}-\\d{2,3}\\]|$)`,
    "g",
  );
  return instructions.replace(pattern, "$1").replace(/\n{3,}/g, "\n\n").replace(/^\n+/, "").trimEnd() + "\n";
}
