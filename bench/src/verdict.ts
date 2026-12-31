// Bench verdict adapter for the loop (SPEC §5). Runs the bench *inside the
// candidate worktree* using the worktree's own code (black-box subprocess), then
// compares its scorecard against the recorded baseline.

import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { BenchVerdict } from "../../kernel/src/loop.ts";
import { compareScorecards } from "./compare.ts";
import type { LayerId, Scorecard } from "./types.ts";

const execFileAsync = promisify(execFile);
const MAIN_ROOT = fileURLToPath(new URL("../../", import.meta.url));

async function runBenchInWorktree(worktreePath: string): Promise<Scorecard> {
  const args = [
    "--import",
    "tsx",
    join(worktreePath, "bench/src/cli.ts"),
    "--json",
    "--no-write",
  ];
  let stdout = "";
  try {
    const result = await execFileAsync(process.execPath, args, {
      cwd: MAIN_ROOT,
      maxBuffer: 32 * 1024 * 1024,
      timeout: 30_000,
      killSignal: "SIGKILL",
    });
    stdout = String(result.stdout);
  } catch (err) {
    const e = err as { stdout?: string | Buffer; stderr?: string | Buffer; killed?: boolean; signal?: string };
    stdout = String(e.stdout ?? "");
    if (e.killed === true || e.signal === "SIGKILL") {
      throw new Error("bench subprocess timed out after 30000ms");
    }
    if (stdout.trim() === "") {
      throw new Error(`bench subprocess failed: ${String(e.stderr ?? "").slice(-1000)}`);
    }
  }
  return JSON.parse(stdout) as Scorecard;
}

export async function benchVerdictForRepo(
  worktreePath: string,
  baselinePath: string,
): Promise<BenchVerdict> {
  const baseline = JSON.parse(readFileSync(baselinePath, "utf8")) as Scorecard;
  const card = await runBenchInWorktree(worktreePath);
  const regressions = compareScorecards(baseline, card);
  const regressed = (layer: LayerId): boolean => regressions.some((r) => r.layer === layer);
  return {
    contractOk: card.layers.L1.ok && !regressed("L1"),
    deterministicOk: card.layers.L2.ok && !regressed("L2"),
    manipulationOk: card.layers.L3.ok && !regressed("L3"),
    // Fail-before/pass-after verification is not implemented yet: never claim it.
    // Result: cycles reject instead of auto-merging until the independent check exists.
    newCaseOk: false,
    liveRegression: regressed("L4"),
    perfRegression: regressed("L5"),
    // Private holdout is not wired yet: cycles escalate to a human instead of auto-merging.
    holdoutOk: null,
  };
}
