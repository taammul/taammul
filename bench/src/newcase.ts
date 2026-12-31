// Independent fail-before/pass-after check (SPEC B6). Trusted bench code:
// overlay the candidate's test/bench case files onto a checkout of the parent
// commit and require at least one of them to fail there. Pass-after is already
// established by the candidate's verify + bench runs.

import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface NewCaseCheck {
  ok: boolean;
  detail: string;
}

export interface VerifyNewCaseOptions {
  /** Candidate worktree whose HEAD is the single cycle commit. */
  worktreePath: string;
  /** Main repo root; its node_modules is linked into the parent checkout. */
  mainRoot: string;
  testTimeoutMs?: number;
  benchTimeoutMs?: number;
}

const TEST_FILE = /^.+\.test\.[cm]?[jt]sx?$/;
const BENCH_CASE_FILE = /^bench\/versions\/[^/]+\/(?:scenarios\.jsonl|manipulation\/[^/]+\.jsonl)$/;

export function isCaseFile(file: string): "test" | "bench" | null {
  if (TEST_FILE.test(file)) return "test";
  if (BENCH_CASE_FILE.test(file)) return "bench";
  return null;
}

interface RunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

async function run(
  command: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
): Promise<RunResult> {
  try {
    // Strip the parent node:test context; otherwise a nested `node --test` child
    // thinks it is being run recursively and silently skips every file (exit 0).
    const env: NodeJS.ProcessEnv = { ...process.env, PWD: cwd };
    delete env["NODE_TEST_CONTEXT"];
    const { stdout, stderr } = await execFileAsync(command, [...args], {
      cwd,
      env,
      timeout: timeoutMs,
      killSignal: "SIGKILL",
      maxBuffer: 64 * 1024 * 1024,
    });
    return { ok: true, stdout: String(stdout), stderr: String(stderr), timedOut: false };
  } catch (err) {
    const e = err as {
      stdout?: string | Buffer;
      stderr?: string | Buffer;
      killed?: boolean;
      signal?: string;
    };
    return {
      ok: false,
      stdout: String(e.stdout ?? ""),
      stderr: String(e.stderr ?? ""),
      timedOut: e.killed === true || e.signal === "SIGKILL",
    };
  }
}

async function gitQuiet(cwd: string, args: readonly string[]): Promise<RunResult> {
  return run("git", args, cwd, 30_000);
}

export async function verifyNewCase(opts: VerifyNewCaseOptions): Promise<NewCaseCheck> {
  const { worktreePath, mainRoot } = opts;
  const changedRun = await run(
    "git",
    ["diff", "--name-only", "--no-renames", "-z", "HEAD~1", "HEAD"],
    worktreePath,
    30_000,
  );
  if (!changedRun.ok) {
    return { ok: false, detail: `cannot diff candidate against parent: ${changedRun.stderr.slice(-300)}` };
  }
  const changed = changedRun.stdout.split("\0").filter((file) => file !== "");
  const tests = changed.filter((file) => isCaseFile(file) === "test");
  const benchCases = changed.filter((file) => isCaseFile(file) === "bench");
  if (tests.length === 0 && benchCases.length === 0) {
    return { ok: false, detail: "no test or bench case file added or changed" };
  }

  // git worktree needs a non-existent target dir; mkdtemp gives us a safe parent.
  const base = await mkdtemp(join(tmpdir(), "taammul-parent-"));
  const parentDir = join(base, "parent");
  let added = false;
  try {
    const add = await gitQuiet(worktreePath, ["worktree", "add", "--detach", parentDir, "HEAD~1"]);
    if (!add.ok) {
      return { ok: false, detail: `cannot create parent checkout: ${add.stderr.slice(-300)}` };
    }
    added = true;

    try {
      await symlink(join(mainRoot, "node_modules"), join(parentDir, "node_modules"));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }

    for (const file of [...tests, ...benchCases]) {
      const destination = join(parentDir, file);
      await mkdir(dirname(destination), { recursive: true });
      await cp(join(worktreePath, file), destination);
    }

    const failures: string[] = [];
    for (const file of tests) {
      const result = await run(
        process.execPath,
        ["--import", "tsx", "--test", file],
        parentDir,
        opts.testTimeoutMs ?? 60_000,
      );
      if (!result.ok) failures.push(`test ${file}${result.timedOut ? " (timeout)" : ""}`);
    }
    if (benchCases.length > 0) {
      const result = await run(
        process.execPath,
        ["--import", "tsx", "bench/src/cli.ts", "--no-write", "--json"],
        parentDir,
        opts.benchTimeoutMs ?? 120_000,
      );
      if (!result.ok) failures.push(`bench case(s) ${benchCases.join(", ")}`);
    }

    if (failures.length > 0) {
      return { ok: true, detail: `fail-before confirmed on parent: ${failures.join("; ")}` };
    }
    return { ok: false, detail: "candidate cases also pass on the parent commit (no fail-before)" };
  } finally {
    if (added) {
      await gitQuiet(worktreePath, ["worktree", "remove", "--force", parentDir]);
      await gitQuiet(worktreePath, ["worktree", "prune"]);
    }
    await rm(base, { recursive: true, force: true });
  }
}
