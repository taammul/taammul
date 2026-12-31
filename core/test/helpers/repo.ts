import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../../src/git.ts";

export interface RepoFixture {
  root: string;
  repo: string;
  worktreesDir: string;
  cleanup: () => Promise<void>;
}

/** Temporary git repo with one initial commit on `main`. */
export async function repoFixture(): Promise<RepoFixture> {
  const root = await mkdtemp(join(tmpdir(), "taammul-git-"));
  const repo = join(root, "repo");
  await mkdir(repo, { recursive: true });
  await git(repo, ["init", "-b", "main"]);
  await git(repo, ["config", "user.name", "Test"]);
  await git(repo, ["config", "user.email", "test@example.com"]);
  await writeFile(join(repo, "README.md"), "hello\n");
  await git(repo, ["add", "-A"]);
  await git(repo, ["commit", "-m", "init"]);
  return {
    root,
    repo,
    worktreesDir: join(root, "wts"),
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}
