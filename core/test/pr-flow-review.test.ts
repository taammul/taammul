import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GitHubCheckRun, MergeResult, PullRequestInfo } from "../src/github-app.ts";
import { GitHubPrFlow, type PrClient } from "../src/pr-flow.ts";

interface FakeState {
  checks: GitHubCheckRun[][];
  created: Array<{ headBranch: string; title: string; body: string }>;
  merges: Array<{ number: number; sha: string }>;
  pushes: string[];
  syncs: number;
}

function fakeClient(state: FakeState): PrClient {
  return {
    owner: "taammul",
    repo: "taammul",
    baseBranch: "main",
    async token() {
      return "tok";
    },
    async findOpenPullRequest() {
      return null;
    },
    async createPullRequest(input) {
      state.created.push(input);
      return { number: 7, htmlUrl: "https://github.com/taammul/taammul/pull/7", headSha: "sha1" };
    },
    async getCheckRuns() {
      return state.checks.shift() ?? [];
    },
    async mergePullRequest(number, sha): Promise<MergeResult> {
      state.merges.push({ number, sha });
      return { merged: true, message: "ok", sha: "merge-sha" };
    },
  };
}

const okCheck: GitHubCheckRun = { name: "verify", status: "completed", conclusion: "success" };

function newState(): FakeState {
  return { checks: [[okCheck], [okCheck], [okCheck]], created: [], merges: [], pushes: [], syncs: 0 };
}

test("mergeViaPullRequest runs the independent reviewer before verify+merge", async () => {
  const state = newState();
  let reviewCalls = 0;
  const flow = new GitHubPrFlow({
    client: fakeClient(state),
    pollMs: 1,
    reviewPr: async (pr) => {
      reviewCalls++;
      assert.equal(pr.number, 7);
      return { verdict: "ship" };
    },
    push: async (_cwd, branch) => {
      state.pushes.push(branch);
    },
    sync: async () => {
      state.syncs++;
      return "merge-sha";
    },
  });
  const result = await flow.mergeViaPullRequest("/tmp", "/tmp", "taammul/cycle-x", "title", "body");
  assert.equal(result.mergeSha, "merge-sha");
  assert.equal(reviewCalls, 1);
  assert.deepEqual(state.merges, [{ number: 7, sha: "sha1" }]);
  assert.equal(state.syncs, 1);
  assert.equal(state.pushes[0], "taammul/cycle-x");
});

test("mergeViaPullRequest aborts without merging when the reviewer requests changes", async () => {
  const state = newState();
  const flow = new GitHubPrFlow({
    client: fakeClient(state),
    pollMs: 1,
    reviewPr: async () => ({ verdict: "fix", detail: "missing regression test" }),
    push: async () => {},
    sync: async () => "merge-sha",
  });
  await assert.rejects(
    () => flow.mergeViaPullRequest("/tmp", "/tmp", "taammul/cycle-x", "title", "body"),
    (err: unknown) => {
      assert.match((err as Error).message, /reviewer requested changes: missing regression test/);
      assert.equal((err as Error & { escalation?: boolean }).escalation, true);
      return true;
    },
  );
  assert.equal(state.merges.length, 0, "must not merge after a FIX review");
  assert.equal(state.syncs, 0);
  assert.equal(state.checks.length, 3, "must not even wait for verify after FIX");
});

test("revertViaPullRequest runs the independent reviewer and merges on SHIP (branch protection needs an approval)", async () => {
  const repo = mkdtempSync(join(tmpdir(), "taammul-revert-"));
  try {
    const run = (...args: string[]): string =>
      execFileSync("git", args, { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e" } }).trim();
    run("init", "-q", "-b", "main");
    run("config", "user.name", "test");
    run("config", "user.email", "test@example.invalid");
    writeFileSync(join(repo, "a.txt"), "base\n");
    run("add", "a.txt");
    run("commit", "-q", "-m", "base");
    run("checkout", "-q", "-b", "side");
    writeFileSync(join(repo, "b.txt"), "side\n");
    run("add", "b.txt");
    run("commit", "-q", "-m", "side change");
    run("checkout", "-q", "main");
    run("merge", "--no-ff", "-q", "-m", "merge side", "side");
    const mergeSha = run("rev-parse", "HEAD");

    const state = newState();
    let reviewCalls = 0;
    const flow = new GitHubPrFlow({
      client: fakeClient(state),
      pollMs: 1,
      reviewPr: async () => {
        reviewCalls++;
        return { verdict: "ship" };
      },
      push: async () => {},
      sync: async () => "merge-sha",
    });
    const result = await flow.revertViaPullRequest(repo, mergeSha, "revert bad merge", "body\nImplementer model: opencode-go/deepseek-v4.1-flash");
    assert.equal(result.mergeSha, "merge-sha");
    assert.equal(reviewCalls, 1, "revert PRs must obtain the reviewer APPROVE");
    assert.equal(state.merges.length, 1);
    assert.match(state.created[0]?.body ?? "", /Implementer model:/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
