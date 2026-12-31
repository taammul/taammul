// Operator PR merge gate: node --import tsx scripts/merge-pr.ts <pr-number>
// Must run from a clean, trusted `main` checkout (never from a PR branch).
// Flow: existing reviewer-app APPROVE on this head (or run reviewPullRequest
// from trusted main) -> kernel decideMerge policy with fresh bench/new-case/
// holdout evidence + telemetry -> verify check -> merge via operator app ->
// fast-forward main. Refusals require a human; any reviewer APPROVE is
// dismissed so a policy/verify failure cannot leave an active approval.

import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { git } from "../core/src/git.ts";
import { GitHubAppClient, loadGitHubAppConfig } from "../core/src/github-app.ts";
import { evaluatePrMergePolicy, reviewUsageFromPending, reviewerAppLogin } from "../core/src/pr-merge.ts";
import { GitHubPrFlow } from "../core/src/pr-flow.ts";
import { loadReviewerIdentity, reviewPullRequest } from "../core/src/pr-review.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
const prArg = args.find((arg) => /^[0-9]+$/.test(arg));
if (prArg === undefined) {
  console.error("usage: node --import tsx scripts/merge-pr.ts <pr-number>");
  process.exit(2);
}
const prNumber = Number(prArg);
const log = (line: string): void => {
  console.error(line);
};

// Trusted execution: refuse to run the gate from a dirty or non-main checkout.
const branch = (await git(root, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
if (branch !== "main") {
  console.error(`merge-pr must run from main (currently ${branch}); use a clean main checkout`);
  process.exit(2);
}
const dirty = (await git(root, ["status", "--porcelain", "--untracked-files=no"])).stdout.trim();
if (dirty !== "") {
  console.error("merge-pr must run from a clean main checkout (tracked files modified)");
  process.exit(2);
}

const operatorConfig = loadGitHubAppConfig();
if (operatorConfig === null) {
  console.error("no operator app config (~/.taammul/github.json); cannot merge");
  process.exit(2);
}
const reviewerIdentity = loadReviewerIdentity();
if (reviewerIdentity === null || reviewerIdentity.kind !== "reviewer") {
  console.error("independent reviewer app config is required (~/.taammul/reviewer.json)");
  process.exit(2);
}

interface PrView {
  number: number;
  title: string;
  body: string | null;
  user: { login: string; type?: string };
  head: { sha: string; ref: string };
  base: { sha: string; ref: string };
}
interface PrFile {
  filename: string;
  status: string;
  previous_filename?: string;
  additions: number;
  deletions: number;
  patch?: string;
}
interface ReviewRecord {
  id: number;
  state: string;
  commit_id?: string | null;
  user?: { login?: string } | null;
}

const operator = new GitHubAppClient(operatorConfig);
const reviewer = new GitHubAppClient(reviewerIdentity.config);
const reviewerLogin = await reviewerAppLogin(reviewerIdentity.config);
if (reviewerLogin === null) {
  console.error("could not resolve reviewer app login; refusing to merge (fail closed)");
  process.exit(2);
}
const repoPath = `/repos/${operatorConfig.owner}/${operatorConfig.repo}`;
const pr = await operator.request<PrView>("GET", `${repoPath}/pulls/${prNumber}`);
const files: PrFile[] = [];
for (let page = 1; page <= 20; page++) {
  const batch = await operator.request<PrFile[]>("GET", `${repoPath}/pulls/${prNumber}/files?per_page=100&page=${page}`);
  files.push(...batch);
  if (batch.length < 100) break;
  if (page === 20) {
    console.error("PR has too many files to merge automatically; split it");
    process.exit(2);
  }
}
const reviews = await operator.request<ReviewRecord[]>("GET", `${repoPath}/pulls/${prNumber}/reviews?per_page=100`);
const existingApproval = [...reviews]
  .reverse()
  .find((r) => r.state === "APPROVED" && r.commit_id === pr.head.sha && r.user?.login?.toLowerCase() === reviewerLogin.toLowerCase());

const currentReview = await operator.request<PrView>("GET", `${repoPath}/pulls/${prNumber}`);
if (currentReview.head.sha !== pr.head.sha) {
  console.error(`PR #${prNumber} head moved while starting merge gate; retry`);
  process.exit(1);
}

let approvalId = existingApproval?.id ?? null;
let findings: string[] = [];
const pendingReviewUsage = reviewUsageFromPending(
  join(process.env["HOME"] ?? "", ".taammul", "pending-ledger"),
  prNumber,
  pr.head.sha,
);
if (existingApproval === undefined || pendingReviewUsage === null) {
  log(`[merge] PR #${prNumber}: running independent reviewer`);
  const result = await reviewPullRequest({
    prNumber,
    root,
    requireReviewerApp: true,
    recordLedger: true,
    log,
  });
  approvalId = result.reviewId;
  findings = result.findings;
  if (result.verdict !== "ship") {
    console.error(`PR #${prNumber} not approved (${result.verdict}): ${result.findings.join("; ")}`);
    process.exit(result.verdict === "human_required" ? 2 : 1);
  }
}

const dismissApproval = async (reason: string): Promise<void> => {
  if (approvalId === null) return;
  try {
    await reviewer.request("PUT", `${repoPath}/pulls/${prNumber}/reviews/${approvalId}/dismissals`, { message: reason });
    log(`[merge] dismissed reviewer approval ${approvalId}: ${reason}`);
  } catch (err) {
    log(`[merge] failed to dismiss reviewer approval ${approvalId}: ${err instanceof Error ? err.message : String(err)}`);
  }
};

if (pr.base.ref !== (operatorConfig.baseBranch ?? "main")) {
  await dismissApproval(`base branch ${pr.base.ref} is not the protected base branch`);
  console.error(`PR #${prNumber} targets ${pr.base.ref}, expected ${operatorConfig.baseBranch ?? "main"}`);
  process.exit(2);
}

const token = await operator.token();
const policy = await evaluatePrMergePolicy({
  root,
  files: files.flatMap((f) => (f.previous_filename !== undefined ? [f.filename, f.previous_filename] : [f.filename])),
  addedFiles: files.filter((f) => f.status === "added").map((f) => f.filename),
  prNumber,
  headSha: pr.head.sha,
  baseBranch: pr.base.ref,
  reviewerVerdict: "ship",
  reviewerFindings: findings,
  operatorConfig,
  token,
});
if (!policy.allowed) {
  await dismissApproval(`merge policy refused: ${policy.reasons.join("; ")}`);
  console.error(`PR #${prNumber} merge policy refused: ${policy.reasons.join("; ")}`);
  process.exit(2);
}

const flow = new GitHubPrFlow({ client: operator, log });
const checks = await flow.waitForVerify(pr.head.sha);
if (!checks.ok) {
  await dismissApproval(`verify not passed: ${checks.detail}`);
  console.error(`PR #${prNumber} not mergeable: ${checks.detail}`);
  process.exit(1);
}
const finalPr = await operator.request<PrView>("GET", `${repoPath}/pulls/${prNumber}`);
if (finalPr.head.sha !== pr.head.sha) {
  await dismissApproval("head changed before merge");
  console.error(`PR #${prNumber} head moved before merge; retry`);
  process.exit(1);
}
const merged = await operator.mergePullRequest(prNumber, pr.head.sha);
if (!merged.merged) {
  await dismissApproval(`merge failed: ${merged.message}`);
  console.error(`PR #${prNumber} merge failed: ${merged.message}`);
  process.exit(1);
}
await flow.syncMain(root);
console.log(`PR #${prNumber} merged (${merged.sha.slice(0, 7)})`);
