import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertReviewerIdentity,
  checkImplementerFamily,
  finalizeReviewVerdict,
  touchesRootOfTrust,
} from "../src/pr-review.ts";
import { parseRootPaths } from "../../kernel/src/protected.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

test("touchesRootOfTrust uses the kernel root-of-trust manifest", () => {
  const roots = parseRootPaths(readFileSync(join(ROOT, "kernel/root-of-trust-paths"), "utf8"));
  assert.equal(touchesRootOfTrust(["ledger/reviews.jsonl", "core/src/pr-review.ts"], roots), false);
  assert.equal(touchesRootOfTrust(["kernel/src/loop.ts", "bench/src/devbench.ts"], roots), false);
  assert.equal(touchesRootOfTrust(["kernel/mode"], roots), true);
  assert.equal(touchesRootOfTrust([".github/workflows/ci.yml"], roots), true);
  assert.equal(touchesRootOfTrust(["bench/versions/v1/scenarios.jsonl"], roots), true);
  assert.equal(touchesRootOfTrust(["LICENSE-NOCLAUDE.md"], roots), true);
  assert.equal(touchesRootOfTrust(["kernel/src/policy.ts"], roots), true);
  assert.equal(touchesRootOfTrust(["kernel/protected-paths"], roots), true);
});

test("checkImplementerFamily fails closed for bot PRs with missing/unknown/same-family models", () => {
  const bot = { login: "taammul-operator[bot]", type: "Bot" };
  assert.equal(
    checkImplementerFamily({ body: "Implementer model: opencode-go/deepseek-v4.1-flash", user: bot }, "opencode-go/kimi-k3.2-flash"),
    "opencode-go/deepseek-v4.1-flash",
  );
  assert.throws(() => checkImplementerFamily({ body: "no line", user: bot }, "opencode-go/kimi-k3.2-flash"), /no known Implementer model/);
  assert.throws(
    () => checkImplementerFamily({ body: "Implementer model: unknown", user: bot }, "opencode-go/kimi-k3.2-flash"),
    /no known Implementer model/,
  );
  assert.throws(
    () => checkImplementerFamily({ body: "Implementer model: opencode-go/kimi-k2", user: bot }, "opencode-go/kimi-k3.2-flash"),
    /shares a model family/,
  );
  // human-authored PRs are not model implementers
  assert.equal(checkImplementerFamily({ body: "", user: { login: "neorhapsody", type: "User" } }, "opencode-go/kimi-k3.2-flash"), null);
});

test("finalizeReviewVerdict forces FIX on truncated diffs or root-of-trust paths", () => {
  assert.deepEqual(finalizeReviewVerdict("ship", { diffTruncated: false, rootTouched: false }), {
    verdict: "ship",
    extraFindings: [],
  });
  const truncated = finalizeReviewVerdict("ship", { diffTruncated: true, rootTouched: false });
  assert.equal(truncated.verdict, "findings");
  assert.match(truncated.extraFindings[0] ?? "", /diff truncated/);
  const root = finalizeReviewVerdict("ship", { diffTruncated: false, rootTouched: true });
  assert.equal(root.verdict, "findings");
  assert.match(root.extraFindings[0] ?? "", /root-of-trust/);
  // model findings stay findings
  assert.equal(finalizeReviewVerdict("findings", { diffTruncated: false, rootTouched: false }).verdict, "findings");
});

test("assertReviewerIdentity rejects operator fallback when the reviewer app is required", () => {
  assert.doesNotThrow(() => assertReviewerIdentity("reviewer", true));
  assert.throws(() => assertReviewerIdentity("operator", true), /independent reviewer app is required/);
  assert.doesNotThrow(() => assertReviewerIdentity("operator", false));
});

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { reviewPullRequest, type ReviewGitHubClient, type ReviewPullRequestOptions } from "../src/pr-review.ts";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const BODY = "Implementer model: opencode-go/deepseek-v4.1-flash\n\nBody";

function fakeReview(prFiles: Array<{ filename: string; status: string; additions: number; deletions: number; patch?: string }>) {
  const posted: Array<{ event: string; body: string; commit_id: string }> = [];
  const client: ReviewGitHubClient = {
    async token() {
      return "tok";
    },
    async request<T>(method: string, path: string, body?: unknown): Promise<T> {
      if (method === "GET" && path.endsWith("/pulls/11")) {
        return {
          number: 11,
          title: "test PR",
          body: BODY,
          html_url: "https://example.invalid/11",
          user: { login: "taammul-operator[bot]", type: "Bot" },
          head: { sha: HEAD, ref: "branch" },
          base: { sha: BASE, ref: "main" },
        } as T;
      }
      if (method === "GET" && path.includes("/files")) return prFiles as T;
      if (method === "POST" && path.endsWith("/reviews")) {
        posted.push(body as { event: string; body: string; commit_id: string });
        return { id: 99, state: "COMMENTED" } as T;
      }
      throw new Error(`unexpected ${method} ${path}`);
    },
  };
  return { client, posted };
}

function deps(client: ReviewGitHubClient, modelCalls: { n: number }) {
  return {
    identity: {
      config: { appId: "6480434", privateKeyPath: "~/.taammul/secrets/reviewer.pem", owner: "taammul", repo: "taammul" },
      kind: "reviewer" as const,
      path: "~/.taammul/reviewer.json",
    },
    client,
    resolveLogin: async () => "taammul-reviewer[bot]" as string | null,
    prepareCheckout: async () => ({ cwd: ROOT, cleanup: async () => {} }),
    runModel: async () => {
      modelCalls.n++;
      return {
        text: "looks fine\nFINAL_VERDICT: SHIP",
        sessionId: null,
        usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, costUnits: 0 },
        eventCount: 1,
      };
    },
  };
}

async function runReview(
  files: Array<{ filename: string; status: string; additions: number; deletions: number; patch?: string }>,
  extra: Partial<ReviewPullRequestOptions> = {},
) {
  const { client, posted } = fakeReview(files);
  const modelCalls = { n: 0 };
  const dir = mkdtempSync(join(tmpdir(), "taammul-pending-"));
  try {
    const result = await reviewPullRequest({
      prNumber: 11,
      root: ROOT,
      reviewerModel: "opencode-go/kimi-k3.2-flash",
      requireReviewerApp: true,
      ledgerDir: dir,
      recordLedger: false,
      deps: deps(client, modelCalls),
      ...extra,
    });
    return { result, posted, modelCalls, dir };
  } finally {
    // caller inspects dir before cleanup in ledger test; cleanup elsewhere
    if (extra.recordLedger !== true) rmSync(dir, { recursive: true, force: true });
  }
}

test("reviewPullRequest posts APPROVE for a clean SHIP review", async () => {
  const { result, posted, dir } = await runReview([
    { filename: "core/src/x.ts", status: "modified", additions: 1, deletions: 0, patch: "@@ -1 +1 @@" },
  ]);
  assert.equal(result.verdict, "ship");
  assert.equal(result.posted, true);
  assert.equal(posted.length, 1);
  assert.equal(posted[0]?.event, "APPROVE");
  assert.equal(posted[0]?.commit_id, HEAD);
  assert.match(posted[0]?.body ?? "", /\*\*Verdict: SHIP\*\*/);
  assert.equal(existsSync(join(dir, "reviews.jsonl")), false, "deferred ledger writes nothing when recordLedger is false");
  rmSync(dir, { recursive: true, force: true });
});

test("reviewPullRequest never APPROVES root-of-trust or truncated/missing-patch diffs", async () => {
  const root = await runReview([{ filename: "kernel/mode", status: "modified", additions: 1, deletions: 0, patch: "@@" }]);
  assert.equal(root.result.verdict, "findings");
  assert.equal(root.posted[0]?.event, "REQUEST_CHANGES");
  assert.match(root.result.findings.join(" "), /root-of-trust/);

  const noPatch = await runReview([{ filename: "core/src/x.ts", status: "modified", additions: 1, deletions: 0 }]);
  assert.equal(noPatch.result.verdict, "findings");
  assert.equal(noPatch.posted[0]?.event, "REQUEST_CHANGES");
  assert.match(noPatch.result.findings.join(" "), /diff truncated/);
});

test("reviewPullRequest rejects same-family implementer before calling the model", async () => {
  const { client } = fakeReview([{ filename: "core/x.ts", status: "modified", additions: 1, deletions: 0, patch: "@@" }]);
  const wrapped: ReviewGitHubClient = {
    async token() {
      return "tok";
    },
    async request<T>(method: string, path: string, body?: unknown): Promise<T> {
      if (method === "GET" && path.endsWith("/pulls/11")) {
        const pr = {
          number: 11,
          title: "t",
          body: "Implementer model: opencode-go/kimi-k2",
          html_url: "",
          user: { login: "taammul-operator[bot]", type: "Bot" },
          head: { sha: HEAD, ref: "b" },
          base: { sha: BASE, ref: "main" },
        };
        return pr as T;
      }
      return client.request<T>(method, path, body);
    },
  };
  const modelCalls = { n: 0 };
  await assert.rejects(
    () =>
      reviewPullRequest({
        prNumber: 11,
        root: ROOT,
        reviewerModel: "opencode-go/kimi-k3.2-flash",
        recordLedger: false,
        deps: deps(wrapped, modelCalls),
      }),
    /shares a model family/,
  );
  assert.equal(modelCalls.n, 0);
});

test("reviewPullRequest writes review+usage records to the pending ledger only when asked", async () => {
  const { dir } = await runReview(
    [{ filename: "core/src/x.ts", status: "modified", additions: 1, deletions: 0, patch: "@@" }],
    { recordLedger: true },
  );
  assert.equal(existsSync(join(dir, "reviews.jsonl")), true);
  assert.equal(existsSync(join(dir, "usage.jsonl")), true);
  rmSync(dir, { recursive: true, force: true });
});
