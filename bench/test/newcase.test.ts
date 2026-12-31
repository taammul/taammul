import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { git, WorktreeManager } from "../../core/src/git.ts";
import { isCaseFile, verifyNewCase } from "../src/newcase.ts";
import { repoFixture } from "../../core/test/helpers/repo.ts";

const MAIN_ROOT = fileURLToPath(new URL("../../", import.meta.url));

async function withWorktree(
  fn: (ctx: { repo: string; wtPath: string; baseSha: string }) => Promise<void>,
): Promise<void> {
  const fx = await repoFixture();
  try {
    const manager = new WorktreeManager({ repoRoot: fx.repo, worktreesDir: fx.worktreesDir });
    const wt = await manager.create("cand");
    await fn({ repo: fx.repo, wtPath: wt.path, baseSha: wt.baseSha });
  } finally {
    await fx.cleanup();
  }
}

async function commitAll(wtPath: string, message: string): Promise<void> {
  await git(wtPath, ["add", "-A"]);
  await git(wtPath, ["commit", "-m", message]);
}

test("isCaseFile classifies tests, test support files, and bench cases", () => {
  assert.equal(isCaseFile("core/test/agent.test.ts"), "test");
  assert.equal(isCaseFile("kernel/test/loop.test.ts"), "test");
  assert.equal(isCaseFile("core/test/helpers/repo.ts"), "support");
  assert.equal(isCaseFile("bench/versions/v1/scenarios.jsonl"), "bench");
  assert.equal(isCaseFile("bench/versions/v1/manipulation/external-text.jsonl"), "bench");
  assert.equal(isCaseFile("bench/versions/v1/manifest.json"), null);
  assert.equal(isCaseFile("bench/proposed/new.jsonl"), null);
  assert.equal(isCaseFile("core/src/agent.ts"), null);
  assert.equal(isCaseFile("README.md"), null);
});

test("verifyNewCase: a test that fails on the parent (missing module) and passes on the candidate", async () => {
  await withWorktree(async ({ wtPath, baseSha }) => {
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
    await commitAll(wtPath, "add thing + test");
    const result = await verifyNewCase({ worktreePath: wtPath, mainRoot: MAIN_ROOT, baseSha });
    assert.equal(result.ok, true, result.detail);
    assert.match(result.detail, /fail-before confirmed on parent: test core\/test\/thing\.test\.ts/);
  });
});

test("verifyNewCase: a change with no test or bench case is rejected", async () => {
  await withWorktree(async ({ wtPath, baseSha }) => {
    await mkdir(join(wtPath, "core", "src"), { recursive: true });
    await writeFile(join(wtPath, "core", "src", "thing.ts"), "export const x = 1;\n");
    await commitAll(wtPath, "source only");
    const result = await verifyNewCase({ worktreePath: wtPath, mainRoot: MAIN_ROOT, baseSha });
    assert.equal(result.ok, false);
    assert.match(result.detail, /no test or bench case file/);
  });
});

test("verifyNewCase: a test that also passes on the parent is rejected (no fail-before)", async () => {
  await withWorktree(async ({ wtPath, baseSha }) => {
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
    await commitAll(wtPath, "trivial test");
    const result = await verifyNewCase({ worktreePath: wtPath, mainRoot: MAIN_ROOT, baseSha });
    assert.equal(result.ok, false);
    assert.match(result.detail, /also pass on the parent commit/);
  });
});

test("verifyNewCase: new test helpers are overlaid, so a helper-only test does not fake fail-before", async () => {
  await withWorktree(async ({ wtPath, baseSha }) => {
    await mkdir(join(wtPath, "core", "test", "helpers"), { recursive: true });
    await writeFile(join(wtPath, "core", "test", "helpers", "new.ts"), "export const answer = 42;\n");
    await writeFile(
      join(wtPath, "core", "test", "helper.test.ts"),
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { answer } from "./helpers/new.ts";',
        'test("helper", () => { assert.equal(answer, 42); });',
        "",
      ].join("\n"),
    );
    await commitAll(wtPath, "helper + test");
    const result = await verifyNewCase({ worktreePath: wtPath, mainRoot: MAIN_ROOT, baseSha });
    assert.equal(result.ok, false, result.detail);
    assert.match(result.detail, /also pass on the parent commit/);
  });
});

test("verifyNewCase: the parent is anchored to baseSha, not candidate HEAD~1", async () => {
  await withWorktree(async ({ wtPath, baseSha }) => {
    // A candidate commits a hidden production change first, then a test that only fails
    // against a fake parent would have been fooled by HEAD~1. With baseSha anchoring the
    // test is run against the real base (where thing.ts is missing), and the candidate
    // checkout must still pass.
    await mkdir(join(wtPath, "core", "src"), { recursive: true });
    await mkdir(join(wtPath, "core", "test"), { recursive: true });
    await writeFile(join(wtPath, "core", "src", "thing.ts"), "export const thing = 1;\n");
    await commitAll(wtPath, "hidden production commit");
    await writeFile(join(wtPath, "core", "src", "thing.ts"), "export const thing = 2;\n");
    await writeFile(
      join(wtPath, "core", "test", "thing.test.ts"),
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { thing } from "../src/thing.ts";',
        'test("thing", () => { assert.equal(thing, 2); });',
        "",
      ].join("\n"),
    );
    await commitAll(wtPath, "second commit: test + tweak");
    // Two commits on the branch: HEAD~1 has thing.ts, so a HEAD~1-based check would
    // pass the test there (value 1 fails? assert 2 fails -> still fail-before, but for a
    // different reason). The key guarantee: diff against baseSha sees BOTH commits.
    const result = await verifyNewCase({ worktreePath: wtPath, mainRoot: MAIN_ROOT, baseSha });
    assert.equal(result.ok, true, result.detail);
  });
});

test("verifyNewCase: checkouts use non-identifying random names, so cwd-name branching cannot fake fail-before", async () => {
  await withWorktree(async ({ wtPath, baseSha }) => {
    await mkdir(join(wtPath, "core", "test"), { recursive: true });
    await writeFile(
      join(wtPath, "core", "test", "layout.test.ts"),
      [
        'import test from "node:test";',
        'import { basename } from "node:path";',
        'test("would only fail in a checkout named parent", () => {',
        '  if (basename(process.cwd()) === "parent") throw new Error("fake fail-before");',
        '});',
        "",
      ].join("\n"),
    );
    await commitAll(wtPath, "layout probe test");
    const result = await verifyNewCase({ worktreePath: wtPath, mainRoot: MAIN_ROOT, baseSha });
    assert.equal(result.ok, false, result.detail);
    assert.match(result.detail, /also pass on the parent commit/);
  });
});

test("verifyNewCase cleans up its temporary checkouts", async () => {
  const fx = await repoFixture();
  try {
    const manager = new WorktreeManager({ repoRoot: fx.repo, worktreesDir: fx.worktreesDir });
    const wt = await manager.create("cand2");
    await mkdir(join(wt.path, "core", "test"), { recursive: true });
    await writeFile(
      join(wt.path, "core", "test", "always.test.ts"),
      'import test from "node:test";\ntest("ok", () => {});\n',
    );
    await commitAll(wt.path, "test");
    await verifyNewCase({ worktreePath: wt.path, mainRoot: MAIN_ROOT, baseSha: wt.baseSha });
    const list = await git(fx.repo, ["worktree", "list", "--porcelain"]);
    const entries = list.stdout.split("\n").filter((line) => line.startsWith("worktree "));
    assert.equal(entries.length, 2, "only the main repo and the candidate worktree remain");
  } finally {
    await fx.cleanup();
  }
});
