// Land local ledger bookkeeping (ledger/*.jsonl appended by cycles, reviews,
// ablations) through the reviewed PR flow: branch, commit, push via the
// operator app, independent reviewer approval + kernel merge policy, CI
// `verify`, merge.
//   node --import tsx scripts/land-ledger.ts [--message "ledger: ..."] [--reviewer model]
// No-op when ledger/ has no local changes.

import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { GitHubAppClient, loadGitHubAppConfig } from "../core/src/github-app.ts";
import { git } from "../core/src/git.ts";
import { evaluatePrMergePolicy } from "../core/src/pr-merge.ts";
import { GitHubPrFlow } from "../core/src/pr-flow.ts";
import { pendingLedgerDir, recordReviewResult, reviewPullRequest } from "../core/src/pr-review.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
const valueOf = (flag: string): string | undefined => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
};
const reviewerModel = valueOf("--reviewer") ?? process.env["TAAMMUL_REVIEWER_MODEL"] ?? "opencode-go/kimi-k3.2-flash";
const implementerModel = process.env["TAAMMUL_IMPLEMENTER_MODEL"] ?? "opencode-go/deepseek-v4.1-flash";
const log = (line: string): void => {
  console.error(line);
};

const operatorConfig = loadGitHubAppConfig();
if (operatorConfig === null) {
  console.error("no operator app config (~/.taammul/github.json); cannot land ledger");
  process.exit(2);
}
const branchNow = (await git(root, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
if (branchNow !== "main") {
  console.error(`land-ledger must run on main (currently ${branchNow})`);
  process.exit(2);
}
// Flush the pending review/usage queue into the ledger files (dedupe exact lines).
const pendingDir = pendingLedgerDir();
const pendingSnapshots: Array<{ name: string; flushed: string[] }> = [];
for (const name of ["reviews.jsonl", "usage.jsonl"]) {
  const pendingPath = join(pendingDir, name);
  if (!existsSync(pendingPath)) continue;
  const pendingLines = readFileSync(pendingPath, "utf8").split("\n").filter((line) => line.trim() !== "");
  if (pendingLines.length === 0) continue;
  const targetPath = join(root, "ledger", name);
  const existingText = existsSync(targetPath) ? readFileSync(targetPath, "utf8") : "";
  const existing = new Set(existingText.split("\n").filter((line) => line.trim() !== ""));
  const fresh = pendingLines.filter((line) => !existing.has(line));
  if (fresh.length > 0) {
    const prefix = existingText === "" || existingText.endsWith("\n") ? "" : "\n";
    appendFileSync(targetPath, prefix + fresh.join("\n") + "\n");
  }
  pendingSnapshots.push({ name, flushed: pendingLines });
}
const status = await git(root, ["status", "--porcelain", "--", "ledger"]);
if (status.stdout.trim() === "") {
  console.log("no ledger changes to land");
  process.exit(0);
}
const changedFiles = status.stdout
  .trim()
  .split("\n")
  .map((line) => line.slice(3).trim());

const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
const branch = `taammul/ledger-${stamp}`;
const message = valueOf("--message") ?? `ledger: bookkeeping (${stamp})`;

await git(root, ["checkout", "-b", branch]);
await git(root, ["add", "ledger"]);
await git(root, ["commit", "-m", message]);

const client = new GitHubAppClient(operatorConfig);
const flow = new GitHubPrFlow({ client, log });
await flow.pushBranch(root, branch);
const pr = await flow.ensurePullRequest(
  branch,
  message,
  `Ledger bookkeeping only (no code). Files: ${changedFiles.join(", ")}\nImplementer model: ${implementerModel}\n\n${message}\n\nIndependent reviewer agent review + kernel merge policy; merged via the operator app after CI.`,
);
log(`[ledger] PR #${pr.number} ${pr.htmlUrl} (independent review)`);

const review = await reviewPullRequest({
  prNumber: pr.number,
  root,
  reviewerModel,
  requireReviewerApp: true,
  recordLedger: false,
  log,
});
if (review.verdict !== "ship") {
  // Return to main and record the review entry there; leave the PR/branch for a human.
  await git(root, ["checkout", "main"]);
  recordReviewResult(root, review);
  console.error(`[ledger] reviewer requested changes on PR #${pr.number}: ${review.findings.join("; ")}`);
  console.error(`[ledger] PR #${pr.number} left open for a human`);
  process.exit(1);
}
const policy = await evaluatePrMergePolicy({
  root,
  result: review,
  operatorConfig,
  token: await client.token(),
  log,
});
if (!policy.allowed) {
  await git(root, ["checkout", "main"]);
  recordReviewResult(root, review);
  console.error(`[ledger] PR #${pr.number} merge policy refused: ${policy.reasons.join("; ")}`);
  process.exit(2);
}
const checks = await flow.waitForVerify(pr.headSha);
if (!checks.ok) {
  await git(root, ["checkout", "main"]);
  recordReviewResult(root, review);
  console.error(`[ledger] PR #${pr.number} not mergeable: ${checks.detail}`);
  process.exit(1);
}
const merged = await client.mergePullRequest(pr.number, pr.headSha);
if (!merged.merged) {
  await git(root, ["checkout", "main"]);
  recordReviewResult(root, review);
  console.error(`[ledger] PR #${pr.number} merge failed: ${merged.message}`);
  process.exit(1);
}
await git(root, ["checkout", "main"]);
await flow.syncMain(root);
for (const snap of pendingSnapshots) {
  const pendingPath = join(pendingDir, snap.name);
  const flushed = new Set(snap.flushed);
  const remaining = existsSync(pendingPath)
    ? readFileSync(pendingPath, "utf8")
        .split("\n")
        .filter((line) => line.trim() !== "" && !flushed.has(line))
    : [];
  writeFileSync(pendingPath, remaining.length > 0 ? remaining.join("\n") + "\n" : "");
}
recordReviewResult(root, review);
await client
  .request("DELETE", `/repos/${operatorConfig.owner}/${operatorConfig.repo}/git/refs/heads/${branch}`)
  .catch(() => {});
await git(root, ["branch", "-D", branch], { allowFailure: true });
console.log(`[ledger] PR #${pr.number} merged (${merged.sha.slice(0, 7)})`);
