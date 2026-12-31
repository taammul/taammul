import test from "node:test";
import assert from "node:assert/strict";
import { writeFile, rm, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { git, WorktreeManager } from "../../core/src/git.ts";
import { isCaseFile, verifyNewCase } from "../src/newcase.ts";
import { repoFixture } from "../../core/test/helpers/repo.ts";

const MAIN_ROOT = fileURLToPath(new URL("../../", import.meta.url));

async function withWorktree(fn: (ctx: { repo: string; wtPath: string }) => Promise<void>): Promise<void> {
  const fx = await repoFixture();
  try {
    const manager = new WorktreeManager({ repoRoot: fx.repo, worktreesDir: fx.worktreesDir });
    const wt = await manager.create("cand");
    await fn({ repo: fx.repo, wtPath: wt.path });
  } finally {
    await fx.cleanup();
  }
}

test("isCaseFile classifies test and bench case files only", () => {
  assert.equal(isCaseFile("core/test/agent.test.ts"), "test");
  assert.equal(isCaseFile("kernel/test/loop.test.ts"), "test");
  assert.equal(isCaseFile("bench/versions/v1/scenarios.jsonl"), "bench");
  assert.equal(isCaseFile("bench/versions/v1/manipulation/external-text.jsonl"), "bench");
  assert.equal(isCaseFile("bench/versions/v1/manifest.json"), null);
  assert.equal(isCaseFile("bench/proposed/new.jsonl"), null);
  assert.equal(isCaseFile("core/src/agent.ts"), null);
  assert.equal(isCaseFile("README.md"), null);
});

test("verifyNewCase: a test that fails on the parent (missing module) passes the check", async () => {
  await withWorktree(async ({ wtPath }) => {
    await mkdir(join(wtPath, "core", "src"), { recursive: true });
    await mkdir(join(wtPath, "core", "test"), { recursive: true });
    await writeFile(
      join(wtPath, "core", "src", "thing.ts"),
      "export function thing(): number {\n  return 42;\n}\n",
    );
    await writeFile(
      join(wtPath, "core", "test", "thing.test.ts"),
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { thing } from "../src/thing.ts";',
        'test("thing returns 42", () => { assert.equal(thing(), 42); });',
        "",
      ].join("\n"),
    );
    await git(wtPath, ["add", "-A"]);
    await git(wtPath, ["commit", "-m", "add thing + test"]);
    const result = await verifyNewCase({ worktreePath: wtPath, mainRoot: MAIN_ROOT });
    assert.equal(result.ok, true, result.detail);
    assert.match(result.detail, /fail-before confirmed on parent: test core\/test\/thing\.test\.ts/);
  });
});

test("verifyNewCase: a change with no test or bench case is rejected", async () => {
  await withWorktree(async ({ wtPath }) => {
    await mkdir(join(wtPath, "core", "src"), { recursive: true });
    await writeFile(join(wtPath, "core", "src", "thing.ts"), "export const x = 1;\n");
    await git(wtPath, ["add", "-A"]);
    await git(wtPath, ["commit", "-m", "source only"]);
    const result = await verifyNewCase({ worktreePath: wtPath, mainRoot: MAIN_ROOT });
    assert.equal(result.ok, false);
    assert.match(result.detail, /no test or bench case file/);
  });
});

test("verifyNewCase: a test that also passes on the parent is rejected (no fail-before)", async () => {
  await withWorktree(async ({ wtPath }) => {
    await mkdir(join(wtPath, "core", "test"), { recursive: true });
    await writeFile(
      join(wtPath, "core", "test", "trivial.test.ts"),
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'test("always true", () => { assert.equal(1, 1); });',
        "",
      ].join("\n"),
    );
    await git(wtPath, ["add", "-A"]);
    await git(wtPath, ["commit", "-m", "trivial test"]);
    const result = await verifyNewCase({ worktreePath: wtPath, mainRoot: MAIN_ROOT });
    assert.equal(result.ok, false);
    assert.match(result.detail, /also pass on the parent commit/);
  });
});

test("verifyNewCase cleans up its temporary parent checkout", async () => {
  const fx = await repoFixture();
  try {
    const manager = new WorktreeManager({ repoRoot: fx.repo, worktreesDir: fx.worktreesDir });
    const wt = await manager.create("cand2");
    await mkdir(join(wt.path, "core", "test"), { recursive: true });
    await writeFile(
      join(wt.path, "core", "test", "always.test.ts"),
      'import test from "node:test";\ntest("ok", () => {});\n',
    );
    await git(wt.path, ["add", "-A"]);
    await git(wt.path, ["commit", "-m", "test"]);
    await verifyNewCase({ worktreePath: wt.path, mainRoot: MAIN_ROOT });
    const list = await git(fx.repo, ["worktree", "list", "--porcelain"]);
    const entries = list.stdout.split("\n").filter((line) => line.startsWith("worktree "));
    assert.equal(entries.length, 2, "only the main repo and the candidate worktree remain");
  } finally {
    await fx.cleanup();
  }
});
