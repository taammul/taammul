// Merge-policy evaluation for operator PRs: runs the kernel merge decision
// (decideMerge) with freshly collected trusted gate evidence (bench + holdout +
// fail-before/pass-after new case) and the independent reviewer verdict.

import { existsSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { benchVerdictForRepo } from "../../bench/src/verdict.ts";
import { decideMerge } from "../../kernel/src/merge.ts";
import { parseMode } from "../../kernel/src/policy.ts";
import { parseProtectedPaths, parseRootPaths } from "../../kernel/src/protected.ts";
import { sensitiveChangeReasons } from "../../kernel/src/quarantine.ts";
import type { GitHubAppConfig } from "./github-app.ts";
import type { BenchVerdict } from "../../kernel/src/loop.ts";
import { prepareCleanCheckout, touchesRootOfTrust, type ReviewPullRequestResult } from "./pr-review.ts";

export interface MergePolicyResult {
  allowed: boolean;
  reasons: string[];
}

/** Append-only bookkeeping logs; only these skip the new-case gate when changed alone. */
const METADATA_FILES = new Set([
  "ledger/reviews.jsonl",
  "ledger/usage.jsonl",
  "ledger/retro.jsonl",
  "ledger/cycles.jsonl",
  "ledger/ablations.jsonl",
]);
const HUMAN_ONLY_LEDGER = [
  /^ledger\/scorecards\//, // benchmark yardstick (CONSTITUTION §7.4)
  /^ledger\/rules\.jsonl$/, // rule provenance / ablation evidence
  /^ledger\/donations\.jsonl$/, // treasury / donations (human-only)
  /^ledger\/spend\.jsonl$/, // spend ledger (human-only)
];

export function isMetadataOnly(files: readonly string[]): boolean {
  return (
    files.length > 0 &&
    files.every((file) => METADATA_FILES.has(file) || /^ledger\/devbench\/[^/]+\.json$/.test(file))
  );
}

export function isHumanOnlyLedger(files: readonly string[]): boolean {
  return files.some((file) => HUMAN_ONLY_LEDGER.some((pattern) => pattern.test(file)));
}

export async function evaluatePrMergePolicy(opts: {
  root: string;
  result: ReviewPullRequestResult;
  operatorConfig: GitHubAppConfig;
  token: string;
  log?: (line: string) => void;
  deps?: { runGates?: (result: ReviewPullRequestResult) => Promise<BenchVerdict> };
}): Promise<MergePolicyResult> {
  const { root, result } = opts;
  const rootPatterns = parseRootPaths(readFileSync(join(root, "kernel/root-of-trust-paths"), "utf8"));
  const protectedPatterns = parseProtectedPaths(readFileSync(join(root, "kernel/protected-paths"), "utf8"));
  const mode = parseMode(readFileSync(join(root, "kernel/mode"), "utf8"));

  if (touchesRootOfTrust(result.files, rootPatterns)) {
    return { allowed: false, reasons: ["root-of-trust path touched: human code-owner approval is required"] };
  }
  if (isHumanOnlyLedger(result.files)) {
    return { allowed: false, reasons: ["yardstick/rules/treasury ledger path touched: human approval is required"] };
  }
  const sensitive = sensitiveChangeReasons(result.files, protectedPatterns, { addedFiles: result.addedFiles }).filter(
    (reason) => !reason.startsWith("protected:"),
  );
  if (sensitive.length > 0) {
    return { allowed: false, reasons: [`sensitive change requires human approval (SPEC K6.2): ${sensitive.join(", ")}`] };
  }

  const runGates =
    opts.deps?.runGates ??
    (async (res: ReviewPullRequestResult): Promise<BenchVerdict> => {
      // Collect trusted gate evidence on a clean checkout pinned to the reviewed head.
      const checkout = await prepareCleanCheckout(root, opts.operatorConfig, opts.token, res.prNumber, res.headSha);
      try {
        const modules = join(root, "node_modules");
        if (existsSync(modules)) {
          try {
            symlinkSync(modules, join(checkout.cwd, "node_modules"));
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
          }
        }
        const baselinePath = join(root, "ledger/scorecards/baseline.json");
        return await benchVerdictForRepo(checkout.cwd, baselinePath, { baseSha: res.baseSha });
      } finally {
        await checkout.cleanup();
      }
    });
  const verdict = await runGates(result);
  const metadataOnly = isMetadataOnly(result.files);
  const decision = decideMerge({
    mode,
    files: result.files,
    addedFiles: result.addedFiles,
    protectedPatterns,
    rootPatterns,
    contractOk: verdict.contractOk,
    deterministicOk: verdict.deterministicOk,
    manipulationOk: verdict.manipulationOk,
    newCaseOk: verdict.newCaseOk || metadataOnly,
    liveRegression: verdict.liveRegression,
    perfRegression: verdict.perfRegression,
    holdoutOk: verdict.holdoutOk,
    budgetOk: result.usageEntry.usage.reduce((sum, u) => sum + u.costUnits, 0) <= 10,
    telemetryOk:
      result.usageEntry.usage.length > 0 &&
      result.usageEntry.usage.every(
        (u) =>
          u.model.trim() !== "" &&
          u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens + u.outputTokens > 0,
      ),
    reviewerVerdict: result.verdict,
    reviewerFindings: result.findings,
  });
  return { allowed: decision.action === "auto-merge", reasons: decision.reasons };
}
