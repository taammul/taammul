import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateLiveTask, type LiveTask } from "../src/live.ts";

test("evaluateLiveTask: reply-regex trims and anchors", async () => {
  const task: LiveTask = {
    id: "pong",
    prompt: "x",
    check: { type: "reply-regex", pattern: "^PONG$" },
  };
  assert.equal((await evaluateLiveTask(task, { text: "PONG\n", cwd: "/tmp" })).passed, true);
  const bad = await evaluateLiveTask(task, { text: "PONG PONG", cwd: "/tmp" });
  assert.equal(bad.passed, false);
  assert.match(bad.detail ?? "", /did not match/);
});

test("evaluateLiveTask: file-equals checks content ignoring surrounding whitespace", async () => {
  const dir = await mkdtemp(join(tmpdir(), "taammul-live-test-"));
  try {
    const task: LiveTask = {
      id: "file",
      prompt: "x",
      check: { type: "file-equals", path: "hello.txt", equals: "taammul" },
    };
    const missing = await evaluateLiveTask(task, { text: "", cwd: dir });
    assert.equal(missing.passed, false);
    assert.match(missing.detail ?? "", /missing or unreadable/);

    await writeFile(join(dir, "hello.txt"), "taammul\n");
    assert.equal((await evaluateLiveTask(task, { text: "", cwd: dir })).passed, true);

    await writeFile(join(dir, "hello.txt"), "something else\n");
    const wrong = await evaluateLiveTask(task, { text: "", cwd: dir });
    assert.equal(wrong.passed, false);
    assert.match(wrong.detail ?? "", /content mismatch/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
