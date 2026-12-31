// L4 live-model layer: runs a small task set against a real model through the
// opencode CLI in throwaway directories, verifies the outcome deterministically,
// records tokens / cache hit rate / duration, and deletes the scripted sessions.

import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { deleteOpenCodeSession, parseOpenCodeOutput } from "../../core/src/opencode.ts";
import { cacheHitRate } from "../../kernel/src/usage.ts";
import type { CheckResult } from "./types.ts";

const execFileAsync = promisify(execFile);

export type LiveCheck =
  | { type: "reply-regex"; pattern: string }
  | { type: "file-equals"; path: string; equals: string };

export interface LiveTask {
  id: string;
  prompt: string;
  check: LiveCheck;
}

export interface LiveOutcome {
  text: string;
  cwd: string;
}

export async function evaluateLiveTask(
  task: LiveTask,
  outcome: LiveOutcome,
): Promise<{ passed: boolean; detail?: string }> {
  if (task.check.type === "reply-regex") {
    const pattern = new RegExp(task.check.pattern, "s");
    const passed = pattern.test(outcome.text.trim());
    return passed
      ? { passed: true }
      : { passed: false, detail: `reply did not match ${task.check.pattern}: ${JSON.stringify(outcome.text.slice(0, 120))}` };
  }
  try {
    const content = await readFile(join(outcome.cwd, task.check.path), "utf8");
    const passed = content.trim() === task.check.equals.trim();
    return passed
      ? { passed: true }
      : { passed: false, detail: `${task.check.path} content mismatch: ${JSON.stringify(content.slice(0, 120))}` };
  } catch (err) {
    return {
      passed: false,
      detail: `${task.check.path} missing or unreadable: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export interface LiveRunOptions {
  tasks: readonly LiveTask[];
  model: string;
  command?: string;
  timeoutMs?: number;
}

export interface LiveRunResult {
  checks: CheckResult[];
  metrics: Record<string, number>;
}

export async function runLiveTasks(opts: LiveRunOptions): Promise<LiveRunResult> {
  const checks: CheckResult[] = [];
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  const startedMs = Date.now();

  for (const task of opts.tasks) {
    const dir = await mkdtemp(join(tmpdir(), "taammul-live-"));
    let sessionId: string | null = null;
    try {
      const args = [
        "run",
        "--format",
        "json",
        "--archived",
        "--model",
        opts.model,
        "--title",
        `taammul live ${task.id}`,
        "--auto",
        task.prompt,
      ];
      const { stdout } = await execFileAsync(opts.command ?? "opencode", args, {
        cwd: dir,
        env: { ...process.env, PWD: dir },
        timeout: opts.timeoutMs ?? 180_000,
        maxBuffer: 64 * 1024 * 1024,
        killSignal: "SIGKILL",
      });
      const parsed = parseOpenCodeOutput(String(stdout));
      sessionId = parsed.sessionId;
      inputTokens += parsed.usage.inputTokens;
      cacheReadTokens += parsed.usage.cacheReadTokens;
      cacheWriteTokens += parsed.usage.cacheWriteTokens;
      outputTokens += parsed.usage.outputTokens;
      const verdict = await evaluateLiveTask(task, { text: parsed.text, cwd: dir });
      checks.push({
        id: `l4-${task.id}`,
        layer: "L4",
        passed: verdict.passed,
        ...(verdict.detail !== undefined ? { detail: verdict.detail } : {}),
      });
    } catch (err) {
      checks.push({
        id: `l4-${task.id}`,
        layer: "L4",
        passed: false,
        detail: `live task error: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      if (sessionId !== null) await deleteOpenCodeSession(sessionId);
      await rm(dir, { recursive: true, force: true });
    }
  }

  const passed = checks.filter((c) => c.passed).length;
  return {
    checks,
    metrics: {
      liveTasksPassed: passed,
      liveTasksTotal: checks.length,
      liveInputTokens: inputTokens,
      liveOutputTokens: outputTokens,
      liveCacheReadTokens: cacheReadTokens,
      liveCacheWriteTokens: cacheWriteTokens,
      liveCacheHitRate:
        Math.round(
          cacheHitRate({ inputTokens, cacheReadTokens, cacheWriteTokens }) * 1000,
        ) / 1000,
      liveDurationMs: Date.now() - startedMs,
    },
  };
}
