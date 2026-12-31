// Independent PR reviewer: node --import tsx scripts/review-pr.ts <pr-number>
//   [--reviewer <model>]
// Runs a fresh read-only reviewer session (kimi, different model family from
// the implementer) on a clean checkout pinned to the PR head, posts an
// APPROVE / REQUEST_CHANGES review + decision card through the reviewer app,
// and queues review + usage records in ~/.taammul/pending-ledger.
// APPROVE is only posted when the diff is fully reviewed, no root-of-trust or
// K6.2 sensitive path is touched, and the required `verify` check has passed.

import { fileURLToPath } from "node:url";
import { reviewPullRequest } from "../core/src/pr-review.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
const prArg = args.find((arg) => /^[0-9]+$/.test(arg));
const valueOf = (flag: string): string | undefined => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
};
if (prArg === undefined) {
  console.error("usage: node --import tsx scripts/review-pr.ts <pr-number> [--reviewer <model>]");
  process.exit(2);
}
const prNumber = Number(prArg);
const reviewerModel = valueOf("--reviewer") ?? process.env["TAAMMUL_REVIEWER_MODEL"] ?? "opencode-go/kimi-k3.2-flash";

const result = await reviewPullRequest({
  prNumber,
  root,
  reviewerModel,
  requireReviewerApp: true,
  log: (line) => console.error(line),
});
const verdictLabel = result.verdict === "ship" ? "SHIP" : result.verdict === "human_required" ? "HUMAN REQUIRED" : "FIX";
console.log(`PR #${result.prNumber}: ${verdictLabel} posted as ${result.identity} (review ${result.reviewId}, model ${reviewerModel})`);
process.exit(result.verdict === "ship" ? 0 : result.verdict === "human_required" ? 2 : 1);
