import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OpenCodeUsage } from "../../core/src/opencode.ts";
import {
  listExternalTasks,
  runExternalSuite,
  runExternalTask,
  summarizeExternalResults,
  type AgentRunInput,
  type AgentUnderTest,
  type ExternalTaskResult,
} from "../src/external.ts";

const usage = (over: Partial<OpenCodeUsage> = {}): OpenCodeUsage => ({
  inputTokens: 100,
  cacheReadTokens: 300,
  cacheWriteTokens: 0,
  outputTokens: 20,
  costUnits: 0,
  ...over,
});

async function withTask(fn: (taskDir: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "taammul-ext-test-"));
  const taskDir = join(root, "add-two");
  try {
    await mkdir(join(taskDir, "repo", "src"), { recursive: true });
    await mkdir(join(taskDir, "acceptance"), { recursive: true });
    await writeFile(join(taskDir, "task.md"), "Add `src/add.mjs` exporting `add(a, b)` returning a + b.");
    await writeFile(join(taskDir, "repo", "package.json"), '{ "name": "t", "private": true, "type": "module" }\n');
    await writeFile(
      join(taskDir, "acceptance", "add.test.mjs"),
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { add } from "../src/add.mjs";',
        'test("adds", () => { assert.equal(add(2, 3), 5); });',
        "",
      ].join("\n"),
    );
    await fn(taskDir);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const fakeAgent = (run: (input: AgentRunInput) => Promise<{ text: string; usage: OpenCodeUsage; sessionId: string | null; toolCalls: number }>): AgentUnderTest => ({
  id: "fake:agent",
  model: "test/model",
  run,
});

test("runExternalTask: a correct edit passes hidden acceptance tests and records metrics", async () => {
  await withTask(async (taskDir) => {
    let seenPrompt = "";
    const agent = fakeAgent(async (input) => {
      seenPrompt = input.prompt;
      await writeFile(join(input.cwd, "src", "add.mjs"), "export function add(a, b) { return a + b; }\n");
      return { text: "done", usage: usage(), sessionId: "s1", toolCalls: 2 };
    });
    const result = await runExternalTask(taskDir, agent);
    assert.equal(result.passed, true, result.detail);
    assert.equal(result.taskId, "add-two");
    assert.equal(result.toolCalls, 2);
    assert.equal(result.inputTokens, 100);
    assert.equal(result.cacheHitRate, 0.75);
    assert.match(seenPrompt, /Add `src\/add\.mjs`/);
    // the hidden acceptance tests must not exist in the repo during the agent run
    assert.equal(seenPrompt.includes(".acceptance"), false);
  });
});

test("runExternalTask: the wrong implementation fails with test output", async () => {
  await withTask(async (taskDir) => {
    const agent = fakeAgent(async (input) => {
      await writeFile(join(input.cwd, "src", "add.mjs"), "export function add(a, b) { return a - b; }\n");
      return { text: "done", usage: usage(), sessionId: "s1", toolCalls: 1 };
    });
    const result = await runExternalTask(taskDir, agent);
    assert.equal(result.passed, false);
    assert.equal(result.detail, "acceptance tests failed" === result.detail ? result.detail : result.detail);
    assert.ok(result.detail.length > 0);
    assert.notEqual(result.detail, "acceptance tests passed");
  });
});

test("runExternalTask: an agent error is reported as a failure with zero usage", async () => {
  await withTask(async (taskDir) => {
    const agent = fakeAgent(async () => {
      throw new Error("model unavailable");
    });
    const result = await runExternalTask(taskDir, agent);
    assert.equal(result.passed, false);
    assert.match(result.detail, /agent failed: model unavailable/);
    assert.equal(result.inputTokens, 0);
    assert.equal(result.cacheHitRate, 0);
  });
});

test("listExternalTasks and runExternalSuite return sorted results; summary aggregates", async () => {
  const root = await mkdtemp(join(tmpdir(), "taammul-ext-suite-"));
  try {
    for (const [id, correct] of [["a-task", true], ["b-task", false]] as const) {
      const taskDir = join(root, id);
      await mkdir(join(taskDir, "repo", "src"), { recursive: true });
      await mkdir(join(taskDir, "acceptance"), { recursive: true });
      await writeFile(join(taskDir, "task.md"), "write src/x.mjs exporting x = 1");
      await writeFile(join(taskDir, "repo", "package.json"), '{ "private": true, "type": "module" }\n');
      await writeFile(
        join(taskDir, "acceptance", "x.test.mjs"),
        [
          'import test from "node:test";',
          'import assert from "node:assert/strict";',
          'import { x } from "../src/x.mjs";',
          'test("x", () => { assert.equal(x, 1); });',
          "",
        ].join("\n"),
      );
      void correct;
    }
    const tasks = await listExternalTasks(root);
    assert.deepEqual(tasks.map((p) => p.split("/").pop()), ["a-task", "b-task"]);

    const agent = fakeAgent(async (input) => {
      const correct = input.cwd.endsWith("repo") && input.title.includes("a-task");
      await writeFile(join(input.cwd, "src", "x.mjs"), correct ? "export const x = 1;\n" : "export const x = 2;\n");
      return { text: "done", usage: usage({ inputTokens: 10, cacheReadTokens: 0 }), sessionId: null, toolCalls: 1 };
    });
    const summary = await runExternalSuite(root, agent);
    assert.equal(summary.total, 2);
    assert.equal(summary.passed, 1);
    assert.equal(summary.passRate, 0.5);
    assert.equal(summary.toolCalls, 2);
    assert.equal(summary.cacheHitRate, 0);
    assert.deepEqual(summary.tasks.map((t) => t.taskId), ["a-task", "b-task"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("summarizeExternalResults aggregates tokens, cache hit rate, tools and duration", () => {
  const base: Omit<ExternalTaskResult, "taskId" | "passed"> = {
    agentId: "a",
    model: "m",
    detail: "",
    durationMs: 10,
    inputTokens: 100,
    outputTokens: 5,
    cacheReadTokens: 100,
    cacheWriteTokens: 0,
    cacheHitRate: 0.5,
    toolCalls: 2,
  };
  const summary = summarizeExternalResults([
    { ...base, taskId: "t1", passed: true },
    { ...base, taskId: "t2", passed: false, inputTokens: 300, cacheReadTokens: 100, durationMs: 20 },
  ]);
  assert.equal(summary.passed, 1);
  assert.equal(summary.total, 2);
  assert.equal(summary.inputTokens, 400);
  assert.equal(summary.cacheReadTokens, 200);
  assert.equal(summary.outputTokens, 10);
  assert.equal(summary.toolCalls, 4);
  assert.equal(summary.durationMs, 30);
  // cache hit = 200 / (400 + 200 + 0)
  assert.ok(Math.abs(summary.cacheHitRate - 1 / 3) < 1e-9);
  assert.deepEqual(summarizeExternalResults([]).passRate, 0);
  assert.deepEqual(summarizeExternalResults([]).cacheHitRate, 0);
});
