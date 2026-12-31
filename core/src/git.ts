// Git worktree isolation for improvement cycles (ARCHITECTURE §7, PLAN Phase 0).
// Every cycle works on its own branch + worktree; nothing touches the repo's
// current branch until the merge decision says so.

import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface GitOutput {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export async function git(
  cwd: string,
  args: readonly string[],
  opts: { allowFailure?: boolean } = {},
): Promise<GitOutput> {
  try {
    const { stdout, stderr } = await execFileAsync("git", [...args], {
      cwd,
      maxBuffer: 16 * 1024 * 1024,
    });
    return { stdout: String(stdout), stderr: String(stderr), exitCode: 0 };
  } catch (err) {
    const e = err as { stdout?: string | Buffer; stderr?: string | Buffer; message?: string; code?: unknown };
    const out: GitOutput = {
      stdout: String(e.stdout ?? ""),
      stderr: String(e.stderr ?? ""),
      exitCode: typeof e.code === "number" ? e.code : 1,
    };
    if (opts.allowFailure) return out;
    throw new Error(`git ${args.join(" ")} failed: ${(out.stderr || e.message || "").trim()}`);
  }
}

export interface Worktree {
  id: string;
  path: string;
  branch: string;
  baseSha: string;
}

export interface WorktreeAuthor {
  name: string;
  email: string;
}

export interface WorktreeManagerOptions {
  repoRoot: string;
  worktreesDir: string;
  author?: WorktreeAuthor;
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export class WorktreeManager {
  readonly #repoRoot: string;
  readonly #worktreesDir: string;
  readonly #author: WorktreeAuthor | undefined;

  constructor(opts: WorktreeManagerOptions) {
    this.#repoRoot = resolve(opts.repoRoot);
    this.#worktreesDir = resolve(opts.worktreesDir);
    this.#author = opts.author;
  }

  get repoRoot(): string {
    return this.#repoRoot;
  }

  #identityArgs(): string[] {
    return this.#author
      ? ["-c", `user.name=${this.#author.name}`, "-c", `user.email=${this.#author.email}`]
      : [];
  }

  /** Create an isolated worktree on a new branch from baseRef. */
  async create(id: string, baseRef = "HEAD"): Promise<Worktree> {
    if (!ID_PATTERN.test(id)) throw new Error(`invalid worktree id: ${id}`);
    const { stdout } = await git(this.#repoRoot, ["rev-parse", "--verify", `${baseRef}^{commit}`]);
    const baseSha = stdout.trim();
    const branch = `taammul/cycle-${id}`;
    const path = join(this.#worktreesDir, id);
    await mkdir(this.#worktreesDir, { recursive: true });
    await git(this.#repoRoot, ["worktree", "add", "-b", branch, path, baseSha]);
    return { id, path, branch, baseSha };
  }

  /** Stage and commit everything in the worktree; fails when there are no changes. */
  async commitAll(worktree: Worktree, message: string): Promise<void> {
    await git(worktree.path, ["add", "-A"]);
    // Never commit dependencies or the harness-provided node_modules symlink.
    await git(worktree.path, ["rm", "-r", "--cached", "-q", "--ignore-unmatch", "node_modules"], {
      allowFailure: true,
    });
    const staged = await git(worktree.path, ["diff", "--cached", "--quiet"], { allowFailure: true });
    if (staged.exitCode === 0) throw new Error("implementer produced no changes");
    await git(worktree.path, [...this.#identityArgs(), "commit", "-m", message]);
  }

  /**
   * Files changed between the worktree base commit and its HEAD.
   * `--no-renames -z`: a rename reports both the old (possibly protected) path
   * and the new one, and paths are NUL-separated and unquoted (non-ASCII safe).
   */
  async changedFiles(worktree: Worktree): Promise<string[]> {
    const { stdout } = await git(worktree.path, [
      "diff",
      "--name-only",
      "--no-renames",
      "-z",
      worktree.baseSha,
      "HEAD",
    ]);
    return stdout.split("\0").filter((path) => path !== "");
  }

  /** Files newly added between the worktree base commit and its HEAD. */
  async addedFiles(worktree: Worktree): Promise<string[]> {
    const { stdout } = await git(worktree.path, [
      "diff",
      "--name-only",
      "--diff-filter=A",
      "--no-renames",
      "-z",
      worktree.baseSha,
      "HEAD",
    ]);
    return stdout.split("\0").filter((path) => path !== "");
  }

  /** Merge the cycle branch into the repo's current branch; returns the merge commit sha. */
  async merge(worktree: Worktree, message: string): Promise<string> {
    try {
      await git(this.#repoRoot, [...this.#identityArgs(), "merge", "--no-ff", worktree.branch, "-m", message]);
    } catch (err) {
      // Never leave the repo in a conflicted merge state.
      await git(this.#repoRoot, ["merge", "--abort"], { allowFailure: true });
      throw err;
    }
    return (await git(this.#repoRoot, ["rev-parse", "HEAD"])).stdout.trim();
  }

  /** Revert a merge commit on the repo's current branch (post-merge ratchet). */
  async revert(mergeSha: string): Promise<void> {
    try {
      await git(this.#repoRoot, [...this.#identityArgs(), "revert", "--no-edit", "-m", "1", mergeSha]);
    } catch (err) {
      await git(this.#repoRoot, ["revert", "--abort"], { allowFailure: true });
      throw err;
    }
  }

  /** Remove the worktree and (by default) delete its branch. */
  async remove(worktree: Worktree, opts: { deleteBranch?: boolean } = {}): Promise<void> {
    await git(this.#repoRoot, ["worktree", "remove", "--force", worktree.path], { allowFailure: true });
    await git(this.#repoRoot, ["worktree", "prune"], { allowFailure: true });
    if (opts.deleteBranch !== false) {
      await git(this.#repoRoot, ["branch", "-D", worktree.branch], { allowFailure: true });
    }
  }
}
