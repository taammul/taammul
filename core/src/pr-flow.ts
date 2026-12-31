// PR-based landing flow for improvement cycles. Uses the GitHub App bot token
// for every remote write (push branch, open PR, merge, revert PR); the bot is a
// non-admin collaborator, so branch protection + CODEOWNERS + CI checks apply.

import type {
  GitHubAppClient,
  GitHubCheckRun,
  MergeResult,
  PullRequestInfo,
} from "./github-app.ts";
import { git } from "./git.ts";

export type PrClient = Pick<
  GitHubAppClient,
  | "owner"
  | "repo"
  | "baseBranch"
  | "token"
  | "findOpenPullRequest"
  | "createPullRequest"
  | "getCheckRuns"
  | "mergePullRequest"
>;

export interface PrReviewOutcome {
  verdict: "ship" | "fix";
  detail?: string;
}

export interface PrFlowOptions {
  client: PrClient;
  pollMs?: number;
  checkTimeoutMs?: number;
  /** Independent reviewer agent run on every auto-merge PR before merge. */
  reviewPr?: (pr: PullRequestInfo) => Promise<PrReviewOutcome>;
  /** Test seams for git push/sync (defaults use the operator token + git). */
  push?: (cwd: string, branch: string) => Promise<void>;
  sync?: (repoRoot: string) => Promise<string>;
  log?: (line: string) => void;
}

export interface VerifyWaitResult {
  ok: boolean;
  detail: string;
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class GitHubPrFlow {
  readonly #client: PrClient;
  readonly #pollMs: number;
  readonly #checkTimeoutMs: number;
  readonly #reviewPr: ((pr: PullRequestInfo) => Promise<PrReviewOutcome>) | undefined;
  readonly #push: (cwd: string, branch: string) => Promise<void>;
  readonly #sync: (repoRoot: string) => Promise<string>;
  readonly #log: (line: string) => void;

  constructor(opts: PrFlowOptions) {
    this.#client = opts.client;
    this.#pollMs = opts.pollMs ?? 5_000;
    this.#checkTimeoutMs = opts.checkTimeoutMs ?? 600_000;
    this.#reviewPr = opts.reviewPr;
    this.#push = opts.push ?? ((cwd, branch) => this.pushBranch(cwd, branch));
    this.#sync = opts.sync ?? ((repoRoot) => this.syncMain(repoRoot));
    this.#log = opts.log ?? (() => {});
  }

  get remoteUrl(): string {
    return `https://github.com/${this.#client.owner}/${this.#client.repo}.git`;
  }

  /** Push a local branch using the installation token (never the operator's git credential). */
  async pushBranch(cwd: string, branch: string): Promise<void> {
    const token = await this.#client.token();
    const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
    await git(cwd, [
      "-c",
      `http.https://github.com/.extraheader=AUTHORIZATION: basic ${basic}`,
      "push",
      this.remoteUrl,
      `refs/heads/${branch}:refs/heads/${branch}`,
    ]);
  }

  async ensurePullRequest(
    branch: string,
    title: string,
    body: string,
  ): Promise<PullRequestInfo> {
    const existing = await this.#client.findOpenPullRequest(branch);
    if (existing !== null) return existing;
    return this.#client.createPullRequest({ headBranch: branch, title, body });
  }

  /** Wait for the required CI check `verify` on the PR head to complete. */
  async waitForVerify(sha: string, now: () => number = Date.now): Promise<VerifyWaitResult> {
    const deadline = now() + this.#checkTimeoutMs;
    for (;;) {
      const runs: GitHubCheckRun[] = await this.#client.getCheckRuns(sha);
      const verify = runs.filter((run) => run.name === "verify");
      const failed = verify.find((run) => run.status === "completed" && run.conclusion !== "success" && run.conclusion !== "neutral" && run.conclusion !== "skipped");
      if (failed !== undefined) {
        return { ok: false, detail: `verify concluded ${String(failed.conclusion)}` };
      }
      const passed = verify.find((run) => run.status === "completed" && run.conclusion === "success");
      if (passed !== undefined) return { ok: true, detail: "verify passed" };
      if (now() > deadline) {
        return { ok: false, detail: "timed out waiting for the verify check" };
      }
      await delay(this.#pollMs);
    }
  }

  /** Push the branch and open (or reuse) a PR for human review; never merges. */
  async openForReview(
    cwd: string,
    branch: string,
    title: string,
    body: string,
  ): Promise<PullRequestInfo> {
    await this.pushBranch(cwd, branch);
    return this.ensurePullRequest(branch, title, body);
  }

  /** Fetch the base branch with the bot token and fast-forward the local checkout. */
  async syncMain(repoRoot: string): Promise<string> {
    const token = await this.#client.token();
    const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
    const base = this.#client.baseBranch;
    await git(repoRoot, [
      "-c",
      `http.https://github.com/.extraheader=AUTHORIZATION: basic ${basic}`,
      "fetch",
      this.remoteUrl,
      `${base}:refs/remotes/origin/${base}`,
    ]);
    await git(repoRoot, ["merge", "--ff-only", `origin/${base}`]);
    return (await git(repoRoot, ["rev-parse", "HEAD"])).stdout.trim();
  }

  /** Push, open PR, run the independent reviewer (unless skipped), wait for `verify`, merge via API, fast-forward main locally. */
  async mergeViaPullRequest(
    cwd: string,
    repoRoot: string,
    branch: string,
    title: string,
    body: string,
  ): Promise<{ mergeSha: string; prNumber: number; prUrl: string }> {
    await this.#push(cwd, branch);
    const pr = await this.ensurePullRequest(branch, title, body);
    this.#log(`[pr] #${pr.number} ${pr.htmlUrl} (independent review + verify)`);
    if (this.#reviewPr !== undefined) {
      const review = await this.#reviewPr(pr);
      if (review.verdict !== "ship") {
        const err = new Error(
          `PR #${pr.number} reviewer requested changes${review.detail !== undefined && review.detail !== "" ? `: ${review.detail}` : ""}`,
        );
        (err as Error & { escalation?: boolean }).escalation = true;
        throw err;
      }
    }
    const checks = await this.waitForVerify(pr.headSha);
    if (!checks.ok) throw new Error(`PR #${pr.number} not mergeable: ${checks.detail}`);
    const merged: MergeResult = await this.#client.mergePullRequest(pr.number, pr.headSha);
    if (!merged.merged) throw new Error(`PR #${pr.number} merge failed: ${merged.message}`);
    const mergeSha = await this.#sync(repoRoot);
    return { mergeSha, prNumber: pr.number, prUrl: pr.htmlUrl };
  }

  /** Revert a merged cycle via a revert branch + PR (bot cannot push directly to main). */
  async revertViaPullRequest(
    repoRoot: string,
    mergeSha: string,
    title: string,
    body: string,
  ): Promise<{ mergeSha: string; prNumber: number; prUrl: string }> {
    const base = this.#client.baseBranch;
    const branch = `taammul/revert-${mergeSha.slice(0, 7)}-${Date.now().toString(36)}`;
    await git(repoRoot, ["checkout", "-b", branch]);
    try {
      await git(repoRoot, ["revert", "--no-edit", "-m", "1", mergeSha]);
    } catch (err) {
      await git(repoRoot, ["checkout", base], { allowFailure: true });
      await git(repoRoot, ["branch", "-D", branch], { allowFailure: true });
      throw err;
    }
    await git(repoRoot, ["checkout", base]);
    try {
      // Revert PRs also need the independent reviewer APPROVE: branch protection
      // requires an approving review on every PR (including autonomous auto-reverts).
      return await this.mergeViaPullRequest(repoRoot, repoRoot, branch, title, body);
    } finally {
      await git(repoRoot, ["branch", "-D", branch], { allowFailure: true });
    }
  }
}
