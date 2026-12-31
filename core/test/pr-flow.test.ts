import test from "node:test";
import assert from "node:assert/strict";
import type { GitHubCheckRun, MergeResult, PullRequestInfo } from "../src/github-app.ts";
import { GitHubPrFlow, type PrClient } from "../src/pr-flow.ts";

interface FakeState {
  checks: GitHubCheckRun[][];
  existing: PullRequestInfo | null;
  created: Array<{ headBranch: string; title: string; body: string }>;
  merges: Array<{ number: number; sha: string }>;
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
      return state.existing;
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

const run = (name: string, status = "completed", conclusion: string | null = "success"): GitHubCheckRun => ({
  name,
  status,
  conclusion,
});

test("waitForVerify polls until verify passes", async () => {
  const state: FakeState = {
    checks: [[run("verify", "in_progress", null)], [run("verify", "completed", "success")]],
    existing: null,
    created: [],
    merges: [],
  };
  const flow = new GitHubPrFlow({ client: fakeClient(state), pollMs: 1 });
  assert.deepEqual(await flow.waitForVerify("sha1"), { ok: true, detail: "verify passed" });
});

test("waitForVerify fails fast on a failed verify and on other failing checks", async () => {
  const failed: FakeState = { checks: [[run("verify", "completed", "failure")]], existing: null, created: [], merges: [] };
  const flow = new GitHubPrFlow({ client: fakeClient(failed), pollMs: 1 });
  assert.deepEqual(await flow.waitForVerify("sha1"), { ok: false, detail: "verify concluded failure" });

  const unrelated: FakeState = {
    checks: [[run("other", "completed", "failure"), run("verify", "in_progress", null)], [run("verify", "completed", "success")]],
    existing: null,
    created: [],
    merges: [],
  };
  const flow2 = new GitHubPrFlow({ client: fakeClient(unrelated), pollMs: 1 });
  assert.equal((await flow2.waitForVerify("sha1")).ok, true);
});

test("waitForVerify times out", async () => {
  const state: FakeState = { checks: [], existing: null, created: [], merges: [] };
  let clock = 0;
  const flow = new GitHubPrFlow({ client: fakeClient(state), pollMs: 1, checkTimeoutMs: 250 });
  const result = await flow.waitForVerify("sha1", () => {
    clock += 100;
    return clock;
  });
  assert.deepEqual(result, { ok: false, detail: "timed out waiting for the verify check" });
});

test("ensurePullRequest reuses an existing open PR or creates one", async () => {
  const existing = { number: 3, htmlUrl: "https://github.com/taammul/taammul/pull/3", headSha: "s" };
  const s1: FakeState = { checks: [], existing, created: [], merges: [] };
  const flow1 = new GitHubPrFlow({ client: fakeClient(s1) });
  assert.equal((await flow1.ensurePullRequest("b", "t", "body")).number, 3);
  assert.equal(s1.created.length, 0);

  const s2: FakeState = { checks: [], existing: null, created: [], merges: [] };
  const flow2 = new GitHubPrFlow({ client: fakeClient(s2) });
  const created = await flow2.ensurePullRequest("b", "Title", "Body");
  assert.equal(created.number, 7);
  assert.deepEqual(s2.created, [{ headBranch: "b", title: "Title", body: "Body" }]);
});
