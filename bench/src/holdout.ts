// Private holdout verification (SPEC §5 B3). Holdout content lives outside the
// repo, default ~/.taammul/holdout (override TAAMMUL_HOLDOUT_DIR). It is run by
// the candidate worktree's own code via bench/src/holdout-cli.ts.

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface HoldoutResult {
  ran: boolean;
  /** true = holdout green, false = holdout failed, null = not configured */
  ok: boolean | null;
  detail?: string;
  total?: number;
  failed?: number;
}

export function defaultHoldoutDir(): string {
  return process.env["TAAMMUL_HOLDOUT_DIR"] ?? join(homedir(), ".taammul", "holdout");
}

interface HoldoutSummary {
  ok: boolean;
  total: number;
  failed: number;
}

function parseSummary(stdout: string): HoldoutSummary | null {
  try {
    const parsed = JSON.parse(stdout) as Partial<HoldoutSummary>;
    if (typeof parsed.ok === "boolean" && typeof parsed.total === "number" && typeof parsed.failed === "number") {
      return { ok: parsed.ok, total: parsed.total, failed: parsed.failed };
    }
  } catch {
    // not JSON
  }
  return null;
}

export async function verifyHoldout(opts: {
  worktreePath: string;
  holdoutDir?: string;
  timeoutMs?: number;
}): Promise<HoldoutResult> {
  const dir = opts.holdoutDir ?? defaultHoldoutDir();
  const present =
    existsSync(join(dir, "scenarios.jsonl")) || existsSync(join(dir, "external-text.jsonl"));
  if (!present) return { ran: false, ok: null, detail: "holdout not configured" };

  const args = [
    "--import",
    "tsx",
    join(opts.worktreePath, "bench/src/holdout-cli.ts"),
    "--dir",
    dir,
    "--json",
  ];
  const env: NodeJS.ProcessEnv = { ...process.env, PWD: opts.worktreePath };
  delete env["NODE_TEST_CONTEXT"];

  try {
    const { stdout } = await execFileAsync(process.execPath, args, {
      cwd: opts.worktreePath,
      env,
      timeout: opts.timeoutMs ?? 60_000,
      killSignal: "SIGKILL",
      maxBuffer: 16 * 1024 * 1024,
    });
    const summary = parseSummary(String(stdout));
    if (summary === null) return { ran: true, ok: false, detail: "holdout runner produced no summary" };
    return {
      ran: true,
      ok: summary.ok,
      total: summary.total,
      failed: summary.failed,
      ...(summary.ok ? {} : { detail: `${summary.failed}/${summary.total} holdout checks failed` }),
    };
  } catch (err) {
    const e = err as { stdout?: string | Buffer; stderr?: string | Buffer; killed?: boolean; signal?: string };
    const summary = parseSummary(String(e.stdout ?? ""));
    if (summary !== null) {
      return {
        ran: true,
        ok: summary.ok,
        total: summary.total,
        failed: summary.failed,
        ...(summary.ok ? {} : { detail: `${summary.failed}/${summary.total} holdout checks failed` }),
      };
    }
    if (e.killed === true || e.signal === "SIGKILL") {
      return { ran: true, ok: false, detail: "holdout runner timed out" };
    }
    return {
      ran: true,
      ok: false,
      detail: `holdout runner failed: ${String(e.stderr ?? "").slice(-300) || "unknown error"}`,
    };
  }
}
