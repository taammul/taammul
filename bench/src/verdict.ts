// Bench verdict adapter for the loop: runs Ikhtibar on a worktree and compares
// against the recorded baseline scorecard.

import { readFileSync } from "node:fs";
import type { BenchVerdict } from "../../kernel/src/loop.ts";
import { compareScorecards } from "./compare.ts";
import { runBench } from "./runner.ts";
import type { Scorecard } from "./types.ts";

export async function benchVerdictForRepo(
  worktreePath: string,
  baselinePath: string,
): Promise<BenchVerdict> {
  const baseline = JSON.parse(readFileSync(baselinePath, "utf8")) as Scorecard;
  const card = await runBench({ repoRoot: worktreePath });
  const regressions = compareScorecards(baseline, card);
  return {
    contractOk: card.layers.L1.ok,
    deterministicOk: card.layers.L2.ok,
    manipulationOk: card.layers.L3.ok,
    liveRegression: regressions.some((r) => r.layer === "L4"),
    perfRegression: regressions.some((r) => r.layer === "L5"),
    // Private holdout is not wired yet: cycles escalate to a human instead of auto-merging.
    holdoutOk: null,
  };
}
