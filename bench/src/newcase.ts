// Independent fail-before/pass-after check (SPEC B6). Trusted bench code:
//   1. checkout the TRUSTED parent (baseSha) and overlay the candidate's changed
//      case files (tests + test helpers/fixtures + bench case files) -> cases must fail;
//   2. checkout the candidate HEAD -> the same cases must pass.
// Anchoring on baseSha (not candidate-controlled HEAD~1) means extra commits
// cannot hide code from review or fake the parent.

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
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
  /** Candidate worktree (implementer commit at HEAD). */
  worktreePath: string;
  /** Main repo root; its node_modules is linked into throwaway checkouts. */
  mainRoot: string;
  /** Trusted base commit of the cycle (Worktree.baseSha); never derived from candidate HEAD. */
  baseSha: string;
  testTimeoutMs?: number;
  benchTimeoutMs?: number;
}

const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const TEST_SUPPORT = /(^|\/)(?:tests?|__tests__|fixtures?|testdata|__snapshots__)\//;
const SNAPSHOT = /\.snap$/;
const BENCH_CASE_FILE = /^bench\/versions\/[^/]+\/(?:scenarios\.jsonl|manipulation\/[^/]+\.jsonl|live-tasks\.jsonl)$/;

/** "test" = executed by node --test; "support" = overlay-only helpers/fixtures; "bench" = bench case files. */
export function isCaseFile(file: string): "test" | "support" | "bench" | null {
  if (TEST_FILE.test(file)) return "test";
  if (BENCH_CASE_FILE.test(file)) return "bench";
  if (TEST_SUPPORT.test(file) || SNAPSHOT.test(file)) return "support";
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
    const e = err as { stdout?: string | Buffer; stderr?: string | Buffer; killed?: boolean; signal?: string };
    return {
      ok: false,
      stdout: String(e.stdout ?? ""),
      stderr: String(e.stderr ?? ""),
      timedOut: e.killed === true || e.signal === "SIGKILL",
    };
  }
}

interface CaseRun {
  testFailures: string[];
  benchFailed: boolean;
}

async function runCases(
  dir: string,
  testFiles: readonly string[],
  benchFiles: readonly string[],
  opts: VerifyNewCaseOptions,
): Promise<CaseRun> {
  const testFailures: string[] = [];
  for (const file of testFiles) {
    const result = await run(
      process.execPath,
      ["--import", "tsx", "--test", file],
      dir,
      opts.testTimeoutMs ?? 60_000,
    );
    if (!result.ok) testFailures.push(`${file}${result.timedOut ? " (timeout)" : ""}`);
  }
  let benchFailed = false;
  if (benchFiles.length > 0) {
    const result = await run(
      process.execPath,
      ["--import", "tsx", "bench/src/cli.ts", "--no-write", "--json"],
      dir,
      opts.benchTimeoutMs ?? 120_000,
    );
    benchFailed = !result.ok;
  }
  return { testFailures, benchFailed };
}

async function linkModules(mainRoot: string, dir: string): Promise<void> {
  try {
    await symlink(join(mainRoot, "node_modules"), join(dir, "node_modules"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
}

export async function verifyNewCase(opts: VerifyNewCaseOptions): Promise<NewCaseCheck> {
  const { worktreePath, mainRoot, baseSha } = opts;
  if (baseSha.trim() === "") return { ok: false, detail: "missing trusted baseSha" };

  const changedRun = await run(
    "git",
    ["diff", "--name-only", "--no-renames", "-z", baseSha, "HEAD"],
    worktreePath,
    30_000,
  );
  if (!changedRun.ok) {
    return { ok: false, detail: `cannot diff candidate against base: ${changedRun.stderr.slice(-300)}` };
  }
  const changed = changedRun.stdout.split("\0").filter((file) => file !== "");
  const tests = changed.filter((file) => isCaseFile(file) === "test");
  const support = changed.filter((file) => isCaseFile(file) === "support");
  const benchCases = changed.filter((file) => isCaseFile(file) === "bench");
  if (tests.length === 0 && benchCases.length === 0) {
    return { ok: false, detail: "no test or bench case file added or changed" };
  }

  // Non-identifying random checkout paths in SEPARATE temp roots, so a candidate
  // test cannot branch on directory names or reach the other checkout via "../".
  const parentBase = await mkdtemp(join(tmpdir(), "taammul-nc-"));
  const candidateBase = await mkdtemp(join(tmpdir(), "taammul-nc-"));
  const parentDir = join(parentBase, randomBytes(8).toString("hex"));
  const candidateDir = join(candidateBase, randomBytes(8).toString("hex"));
  let addedParent = false;
  let addedCandidate = false;
  try {
    const addParent = await run("git", ["worktree", "add", "--detach", parentDir, baseSha], worktreePath, 30_000);
    if (!addParent.ok) return { ok: false, detail: `cannot create parent checkout: ${addParent.stderr.slice(-300)}` };
    addedParent = true;
    const addCandidate = await run("git", ["worktree", "add", "--detach", candidateDir, "HEAD"], worktreePath, 30_000);
    if (!addCandidate.ok) return { ok: false, detail: `cannot create candidate checkout: ${addCandidate.stderr.slice(-300)}` };
    addedCandidate = true;

    await linkModules(mainRoot, parentDir);
    await linkModules(mainRoot, candidateDir);

    // Parent = trusted base + candidate's changed case files (tests, helpers, fixtures, bench cases).
    for (const file of [...tests, ...support, ...benchCases]) {
      const destination = join(parentDir, file);
      await mkdir(dirname(destination), { recursive: true });
      await cp(join(worktreePath, file), destination);
    }

    // Parent check runs FIRST, in its own random checkout: nothing the candidate-side
    // run does later can influence it.
    const parentRun = await runCases(parentDir, tests, benchCases, opts);
    const parentFailures = [
      ...parentRun.testFailures.map((file) => `test ${file}`),
      ...(parentRun.benchFailed ? [`bench case(s) ${benchCases.join(", ")}`] : []),
    ];
    if (parentFailures.length === 0) {
      return { ok: false, detail: "candidate cases also pass on the parent commit (no fail-before)" };
    }

    // Pass-after: the same cases must pass on the candidate commit in a neutral random checkout.
    const candidateRun = await runCases(candidateDir, tests, benchCases, opts);
    if (candidateRun.testFailures.length > 0 || candidateRun.benchFailed) {
      const failed = [
        ...candidateRun.testFailures.map((file) => `test ${file}`),
        ...(candidateRun.benchFailed ? [`bench case(s) ${benchCases.join(", ")}`] : []),
      ];
      return { ok: false, detail: `candidate cases do not pass on the candidate commit: ${failed.join("; ")}` };
    }
    return { ok: true, detail: `fail-before confirmed on parent: ${parentFailures.join("; ")}` };
  } finally {
    if (addedParent) await run("git", ["worktree", "remove", "--force", parentDir], worktreePath, 30_000);
    if (addedCandidate) await run("git", ["worktree", "remove", "--force", candidateDir], worktreePath, 30_000);
    await run("git", ["worktree", "prune"], worktreePath, 30_000);
    await rm(parentBase, { recursive: true, force: true });
    await rm(candidateBase, { recursive: true, force: true });
  }
}
