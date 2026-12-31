// Dev bench (SPEC §6.6): small repo tasks with hidden acceptance tests used to
// evaluate process/instruction changes (old vs new instructions, rule ablation).
// Tasks use the external-calibration format; the instruction bundle is injected
// as AGENTS.md into the task repo, which both the Taammul brain and OpenCode read.
//
// Tasks are run with N repeats (default 1, ablations use >= 3): single runs are
// too noisy for rule pruning (PB-03). Coverage tags map tasks to the rules they
// exercise; only covered rules are eligible for ablation-based pruning.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { runExternalTask, type AgentUnderTest, type ExternalTaskResult } from "./external.ts";

export interface DevbenchOptions {
  tasksDir: string;
  instructions?: string;
  repeats?: number;
  taskIds?: readonly string[];
  log?: (line: string) => void;
}

export interface DevbenchTaskResult {
  taskId: string;
  repeats: number;
  passedRuns: number;
  passRate: number;
  meanTokens: number;
  meanInputTokens: number;
  meanOutputTokens: number;
  meanCacheReadTokens: number;
  meanCacheWriteTokens: number;
  meanToolCalls: number;
  meanDurationMs: number;
  lastDetail: string;
}

export interface DevbenchSummary {
  tasks: DevbenchTaskResult[];
  totalTasks: number;
  runs: number;
  meanPassRate: number;
  meanTokensPerRun: number;
  meanInputTokens: number;
  meanOutputTokens: number;
  meanCacheReadTokens: number;
  meanCacheWriteTokens: number;
  meanToolCalls: number;
  meanDurationMs: number;
}

export function taskTokens(task: Pick<ExternalTaskResult, "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens">): number {
  return task.inputTokens + task.outputTokens + task.cacheReadTokens + task.cacheWriteTokens;
}

function aggregateTask(taskId: string, results: readonly ExternalTaskResult[]): DevbenchTaskResult {
  const n = Math.max(1, results.length);
  const passedRuns = results.filter((result) => result.passed).length;
  const mean = (pick: (result: ExternalTaskResult) => number): number =>
    results.reduce((sum, result) => sum + pick(result), 0) / n;
  const lastFailure = [...results].reverse().find((result) => !result.passed);
  return {
    taskId,
    repeats: results.length,
    passedRuns,
    passRate: passedRuns / n,
    meanTokens: mean(taskTokens),
    meanInputTokens: mean((r) => r.inputTokens),
    meanOutputTokens: mean((r) => r.outputTokens),
    meanCacheReadTokens: mean((r) => r.cacheReadTokens),
    meanCacheWriteTokens: mean((r) => r.cacheWriteTokens),
    meanToolCalls: mean((r) => r.toolCalls),
    meanDurationMs: mean((r) => r.durationMs),
    lastDetail: lastFailure?.detail ?? results[results.length - 1]?.detail ?? "",
  };
}

export function summarizeDevbench(tasks: readonly DevbenchTaskResult[]): DevbenchSummary {
  const n = Math.max(1, tasks.length);
  const mean = (pick: (task: DevbenchTaskResult) => number): number =>
    tasks.reduce((sum, task) => sum + pick(task), 0) / n;
  return {
    tasks: [...tasks],
    totalTasks: tasks.length,
    runs: tasks.reduce((sum, task) => sum + task.repeats, 0),
    meanPassRate: mean((task) => task.passRate),
    meanTokensPerRun: mean((task) => task.meanTokens),
    meanInputTokens: mean((task) => task.meanInputTokens),
    meanOutputTokens: mean((task) => task.meanOutputTokens),
    meanCacheReadTokens: mean((task) => task.meanCacheReadTokens),
    meanCacheWriteTokens: mean((task) => task.meanCacheWriteTokens),
    meanToolCalls: mean((task) => task.meanToolCalls),
    meanDurationMs: mean((task) => task.meanDurationMs),
  };
}

export async function runDevbench(
  options: DevbenchOptions,
  agent: AgentUnderTest,
): Promise<DevbenchSummary> {
  const repeats = Math.max(1, Math.floor(options.repeats ?? 1));
  const filter = options.taskIds !== undefined ? new Set(options.taskIds) : null;
  const dirs = readdirSync(options.tasksDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .filter((entry) => filter === null || filter.has(entry.name))
    .map((entry) => join(options.tasksDir, entry.name))
    .sort();
  const tasks: DevbenchTaskResult[] = [];
  for (const taskDir of dirs) {
    const results: ExternalTaskResult[] = [];
    for (let run = 0; run < repeats; run++) {
      results.push(
        await runExternalTask(
          taskDir,
          agent,
          options.instructions !== undefined ? { extraFiles: { "AGENTS.md": options.instructions } } : {},
        ),
      );
    }
    const aggregate = aggregateTask(taskDir.split("/").filter(Boolean).pop() ?? taskDir, results);
    tasks.push(aggregate);
    options.log?.(
      `[devbench] ${aggregate.taskId}: ${aggregate.passedRuns}/${aggregate.repeats} passed (rate ${aggregate.passRate.toFixed(2)}, ${Math.round(aggregate.meanTokens)} tokens/run, ${aggregate.meanToolCalls.toFixed(1)} tools, ${Math.round(aggregate.meanDurationMs)}ms)`,
    );
  }
  return summarizeDevbench(tasks);
}

export interface DevbenchComparison {
  ok: boolean;
  regressions: string[];
  improvements: string[];
}

/**
 * Process-change acceptance rule: no baseline task may lose pass rate; if the
 * pass rates are identical, mean tokens per run may not grow more than 10%.
 */
export function compareDevbench(
  baseline: DevbenchSummary,
  candidate: DevbenchSummary,
): DevbenchComparison {
  const regressions: string[] = [];
  const improvements: string[] = [];
  const candidateById = new Map(candidate.tasks.map((task) => [task.taskId, task]));
  const epsilon = 1e-9;

  for (const base of baseline.tasks) {
    const candidateTask = candidateById.get(base.taskId);
    if (candidateTask === undefined) {
      regressions.push(`${base.taskId}: missing in candidate`);
      continue;
    }
    if (candidateTask.passRate + epsilon < base.passRate) {
      regressions.push(
        `${base.taskId}: pass rate dropped ${base.passRate.toFixed(2)} -> ${candidateTask.passRate.toFixed(2)}`,
      );
    } else if (candidateTask.passRate > base.passRate + epsilon) {
      improvements.push(
        `${base.taskId}: pass rate ${base.passRate.toFixed(2)} -> ${candidateTask.passRate.toFixed(2)}`,
      );
    }
  }
  if (regressions.length === 0 && improvements.length === 0 && baseline.tasks.length === candidate.tasks.length) {
    if (baseline.meanTokensPerRun > 0 && candidate.meanTokensPerRun > baseline.meanTokensPerRun * 1.1) {
      regressions.push(
        `tokens increased: ${Math.round(candidate.meanTokensPerRun)} > 110% of baseline ${Math.round(baseline.meanTokensPerRun)}`,
      );
    }
  }
  return { ok: regressions.length === 0, regressions, improvements };
}

export interface DevbenchCoverage {
  tasks: Record<string, string[]>;
}

/** Coverage manifest at devbench/v1/coverage.json: { tasks: { taskId: [ruleId...] } } */
export function loadDevbenchCoverage(tasksDir: string): DevbenchCoverage {
  const path = join(dirname(tasksDir), "coverage.json");
  if (!existsSync(path)) return { tasks: {} };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { tasks?: unknown };
    const tasks: Record<string, string[]> = {};
    if (typeof parsed.tasks === "object" && parsed.tasks !== null) {
      for (const [taskId, rules] of Object.entries(parsed.tasks as Record<string, unknown>)) {
        if (Array.isArray(rules)) tasks[taskId] = rules.filter((rule): rule is string => typeof rule === "string");
      }
    }
    return { tasks };
  } catch {
    return { tasks: {} };
  }
}

export function tasksCoveringRule(coverage: DevbenchCoverage, ruleId: string): string[] {
  return Object.entries(coverage.tasks)
    .filter(([, rules]) => rules.includes(ruleId))
    .map(([taskId]) => taskId)
    .sort();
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

function walkMarkdown(root: string, dir: string, base = dir): string[] {
  const abs = join(root, dir);
  if (!existsSync(abs)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = `${base}/${entry.name}`;
    if (entry.isDirectory()) out.push(...walkMarkdown(root, join(dir, entry.name), rel));
    else if (entry.name.endsWith(".md")) out.push(rel);
  }
  return out;
}

// Default developer instruction bundle: PROCESS.md + playbooks markdown files.
export function loadDefaultInstructions(root: string): string {
  const files = ["PROCESS.md", ...walkMarkdown(root, "playbooks")];
  return files.map((rel) => readFileSync(join(root, rel), "utf8").trim()).join("\n\n") + "\n";
}
