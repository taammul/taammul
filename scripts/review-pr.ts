// Independent PR reviewer: node --import tsx scripts/review-pr.ts <pr-number>
//   [--reviewer <model>] [--merge]
// Fetches the PR diff, runs a fresh read-only reviewer session on a clean
// checkout of the PR head (kimi, different model family from the implementer),
// posts an APPROVE / REQUEST_CHANGES review + decision card via the reviewer
// app, records ledger/reviews.jsonl + usage, and with --merge evaluates the
// kernel merge decision (decideMerge: root-of-trust, K6.2, bench L1-L5,
// fail-before new case, holdout, reviewer verdict, mode), waits for `verify`,
// and merges through the operator app only when the decision is auto-merge.

import { fileURLToPath } from "node:url";
import { GitHubAppClient, loadGitHubAppConfig } from "../core/src/github-app.ts";
import { evaluatePrMergePolicy } from "../core/src/pr-merge.ts";
import { GitHubPrFlow } from "../core/src/pr-flow.ts";
import { recordReviewResult, reviewPullRequest } from "../core/src/pr-review.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
const prArg = args.find((arg) => /^[0-9]+$/.test(arg));
const valueOf = (flag: string): string | undefined => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
};
if (prArg === undefined) {
  console.error("usage: node --import tsx scripts/review-pr.ts <pr-number> [--reviewer <model>] [--merge]");
  process.exit(2);
}
const prNumber = Number(prArg);
const reviewerModel = valueOf("--reviewer") ?? process.env["TAAMMUL_REVIEWER_MODEL"] ?? "opencode-go/kimi-k3.2-flash";
const merge = args.includes("--merge");

const result = await reviewPullRequest({
  prNumber,
  root,
  reviewerModel,
  requireReviewerApp: merge,
  recordLedger: false,
  log: (line) => console.error(line),
});
const verdictLabel = result.verdict === "ship" ? "SHIP" : "FIX";
console.log(`PR #${result.prNumber}: ${verdictLabel} posted as ${result.identity} (review ${result.reviewId}, model ${reviewerModel})`);

if (result.verdict !== "ship") {
  recordReviewResult(root, result);
  process.exit(1);
}

if (!merge) {
  recordReviewResult(root, result);
  process.exit(0);
}

const operatorConfig = loadGitHubAppConfig();
if (operatorConfig === null) {
  recordReviewResult(root, result);
  console.error("no operator app config (~/.taammul/github.json); cannot merge");
  process.exit(2);
}
const client = new GitHubAppClient(operatorConfig);
const policy = await evaluatePrMergePolicy({
  root,
  result,
  operatorConfig,
  token: await client.token(),
  log: (line) => console.error(line),
});
if (!policy.allowed) {
  recordReviewResult(root, result);
  console.error(`PR #${prNumber} merge policy refused: ${policy.reasons.join("; ")}`);
  process.exit(2);
}
const flow = new GitHubPrFlow({ client, log: (line) => console.error(line) });
const checks = await flow.waitForVerify(result.headSha);
if (!checks.ok) {
  recordReviewResult(root, result);
  console.error(`PR #${prNumber} not mergeable: ${checks.detail}`);
  process.exit(1);
}
const merged = await client.mergePullRequest(prNumber, result.headSha);
if (!merged.merged) {
  recordReviewResult(root, result);
  console.error(`PR #${prNumber} merge failed: ${merged.message}`);
  process.exit(1);
}
await flow.syncMain(root);
recordReviewResult(root, result);
console.log(`PR #${prNumber} merged (${merged.sha.slice(0, 7)})`);
