import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { git, WorktreeManager } from "../src/git.ts";
import { repoFixture } from "./helpers/repo.ts";

test("worktree: changes stay isolated until merge; merge lands them on main; cleanup removes branch", async () => {
  const fx = await repoFixture();
  try {
    const manager = new WorktreeManager({ repoRoot: fx.repo, worktreesDir: fx.worktreesDir });
    const wt = await manager.create("c1");
    assert.equal(wt.branch, "taammul/cycle-c1");
    assert.equal((await git(fx.repo, ["rev-parse", "HEAD"])).stdout.trim(), wt.baseSha);

    await mkdir(join(wt.path, "nested"), { recursive: true });
    await writeFile(join(wt.path, "nested", "feature.txt"), "shiny\n");
    await manager.commitAll(wt, "add feature");
    assert.deepEqual(await manager.changedFiles(wt), ["nested/feature.txt"]);

    // main is untouched before merge
    await assert.rejects(access(join(fx.repo, "nested", "feature.txt")));

    await manager.merge(wt, "merge c1");
    assert.equal(await readFile(join(fx.repo, "nested", "feature.txt"), "utf8"), "shiny\n");

    await manager.remove(wt);
    await assert.rejects(access(wt.path));
    const branches = await git(fx.repo, ["branch", "--list", "taammul/cycle-*"]);
    assert.equal(branches.stdout.trim(), "");
  } finally {
    await fx.cleanup();
  }
});

test("changedFiles reports added, modified, nested files; commitAll refuses empty commits", async () => {
  const fx = await repoFixture();
  try {
    const manager = new WorktreeManager({ repoRoot: fx.repo, worktreesDir: fx.worktreesDir });
    const wt = await manager.create("c2");
    await assert.rejects(manager.commitAll(wt, "nothing"), /no changes/);

    await writeFile(join(wt.path, "b.txt"), "b\n");
    await writeFile(join(wt.path, "README.md"), "changed\n");
    await mkdir(join(wt.path, "a"), { recursive: true });
    await writeFile(join(wt.path, "a", "c.txt"), "c\n");
    await manager.commitAll(wt, "multi");
    assert.deepEqual(await manager.changedFiles(wt), ["README.md", "a/c.txt", "b.txt"]);
    await manager.remove(wt);
  } finally {
    await fx.cleanup();
  }
});

test("worktree ids are validated against path and option injection", async () => {
  const fx = await repoFixture();
  try {
    const manager = new WorktreeManager({ repoRoot: fx.repo, worktreesDir: fx.worktreesDir });
    for (const bad of ["../evil", "a b", "", "x/y", "-flag", "a".repeat(65)]) {
      await assert.rejects(manager.create(bad), /invalid worktree id/);
    }
    const wt = await manager.create("cycle-1.ok");
    await manager.remove(wt);
  } finally {
    await fx.cleanup();
  }
});

test("concurrent cycles are isolated; conflicting merges fail loudly", async () => {
  const fx = await repoFixture();
  try {
    const manager = new WorktreeManager({ repoRoot: fx.repo, worktreesDir: fx.worktreesDir });
    const a = await manager.create("a");
    const b = await manager.create("b");

    await writeFile(join(a.path, "conflict.txt"), "from a\n");
    await manager.commitAll(a, "a change");
    // b does not see a's commit
    await assert.rejects(access(join(b.path, "conflict.txt")));

    await writeFile(join(b.path, "conflict.txt"), "from b\n");
    await manager.commitAll(b, "b change");

    await manager.merge(a, "merge a");
    await assert.rejects(manager.merge(b, "merge b"), /git merge/);

    await git(fx.repo, ["merge", "--abort"], { allowFailure: true });
    await manager.remove(a);
    await manager.remove(b);
  } finally {
    await fx.cleanup();
  }
});

test("commitAll never commits a node_modules symlink left in the worktree", async () => {
  const fx = await repoFixture();
  try {
    const manager = new WorktreeManager({ repoRoot: fx.repo, worktreesDir: fx.worktreesDir });
    const wt = await manager.create("c-nm");
    await symlink(join(fx.root, "wts"), join(wt.path, "node_modules"));
    await writeFile(join(wt.path, "feature.txt"), "real change\n");
    await manager.commitAll(wt, "only the real change");
    assert.deepEqual(await manager.changedFiles(wt), ["feature.txt"]);
    await manager.remove(wt);
  } finally {
    await fx.cleanup();
  }
});
