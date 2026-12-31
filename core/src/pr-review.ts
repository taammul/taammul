// Independent PR reviewer agent (CONSTITUTION §2): a fresh read-only model
// session from a different model family reviews every PR against a clean
// checkout of the PR head and posts an APPROVE / REQUEST_CHANGES review +
// decision card through the reviewer GitHub App ("Taammul Reviewer",
// ~/.taammul/reviewer.json). The operator app can never approve its own PRs
// (GitHub 422), so merge paths require the reviewer app identity.

import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { git } from "./git.ts";
import { GitHubAppClient, createAppJwt, expandHome, loadGitHubAppConfig, type GitHubAppConfig } from "./github-app.ts";
import { deleteOpenCodeSession, parseReviewVerdict, runOpenCode, type OpenCodeResult } from "./opencode.ts";
import { sameModelFamily } from "../../kernel/src/policy.ts";
import { isProtected } from "../../kernel/src/protected.ts";
import { makeRoleUsage } from "../../kernel/src/usage.ts";

export interface ReviewerIdentity {
  config: GitHubAppConfig;
  kind: "reviewer" | "operator";
  path: string;
}

export function reviewerConfigPath(): string {
  return join(homedir(), ".taammul", "reviewer.json");
}

/** Pending ledger queue outside the repo so reviews never dirty local main. */
export function pendingLedgerDir(): string {
  return join(homedir(), ".taammul", "pending-ledger");
}

export function loadReviewerIdentity(): ReviewerIdentity | null {
  const reviewerPath = reviewerConfigPath();
  try {
    const cfg = loadGitHubAppConfig(reviewerPath);
    if (cfg !== null) return { config: cfg, kind: "reviewer", path: reviewerPath };
  } catch {
    // fall through to operator
  }
  const operator = loadGitHubAppConfig();
  return operator === null ? null : { config: operator, kind: "operator", path: "~/.taammul/github.json" };
}

export interface PrView {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  user: { login: string; type?: string };
  head: { sha: string; ref: string };
  base: { sha: string; ref: string };
}

export interface PrFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
}

export interface ReviewEntry {
  ts: string;
  pr: number;
  headSha: string;
  author: string;
  implementerModel: string | null;
  reviewerModel: string;
  identity: string;
  verdict: "ship" | "findings";
  findings: string[];
  reviewId: number | null;
  posted: boolean;
  postError: string | null;
  diffTruncated: boolean;
}

export interface ReviewUsageEntry {
  ts: string;
  cycleId: string;
  outcome: string;
  usage: ReturnType<typeof makeRoleUsage>[];
  pr?: number;
}

export interface ReviewGitHubClient {
  request<T>(method: string, path: string, body?: unknown): Promise<T>;
  token(): Promise<string>;
}

export interface ReviewDeps {
  identity?: ReviewerIdentity | null;
  client?: ReviewGitHubClient;
  resolveLogin?: (config: GitHubAppConfig) => Promise<string | null>;
  prepareCheckout?: (
    config: GitHubAppConfig,
    prNumber: number,
    headSha: string,
  ) => Promise<{ cwd: string; cleanup: () => Promise<void> }>;
  runModel?: (opts: {
    cwd: string;
    prompt: string;
    model: string;
    agent: string;
    auto: boolean;
    title: string;
    timeoutMs: number;
  }) => Promise<OpenCodeResult>;
}

export interface ReviewPullRequestOptions {
  prNumber: number;
  root: string;
  reviewerModel?: string;
  /** Queue ledger/reviews.jsonl + ledger/usage.jsonl records after posting (default true). Merge flows pass false and record after sync. */
  recordLedger?: boolean;
  /** Override the pending ledger directory (tests). */
  ledgerDir?: string;
  /** Require the dedicated reviewer app (no operator fallback). Use for any path that merges. */
  requireReviewerApp?: boolean;
  log?: (line: string) => void;
  deps?: ReviewDeps;
}

export interface ReviewPullRequestResult {
  prNumber: number;
  headSha: string;
  baseSha: string;
  author: string;
  reviewerModel: string;
  verdict: "ship" | "findings";
  findings: string[];
  reviewId: number | null;
  posted: boolean;
  postError: string | null;
  identity: string;
  files: string[];
  addedFiles: string[];
  entry: ReviewEntry;
  usageEntry: ReviewUsageEntry;
}

const DEFAULT_REVIEWER_MODEL = "opencode-go/kimi-k3.2-flash";
const IMPLEMENTER_MODEL_RE = /^\s*Implementer model:\s*(.+?)\s*$/im;

export async function listPullFiles(
  client: ReviewGitHubClient,
  config: GitHubAppConfig,
  prNumber: number,
): Promise<{ files: PrFile[]; truncated: boolean }> {
  const out: PrFile[] = [];
  let truncated = false;
  for (let page = 1; page <= 20; page++) {
    const batch = await client.request<PrFile[]>(
      "GET",
      `/repos/${config.owner}/${config.repo}/pulls/${prNumber}/files?per_page=100&page=${page}`,
    );
    out.push(...batch);
    if (batch.length < 100) break;
    if (page === 20) truncated = true;
  }
  return { files: out, truncated };
}

/**
 * Queue review + usage records in the pending ledger (~/.taammul/pending-ledger).
 * land-ledger later commits them through a reviewed PR, so local main stays clean.
 */
export function recordReviewResult(
  _root: string,
  result: Pick<ReviewPullRequestResult, "entry" | "usageEntry">,
  dir: string = pendingLedgerDir(),
): void {
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, "reviews.jsonl"), JSON.stringify(result.entry) + "\n");
  appendFileSync(join(dir, "usage.jsonl"), JSON.stringify(result.usageEntry) + "\n");
}

/** Prepare a clean worktree pinned to the exact reviewed head SHA, fetched from the canonical repo. */
export async function prepareCleanCheckout(
  root: string,
  config: GitHubAppConfig,
  token: string,
  prNumber: number,
  headSha: string,
): Promise<{ cwd: string; cleanup: () => Promise<void> }> {
  const ref = `refs/taammul/pr-${prNumber}-${Date.now()}`;
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  const url = `https://github.com/${config.owner}/${config.repo}.git`;
  const fetched = await git(
    root,
    [
      "-c",
      `http.https://github.com/.extraheader=AUTHORIZATION: basic ${basic}`,
      "fetch",
      "--no-tags",
      url,
      `refs/pull/${prNumber}/head:${ref}`,
    ],
    { allowFailure: true },
  );
  if (fetched.exitCode !== 0) {
    throw new Error(`could not fetch PR #${prNumber} head for a clean review checkout: ${fetched.stderr.trim().slice(-300)}`);
  }
  const fetchedSha = (await git(root, ["rev-parse", ref])).stdout.trim();
  if (fetchedSha !== headSha) {
    await git(root, ["update-ref", "-d", ref], { allowFailure: true });
    throw new Error(`PR #${prNumber} head advanced during review (expected ${headSha}, fetched ${fetchedSha}); rerun the review`);
  }
  const tmp = mkdtempSync(join(tmpdir(), "taammul-review-"));
  const added = await git(root, ["worktree", "add", "--detach", tmp, headSha], { allowFailure: true });
  if (added.exitCode !== 0) {
    rmSync(tmp, { recursive: true, force: true });
    await git(root, ["update-ref", "-d", ref], { allowFailure: true });
    throw new Error(`could not create review worktree for PR #${prNumber}: ${added.stderr.trim().slice(-300)}`);
  }
  return {
    cwd: tmp,
    cleanup: async () => {
      await git(root, ["worktree", "remove", "--force", tmp], { allowFailure: true });
      rmSync(tmp, { recursive: true, force: true });
      await git(root, ["update-ref", "-d", ref], { allowFailure: true });
    },
  };
}


/** Resolve the authenticated GitHub App's bot login (slug[bot]) using its app JWT. */
async function resolveAppLogin(config: GitHubAppConfig): Promise<string | null> {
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


/** K5.1: bot-authored PRs must state a known implementer model from a different family than the reviewer. */
export function checkImplementerFamily(
  pr: { body: string | null; user: { login: string; type?: string } },
  reviewerModel: string,
): string | null {
  const match = IMPLEMENTER_MODEL_RE.exec(pr.body ?? "");
  const implementerModel = match?.[1]?.trim() ?? null;
  const botAuthor = pr.user.type === "Bot" || pr.user.login.endsWith("[bot]");
  if (botAuthor && (implementerModel === null || implementerModel.toLowerCase() === "unknown")) {
    throw new Error("bot-authored PR has no known Implementer model line; cannot verify reviewer family (K5.1)");
  }
  if (botAuthor && implementerModel !== null && sameModelFamily(implementerModel, reviewerModel)) {
    throw new Error(`reviewer model ${reviewerModel} shares a model family with implementer ${implementerModel} (K5.1)`);
  }
  return implementerModel;
}

/** Deterministic verdict filters: truncation and root-of-trust paths can never SHIP. */
export function finalizeReviewVerdict(
  raw: "ship" | "findings",
  opts: { diffTruncated: boolean; rootTouched: boolean },
): { verdict: "ship" | "findings"; extraFindings: string[] } {
  const extraFindings: string[] = [];
  if (opts.diffTruncated) {
    extraFindings.push("diff truncated (budget, missing patch, or file-list page cap); split the PR so every change can be reviewed");
  }
  if (opts.rootTouched) {
    extraFindings.push("root-of-trust paths touched: human code-owner approval is required; the reviewer agent cannot approve these paths");
  }
  return { verdict: extraFindings.length > 0 ? "findings" : raw, extraFindings };
}

export function assertReviewerIdentity(kind: "reviewer" | "operator", requireReviewerApp: boolean): void {
  if (requireReviewerApp && kind !== "reviewer") {
    throw new Error(
      "independent reviewer app is required (~/.taammul/reviewer.json); the operator app cannot review its own PRs. Run `node --import tsx scripts/setup-reviewer-app.ts`.",
    );
  }
}

export async function reviewPullRequest(opts: ReviewPullRequestOptions): Promise<ReviewPullRequestResult> {
  const identity = opts.deps !== undefined && "identity" in opts.deps ? opts.deps.identity ?? null : loadReviewerIdentity();
  if (identity === null) throw new Error("no GitHub App config found (~/.taammul/reviewer.json or ~/.taammul/github.json)");
  const { config, kind } = identity;
  assertReviewerIdentity(kind, opts.requireReviewerApp ?? false);
  const reviewerModel = opts.reviewerModel ?? process.env["TAAMMUL_REVIEWER_MODEL"] ?? DEFAULT_REVIEWER_MODEL;
  const client: ReviewGitHubClient = opts.deps?.client ?? new GitHubAppClient(config);
  const base = `/repos/${config.owner}/${config.repo}/pulls/${opts.prNumber}`;
  const pr = await client.request<PrView>("GET", base);
  const fileList = await listPullFiles(client, config, opts.prNumber);
  const files = fileList.files;

  // A GitHub App can never approve or request changes on a PR it authored (422).
  // Installation tokens cannot call GET /user; identify the app via its JWT (GET /app -> slug).
  const appLogin = opts.deps?.resolveLogin !== undefined ? await opts.deps.resolveLogin(config) : await resolveAppLogin(config);
  if (appLogin !== null && pr.user.login.toLowerCase() === appLogin.toLowerCase()) {
    throw new Error(
      `PR #${opts.prNumber} was authored by ${appLogin} (${kind} app); an app cannot review its own PR. ` +
        "Install the reviewer app (~/.taammul/reviewer.json, run `node --import tsx scripts/setup-reviewer-app.ts`) and retry.",
    );
  }

  // K5.1: the reviewer must be a different model family from the recorded implementer.
  let implementerModel: string | null;
  try {
    implementerModel = checkImplementerFamily(pr, reviewerModel);
  } catch (err) {
    throw new Error(`PR #${opts.prNumber}: ${err instanceof Error ? err.message : String(err)}`);
  }

  const diffLines: string[] = [];
  const DIFF_BUDGET = 150_000;
  let budget = DIFF_BUDGET;
  let diffTruncated = fileList.truncated;
  if (fileList.truncated) diffLines.push("(file list truncated at the 2000-file API page cap)");
  for (const file of files) {
    const header = `--- ${file.status} ${file.filename} (+${file.additions}/-${file.deletions})`;
    if (file.patch === undefined) {
      // GitHub omits patch for oversized and binary diffs; treat as unreviewable (never APPROVE).
      diffTruncated = true;
      diffLines.push(`${header}\n(patch unavailable from the API; diff cannot be fully reviewed)`);
      continue;
    }
    const chunk = `${header}\n${file.patch}`;
    const cost = chunk.length + (diffLines.length > 0 ? 2 : 0);
    if (cost > budget) {
      diffLines.push(`${header}\n(patch omitted: diff budget exhausted)`);
      budget = 0;
      diffTruncated = true;
    } else {
      diffLines.push(chunk);
      budget -= cost;
    }
  }
  const fullDiff = diffLines.join("\n\n");
  if (fullDiff.length > DIFF_BUDGET) diffTruncated = true;
  const prompt = [
    "You are the independent read-only reviewer for a Taammul pull request.",
    "You did not write this change. Be skeptical and cite rules (CONSTITUTION.md, SPEC.md, PROCESS.md) for findings.",
    "You are in a clean detached checkout of the PR head; the diff below is the full change under review.",
    "Traces of the change:",
    `PR #${pr.number}: ${pr.title}`,
    `Author: ${pr.user.login} | head ${pr.head.sha.slice(0, 12)} -> base ${pr.base.ref}`,
    `Implementer model: ${implementerModel ?? "(human-authored)"} | Reviewer model: ${reviewerModel}`,
    "",
    "PR description:",
    (pr.body ?? "(empty)").slice(0, 4000),
    "",
    "Changed files and diff:",
    fullDiff.slice(0, DIFF_BUDGET),
    "",
    "Check: correctness and regressions; tests/bench evidence; constitution/spec violations; security (trust boundaries, protected paths, injection); whether gate evidence is genuine.",
    "If the diff touches root-of-trust paths (CONSTITUTION.md, kernel/mode, kernel/protected-paths, kernel/root-of-trust-paths, kernel/src/protected.ts, kernel/src/policy.ts, kernel/src/budget.ts, .github/**, bench/versions/**, LICENSE*, treasury/holdout), say that human code-owner approval is still required regardless of your verdict.",
    "End with a standalone line `FINAL_VERDICT: SHIP` or `FINAL_VERDICT: FIX`, preceded by numbered findings if any.",
  ].join("\n");

  // Deterministic: the reviewer agent never APPROVES root-of-trust changes (CONSTITUTION §2).
  const rootManifest = readFileSync(join(opts.root, "kernel", "root-of-trust-paths"), "utf8");
  const rootPatterns = rootManifest
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
  const rootTouched = touchesRootOfTrust(
    files.map((file) => file.filename),
    rootPatterns,
  );

  opts.log?.(`[review] PR #${pr.number}: reviewing with ${reviewerModel} as ${kind} app ${config.appId}`);
  const checkout =
    opts.deps?.prepareCheckout !== undefined
      ? await opts.deps.prepareCheckout(config, opts.prNumber, pr.head.sha)
      : await prepareCleanCheckout(opts.root, config, await client.token(), opts.prNumber, pr.head.sha);
  const runModel = opts.deps?.runModel ?? runOpenCode;
  let result: OpenCodeResult;
  try {
    result = await runModel({
      cwd: checkout.cwd,
      prompt,
      model: reviewerModel,
      agent: "plan",
      auto: false,
      title: `taammul review PR #${pr.number}`,
      timeoutMs: 600_000,
    });
  } finally {
    await checkout.cleanup();
  }
  if (opts.deps?.runModel === undefined && result.sessionId !== null) await deleteOpenCodeSession(result.sessionId);
  const parsed = parseReviewVerdict(result.text);
  const findings = [...(parsed.findings ?? [])];
  const finalized = finalizeReviewVerdict(parsed.verdict, { diffTruncated, rootTouched });
  findings.push(...finalized.extraFindings);
  const verdict: "ship" | "findings" = finalized.verdict;
  const verdictLabel = verdict === "ship" ? "SHIP" : "FIX";
  const decisionCard = [
    "## Independent reviewer agent",
    "",
    `**Verdict: ${verdictLabel}** — reviewer model \`${reviewerModel}\`, identity \`${kind} app ${config.appId}\`, head \`${pr.head.sha.slice(0, 12)}\``,
    "",
    "### Decision card",
    `- What changed: ${files.length} file(s) — ${files.slice(0, 8).map((f) => "`" + f.filename + "`").join(", ")}${files.length > 8 ? ", …" : ""}`,
    `- Description: ${pr.title}`,
    `- Implementer model: ${implementerModel ?? "(human-authored)"} | reviewer model: ${reviewerModel}`,
    `- Evidence to verify: CI \`verify\`, bench vs baseline, new-case check, holdout (see PR body/checks).`,
    `- Reviewer verdict: **${verdictLabel}**`,
    "",
    ...(findings.length > 0
      ? ["### Findings", ...findings.slice(0, 25).map((line) => `- ${line.slice(0, 1000)}`)]
      : ["### Findings", "- None."]),
    "",
    `Reviewer text (truncated): ${result.text.trim().slice(0, 4000) || "(empty)"}`,
  ].join("\n");

  let reviewId: number | null = null;
  let posted = false;
  let postError: string | null = null;
  try {
    const review = await client.request<{ id: number; state: string }>("POST", `${base}/reviews`, {
      body: decisionCard,
      event: verdict === "ship" ? "APPROVE" : "REQUEST_CHANGES",
      commit_id: pr.head.sha,
    });
    reviewId = review.id;
    posted = true;
  } catch (err) {
    postError = err instanceof Error ? err.message : String(err);
  }

  const ts = new Date().toISOString();
  const entry: ReviewEntry = {
    ts,
    pr: opts.prNumber,
    headSha: pr.head.sha,
    author: pr.user.login,
    implementerModel,
    reviewerModel,
    identity: `${kind}:${config.appId}`,
    verdict,
    findings,
    reviewId,
    posted,
    postError,
    diffTruncated,
  };
  const usageEntry: ReviewUsageEntry = {
    ts,
    cycleId: `pr-${opts.prNumber}-review`,
    outcome: verdict,
    pr: opts.prNumber,
    usage: [
      makeRoleUsage("reviewer", {
        model: reviewerModel,
        sessionId: result.sessionId,
        inputTokens: result.usage.inputTokens,
        cacheReadTokens: result.usage.cacheReadTokens,
        cacheWriteTokens: result.usage.cacheWriteTokens,
        outputTokens: result.usage.outputTokens,
        costUnits: result.usage.costUnits,
      }),
    ],
  };
  const out: ReviewPullRequestResult = {
    prNumber: opts.prNumber,
    headSha: pr.head.sha,
    baseSha: pr.base.sha,
    author: pr.user.login,
    reviewerModel,
    verdict,
    findings,
    reviewId,
    posted,
    postError,
    identity: `${kind}:${config.appId}`,
    files: files.map((f) => f.filename),
    addedFiles: files.filter((f) => f.status === "added").map((f) => f.filename),
    entry,
    usageEntry,
  };
  if (opts.recordLedger ?? true) recordReviewResult(opts.root, out, opts.ledgerDir);
  if (!posted) throw new Error(`could not post review as ${kind} app: ${postError}`);
  return out;
}

/** Root-of-trust paths via the kernel protected-path matcher. */
export function touchesRootOfTrust(files: readonly string[], rootPatterns: readonly string[]): boolean {
  return files.some((file) => isProtected(file, rootPatterns));
}
