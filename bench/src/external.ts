// External calibration suite ("L6", not a merge gate): shared micro tasks with
// hidden acceptance tests, run through a pluggable agent under test. Arm A today
// is the OpenCode CLI (the implementer our cycles delegate to); a native
// Taammul brain agent can implement the same AgentUnderTest interface later.

import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import {
  deleteOpenCodeSession,
  readOpenCodeSessionUsage,
  runOpenCode,
  type OpenCodeUsage,
} from "../../core/src/opencode.ts";
import { git } from "../../core/src/git.ts";
import { cacheHitRate } from "../../kernel/src/usage.ts";
import { homedir } from "node:os";

const execFileAsync = promisify(execFile);

export interface AgentRunInput {
  cwd: string;
  prompt: string;
  title: string;
}

export interface AgentRunOutput {
  text: string;
  usage: OpenCodeUsage;
  sessionId: string | null;
  toolCalls: number;
}

export interface AgentUnderTest {
  readonly id: string;
  readonly model: string;
  run(input: AgentRunInput): Promise<AgentRunOutput>;
}

export interface ExternalTaskResult {
  taskId: string;
  agentId: string;
  model: string;
  passed: boolean;
  detail: string;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheHitRate: number;
  toolCalls: number;
}

/** OpenCode CLI as the agent under test (arm A). */
export function openCodeAgent(opts: {
  model: string;
  agent?: string;
  timeoutMs?: number;
  command?: string;
}): AgentUnderTest {
  return {
    id: `opencode:${opts.agent ?? "build"}`,
    model: opts.model,
    async run(input: AgentRunInput): Promise<AgentRunOutput> {
      const result = await runOpenCode({
        cwd: input.cwd,
        prompt: input.prompt,
        model: opts.model,
        agent: opts.agent ?? "build",
        auto: true,
        title: input.title,
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        ...(opts.command !== undefined ? { command: opts.command } : {}),
      });
      let toolCalls = 0;
      if (result.sessionId !== null) {
        const exported = await readOpenCodeSessionUsage(result.sessionId);
        if (exported !== null) toolCalls = exported.toolCalls;
        await deleteOpenCodeSession(result.sessionId);
      }
      return { text: result.text, usage: result.usage, sessionId: result.sessionId, toolCalls };
    },
  };
}

/** Taammul brain as the agent under test (arm B), driven through the taammul CLI. */
export function taammulCliAgent(opts: {
  model: string;
  cliDir?: string;
  brainDir?: string;
  timeoutMs?: number;
}): AgentUnderTest {
  const cliDir = opts.cliDir ?? process.env["TAAMMUL_CLI_DIR"] ?? join(homedir(), "Code", "taammul-cli");
  const brainDir = opts.brainDir ?? process.env["TAAMMUL_BRAIN_DIR"] ?? join(homedir(), "Code", "taammul");
  const timeoutMs = opts.timeoutMs ?? 180_000;
  return {
    id: "taammul:cli",
    model: opts.model,
    async run(input: AgentRunInput): Promise<AgentRunOutput> {
      const args = [
        "--import",
        "tsx",
        join(cliDir, "src", "cli.ts"),
        "run",
        "--cwd",
        input.cwd,
        "--model",
        opts.model,
        "--auto",
        "--json",
        "--brain-dir",
        brainDir,
        "--timeout",
        String(Math.max(5_000, timeoutMs - 2_000)),
        input.prompt,
      ];
      let stdout = "";
      let stderr = "";
      try {
        const result = await execFileAsync(process.execPath, args, {
          cwd: cliDir,
          env: { ...process.env, PWD: cliDir },
          timeout: timeoutMs,
          killSignal: "SIGKILL",
          maxBuffer: 64 * 1024 * 1024,
        });
        stdout = String(result.stdout);
        stderr = String(result.stderr);
      } catch (err) {
        const e = err as { stdout?: string | Buffer; stderr?: string | Buffer; killed?: boolean; message?: string };
        stdout = String(e.stdout ?? "");
        stderr = String(e.stderr ?? "");
        if (e.killed === true) throw new Error(`taammul CLI timed out after ${timeoutMs}ms`);
        if (stdout.trim() === "") throw new Error(`taammul CLI failed: ${(stderr || e.message || "unknown").slice(-500)}`);
      }
      let text = "";
      let usage: OpenCodeUsage = {
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        costUnits: 0,
      };
      let toolCalls = 0;
      let completed: string | null = null;
      for (const line of stdout.split("\n")) {
        if (line.trim() === "") continue;
        let event: Record<string, unknown>;
        try {
          event = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (event["type"] === "turn.delta") text += String(event["text"] ?? "");
        if (event["type"] === "usage") {
          usage = {
            inputTokens: Number(event["inputTokens"]) || 0,
            cacheReadTokens: Number(event["cacheReadTokens"]) || 0,
            cacheWriteTokens: Number(event["cacheWriteTokens"]) || 0,
            outputTokens: Number(event["outputTokens"]) || 0,
            costUnits: 0,
          };
          toolCalls = Number(event["toolCalls"]) || 0;
        }
        if (event["type"] === "turn.completed") completed = String(event["reason"] ?? "");
      }
      if (completed !== "completed") {
        throw new Error(`taammul CLI turn ended with ${String(completed)}: ${stderr.trim().slice(-300)}`);
      }
      return { text, usage, sessionId: null, toolCalls };
    },
  };
}

export async function runExternalTask(
  taskDir: string,
  agent: AgentUnderTest,
  opts: { extraFiles?: Record<string, string> } = {},
): Promise<ExternalTaskResult> {
  const taskId = basename(taskDir);
  const startedMs = Date.now();
  const base: ExternalTaskResult = {
    taskId,
    agentId: agent.id,
    model: agent.model,
    passed: false,
    detail: "",
    durationMs: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheHitRate: 0,
    toolCalls: 0,
  };

  const workRoot = await mkdtemp(join(tmpdir(), "taammul-ext-"));
  const workdir = join(workRoot, "repo");
  try {
    const prompt = (await readFile(join(taskDir, "task.md"), "utf8")).trim();
    await cp(join(taskDir, "repo"), workdir, { recursive: true });
    for (const [relPath, content] of Object.entries(opts.extraFiles ?? {})) {
      const target = join(workdir, relPath);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content, "utf8");
    }
    await git(workdir, ["init", "-q", "-b", "main"]);
    await git(workdir, ["config", "user.name", "Bench"]);
    await git(workdir, ["config", "user.email", "bench@example.invalid"]);
    await git(workdir, ["add", "-A"]);
    await git(workdir, ["commit", "-q", "-m", "initial"]);

    const wrapped = [
      "You are working in an isolated git repository (the current directory). Complete the task below.",
      "Edit files in place; do not ask questions. Hidden tests grade the result after you finish.",
      "",
      prompt,
    ].join("\n");

    let output: AgentRunOutput | null = null;
    let runError: string | null = null;
    try {
      output = await agent.run({ cwd: workdir, prompt: wrapped, title: `taammul external ${taskId}` });
    } catch (err) {
      runError = err instanceof Error ? err.message : String(err);
    }
    const elapsed = Date.now() - startedMs;
    const usageFields =
      output !== null
        ? {
            inputTokens: output.usage.inputTokens,
            outputTokens: output.usage.outputTokens,
            cacheReadTokens: output.usage.cacheReadTokens,
            cacheWriteTokens: output.usage.cacheWriteTokens,
            cacheHitRate: cacheHitRate(output.usage),
            toolCalls: output.toolCalls,
          }
        : {};
    if (runError !== null) {
      return { ...base, ...usageFields, durationMs: elapsed, detail: `agent failed: ${runError.slice(0, 300)}` };
    }

    // Hidden acceptance tests are copied in only after the agent has finished.
    const acceptanceDir = join(taskDir, "acceptance");
    const acceptanceFiles = (await readdir(acceptanceDir)).filter((name) => name.endsWith(".test.mjs")).sort();
    if (acceptanceFiles.length === 0) throw new Error(`task ${taskId} has no acceptance tests`);
    await cp(acceptanceDir, join(workdir, ".acceptance"), { recursive: true });

    let passed = false;
    let detail = "";
    try {
      const env: NodeJS.ProcessEnv = { ...process.env, PWD: workdir };
      delete env["NODE_TEST_CONTEXT"];
      await execFileAsync(
        process.execPath,
        ["--test", ...acceptanceFiles.map((file) => join(".acceptance", file))],
        { cwd: workdir, env, timeout: 30_000, maxBuffer: 8 * 1024 * 1024 },
      );
      passed = true;
      detail = "acceptance tests passed";
    } catch (err) {
      const e = err as { stdout?: string | Buffer; stderr?: string | Buffer; killed?: boolean };
      const outputText = `${String(e.stdout ?? "")}${String(e.stderr ?? "")}`.trim();
      detail = outputText.slice(-500) || (e.killed === true ? "acceptance tests timed out" : "acceptance tests failed");
    }
    return { ...base, ...usageFields, passed, detail, durationMs: Date.now() - startedMs };
  } finally {
    await rm(workRoot, { recursive: true, force: true });
  }
}

export async function listExternalTasks(tasksDir: string): Promise<string[]> {
  const entries = await readdir(tasksDir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(tasksDir, entry.name))
    .sort();
}

export interface ExternalSuiteSummary {
  tasks: ExternalTaskResult[];
  passed: number;
  total: number;
  passRate: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheHitRate: number;
  toolCalls: number;
  durationMs: number;
}

export function summarizeExternalResults(tasks: readonly ExternalTaskResult[]): ExternalSuiteSummary {
  const totals = tasks.reduce(
    (acc, task) => ({
      inputTokens: acc.inputTokens + task.inputTokens,
      outputTokens: acc.outputTokens + task.outputTokens,
      cacheReadTokens: acc.cacheReadTokens + task.cacheReadTokens,
      cacheWriteTokens: acc.cacheWriteTokens + task.cacheWriteTokens,
      toolCalls: acc.toolCalls + task.toolCalls,
      durationMs: acc.durationMs + task.durationMs,
      passed: acc.passed + (task.passed ? 1 : 0),
    }),
    { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, toolCalls: 0, durationMs: 0, passed: 0 },
  );
  return {
    tasks: [...tasks],
    passed: totals.passed,
    total: tasks.length,
    passRate: tasks.length === 0 ? 0 : totals.passed / tasks.length,
    inputTokens: totals.inputTokens,
    outputTokens: totals.outputTokens,
    cacheReadTokens: totals.cacheReadTokens,
    cacheWriteTokens: totals.cacheWriteTokens,
    cacheHitRate: cacheHitRate({
      inputTokens: totals.inputTokens,
      cacheReadTokens: totals.cacheReadTokens,
      cacheWriteTokens: totals.cacheWriteTokens,
    }),
    toolCalls: totals.toolCalls,
    durationMs: totals.durationMs,
  };
}

export async function runExternalSuite(
  tasksDir: string,
  agent: AgentUnderTest,
  opts: { log?: (line: string) => void } = {},
): Promise<ExternalSuiteSummary> {
  const log = opts.log ?? (() => {});
  const results: ExternalTaskResult[] = [];
  for (const taskDir of await listExternalTasks(tasksDir)) {
    const result = await runExternalTask(taskDir, agent);
    results.push(result);
    log(
      `[external] ${result.taskId}: ${result.passed ? "PASS" : "FAIL"} (${(result.cacheHitRate * 100).toFixed(0)}% cache, ${result.inputTokens + result.cacheReadTokens + result.cacheWriteTokens + result.outputTokens} tokens, ${result.toolCalls} tools, ${result.durationMs}ms)`,
    );
  }
  return summarizeExternalResults(results);
}
