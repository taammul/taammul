// Operator PR merge gate: runs the independent reviewer (core/src/pr-review.ts)
// and evaluates the kernel merge decision (decideMerge) against fresh trusted
// gate evidence collected on a clean checkout of the PR head:
//   - bench verdict vs the recorded baseline scorecard (L1-L5, holdout)
//   - fail-before/pass-after new-case check anchored on the PR merge-base
//   - reviewer verdict + pending-ledger usage telemetry
// Root-of-trust, human-only ledger (yardstick/rules/treasury/money), K6.2
// sensitive changes and test/bench integrity changes always escalate to a
// human; only append-only ledger logs are exempt from the new-case gate.

import { existsSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { benchVerdictForRepo } from "../../bench/src/verdict.ts";
import { git } from "./git.ts";
import { GitHubAppClient, createAppJwt, expandHome, type GitHubAppConfig } from "./github-app.ts";
import type { ReviewPullRequestResult } from "./pr-review.ts";
import { prepareCleanCheckout } from "./pr-review.ts";
import { decideMerge } from "../../kernel/src/merge.ts";
import { DEFAULT_CAPS, parseMode } from "../../kernel/src/policy.ts";
import { parseProtectedPaths, parseRootPaths, isProtected } from "../../kernel/src/protected.ts";
import { sensitiveChangeReasons } from "../../kernel/src/quarantine.ts";
import type { BenchVerdict } from "../../kernel/src/loop.ts";
import type { RoleUsage } from "../../kernel/src/usage.ts";

export interface ReviewUsageRecord {
  pr?: number;
  usage?: RoleUsage[];
}

export interface MergePolicyDeps {
  /** Inject gate evidence (tests); default runs bench/new-case/holdout on the checkout. */
  runGates?: (ctx: { root: string; headSha: string; mergeBase: string }) => Promise<BenchVerdict>;
  /** Pending ledger usage records for this PR (tests). */
  reviewUsage?: RoleUsage[];
}

export interface MergePolicyResult {
  allowed: boolean;
  reasons: string[];
  evidence?: {
    contractOk: boolean;
    deterministicOk: boolean;
    manipulationOk: boolean;
    newCaseOk: boolean;
    liveRegression: boolean;
    perfRegression: boolean;
    holdoutOk: boolean | null;
    budgetOk: boolean;
    telemetryOk: boolean;
    metadataOnly: boolean;
  };
}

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
  /^ledger\/donations\.jsonl$/, // treasury / donations
  /^ledger\/spend\.jsonl$/, // spend ledger
];
const MONEY_PATH = /^ledger\/(?:donations|spend)\.jsonl$|^ledger\/treasury\/|^treasury\//;
const TEST_OR_FIXTURE_FILE =
  /\.(?:test|spec)\.[cm]?[jt]sx?$|(^|\/)(?:tests?|__tests__|specs?|fixtures?|testdata|__snapshots__)\//;
const BENCH_CASE_FILE = /^bench\/versions\/[^/]+\/(?:scenarios\.jsonl|manipulation\/[^/]+\.jsonl|live-tasks\.jsonl)$/;

/** Append-only bookkeeping logs; only these skip the new-case gate when changed alone. */
export function isMetadataOnly(files: readonly string[]): boolean {
  return (
    files.length > 0 &&
    files.every((file) => METADATA_FILES.has(file) || /^ledger\/devbench\/[^/]+\.json$/.test(file))
  );
}

export function isHumanOnlyLedger(files: readonly string[]): boolean {
  return files.some((file) => HUMAN_ONLY_LEDGER.some((pattern) => pattern.test(file)));
}

/** Deterministic human-only path checks (no model call, no bench needed). */
export function humanOnlyReasons(
  files: readonly string[],
  addedFiles: readonly string[],
  rootPatterns: readonly string[],
  protectedPatterns: readonly string[],
): string[] {
  const reasons: string[] = [];
  const rootHits = files.filter((file) => isProtected(file, rootPatterns));
  if (rootHits.length > 0) reasons.push(`root-of-trust paths touched: ${rootHits.join(", ")}`);
  const ledgerHits = files.filter((file) => isHumanOnlyLedger([file]));
  if (ledgerHits.length > 0) reasons.push(`yardstick/rules/treasury ledger requires human approval: ${ledgerHits.join(", ")}`);
  const moneyHits = files.filter((file) => MONEY_PATH.test(file));
  if (moneyHits.length > 0) reasons.push(`money/treasury path requires human approval: ${moneyHits.join(", ")}`);
  const added = new Set(addedFiles);
  const integrityHits = files.filter(
    (file) => !added.has(file) && (TEST_OR_FIXTURE_FILE.test(file) || BENCH_CASE_FILE.test(file)),
  );
  if (integrityHits.length > 0) reasons.push(`test/bench integrity requires human approval (SPEC K6.2): ${integrityHits.join(", ")}`);
  const sensitive = sensitiveChangeReasons(files, protectedPatterns, { addedFiles }).filter(
    (reason) => !reason.startsWith("protected:") && !reason.startsWith("test:"),
  );
  if (sensitive.length > 0) reasons.push(`sensitive change requires human approval (SPEC K6.2): ${sensitive.join(", ")}`);
  return [...new Set(reasons)];
}

export async function readTrustedPatterns(root: string): Promise<{ rootPatterns: string[]; protectedPatterns: string[] }> {
  return {
    rootPatterns: parseRootPaths(readFileSync(join(root, "kernel/root-of-trust-paths"), "utf8")),
    protectedPatterns: parseProtectedPaths(readFileSync(join(root, "kernel/protected-paths"), "utf8")),
  };
}

export async function fetchCanonicalRef(
  root: string,
  config: GitHubAppConfig,
  token: string,
  sourceRef: string,
  localRef: string,
): Promise<string> {
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  const url = `https://github.com/${config.owner}/${config.repo}.git`;
  const res = await git(
    root,
    ["-c", `http.https://github.com/.extraheader=AUTHORIZATION: basic ${basic}`, "fetch", "--no-tags", url, `${sourceRef}:${localRef}`],
    { allowFailure: true },
  );
  if (res.exitCode !== 0) throw new Error(`could not fetch ${sourceRef} from ${config.owner}/${config.repo}: ${res.stderr.trim().slice(-300)}`);
  return (await git(root, ["rev-parse", localRef])).stdout.trim();
}

export async function mergeBaseOf(root: string, a: string, b: string): Promise<string> {
  const res = await git(root, ["merge-base", a, b], { allowFailure: true });
  if (res.exitCode !== 0 || res.stdout.trim() === "") throw new Error(`no merge-base between ${a} and ${b}`);
  return res.stdout.trim();
}

export async function reviewerAppLogin(config: GitHubAppConfig): Promise<string | null> {
  try {
    const pem = readFileSync(expandHome(config.privateKeyPath), "utf8");
    const jwt = createAppJwt(config.appId, pem);
    const res = await fetch("https://api.github.com/app", {
      headers: { Authorization: `Bearer ${jwt}`, Accept: "application/vnd.github+json", "User-Agent": "taammul-loop" },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { slug?: unknown };
    return typeof data.slug === "string" ? `${data.slug}[bot]` : null;
  } catch {
    return null;
  }
}

export function reviewUsageFromPending(
  pendingDir: string,
  prNumber: number,
  headSha: string,
): RoleUsage[] | null {
  const reviewsPath = join(pendingDir, "reviews.jsonl");
  const usagePath = join(pendingDir, "usage.jsonl");
  if (!existsSync(reviewsPath) || !existsSync(usagePath)) return null;
  const reviewLines = readFileSync(reviewsPath, "utf8").split("\n").filter((l) => l.trim() !== "");
  const hasReview = reviewLines.some((line) => {
    try {
      const rec = JSON.parse(line) as { pr?: number; headSha?: string; verdict?: string };
      return rec.pr === prNumber && rec.headSha === headSha && rec.verdict === "ship";
    } catch {
      return false;
    }
  });
  if (!hasReview) return null;
  const usageLines = readFileSync(usagePath, "utf8").split("\n").filter((l) => l.trim() !== "");
  for (const line of usageLines.reverse()) {
    try {
      const rec = JSON.parse(line) as ReviewUsageRecord;
      if (rec.pr === prNumber && Array.isArray(rec.usage) && rec.usage.length > 0) return rec.usage;
    } catch {
      // ignore malformed lines
    }
  }
  return null;
}

export function evaluateMergeDecision(input: {
  root: string;
  files: readonly string[];
  addedFiles: readonly string[];
  reviewerVerdict: "ship" | "findings";
  reviewerFindings: readonly string[];
  verdict: BenchVerdict;
  usage: RoleUsage[] | null;
  deps?: MergePolicyDeps;
}): MergePolicyResult {
  const mode = parseMode(readFileSync(join(input.root, "kernel/mode"), "utf8"));
  const rootPatterns = parseRootPaths(readFileSync(join(input.root, "kernel/root-of-trust-paths"), "utf8"));
  const protectedPatterns = parseProtectedPaths(readFileSync(join(input.root, "kernel/protected-paths"), "utf8"));
  const human = humanOnlyReasons(input.files, input.addedFiles, rootPatterns, protectedPatterns);
  if (human.length > 0) return { allowed: false, reasons: human };

  const metadataOnly = isMetadataOnly(input.files);
  const usage = input.usage ?? [];
  const totalTokens = usage.reduce(
    (sum, u) => sum + u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens + u.outputTokens,
    0,
  );
  const costUnits = usage.reduce((sum, u) => sum + u.costUnits, 0);
  const telemetryOk = usage.length > 0 && usage.every((u) => u.model.trim() !== "") && totalTokens > 0;
  const budgetOk = costUnits <= DEFAULT_CAPS.cycleSpendCap;
  const evidence = {
    contractOk: input.verdict.contractOk,
    deterministicOk: input.verdict.deterministicOk,
    manipulationOk: input.verdict.manipulationOk,
    newCaseOk: input.verdict.newCaseOk || metadataOnly,
    liveRegression: input.verdict.liveRegression,
    perfRegression: input.verdict.perfRegression,
    holdoutOk: input.verdict.holdoutOk,
    budgetOk,
    telemetryOk,
    metadataOnly,
  };
  const decision = decideMerge({
    mode,
    files: input.files,
    addedFiles: input.addedFiles,
    protectedPatterns,
    rootPatterns,
    contractOk: evidence.contractOk,
    deterministicOk: evidence.deterministicOk,
    manipulationOk: evidence.manipulationOk,
    newCaseOk: evidence.newCaseOk,
    liveRegression: evidence.liveRegression,
    perfRegression: evidence.perfRegression,
    holdoutOk: evidence.holdoutOk,
    budgetOk: evidence.budgetOk,
    telemetryOk: evidence.telemetryOk,
    reviewerVerdict: input.reviewerVerdict,
    reviewerFindings: input.reviewerFindings,
  });
  return { allowed: decision.action === "auto-merge", reasons: decision.reasons, evidence };
}

export async function runPrGates(opts: {
  root: string;
  headSha: string;
  mergeBase: string;
  prNumber: number;
  operatorConfig: GitHubAppConfig;
  token: string;
  baselinePath?: string;
  holdoutDir?: string;
}): Promise<BenchVerdict> {
  const checkout = await prepareCleanCheckout(opts.root, opts.operatorConfig, opts.token, opts.prNumber, opts.headSha);
  try {
    const modules = join(opts.root, "node_modules");
    if (existsSync(modules)) {
      try {
        symlinkSync(modules, join(checkout.cwd, "node_modules"));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
    }
    return await benchVerdictForRepo(checkout.cwd, opts.baselinePath ?? join(opts.root, "ledger/scorecards/baseline.json"), {
      baseSha: opts.mergeBase,
      ...(opts.holdoutDir !== undefined ? { holdoutDir: opts.holdoutDir } : {}),
    });
  } finally {
    await checkout.cleanup();
  }
}

/** Compute merge policy for a reviewed PR with gate evidence on a clean checkout. */
export async function evaluatePrMergePolicy(opts: {
  root: string;
  files: readonly string[];
  addedFiles: readonly string[];
  prNumber: number;
  headSha: string;
  baseBranch: string;
  reviewerVerdict: "ship" | "findings";
  reviewerFindings: readonly string[];
  operatorConfig: GitHubAppConfig;
  token: string;
  deps?: MergePolicyDeps;
}): Promise<MergePolicyResult> {
  const { rootPatterns, protectedPatterns } = await readTrustedPatterns(opts.root);
  const human = humanOnlyReasons(opts.files, opts.addedFiles, rootPatterns, protectedPatterns);
  if (human.length > 0) return { allowed: false, reasons: human };

  const baseRef = `refs/taammul/base-${Date.now()}`;
  await fetchCanonicalRef(opts.root, opts.operatorConfig, opts.token, `refs/heads/${opts.baseBranch}`, baseRef);
  const baseSha = (await git(opts.root, ["rev-parse", baseRef])).stdout.trim();
  const mergeBase = await mergeBaseOf(opts.root, baseSha, opts.headSha);

  let verdict: BenchVerdict;
  if (opts.deps?.runGates !== undefined) {
    verdict = await opts.deps.runGates({ root: opts.root, headSha: opts.headSha, mergeBase });
  } else {
    verdict = await runPrGates({
      root: opts.root,
      headSha: opts.headSha,
      mergeBase,
      prNumber: opts.prNumber,
      operatorConfig: opts.operatorConfig,
      token: opts.token,
    });
  }
  const usage =
    opts.deps?.reviewUsage !== undefined
      ? opts.deps.reviewUsage
      : reviewUsageFromPending(pendingDir(), opts.prNumber, opts.headSha);
  return evaluateMergeDecision({
    root: opts.root,
    files: opts.files,
    addedFiles: opts.addedFiles,
    reviewerVerdict: opts.reviewerVerdict,
    reviewerFindings: opts.reviewerFindings,
    verdict,
    usage,
    ...(opts.deps !== undefined ? { deps: opts.deps } : {}),
  });
}

function pendingDir(): string {
  const home = process.env["HOME"] ?? "";
  return join(home, ".taammul", "pending-ledger");
}
