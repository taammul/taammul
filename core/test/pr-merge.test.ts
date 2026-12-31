import test from "node:test";
import assert from "node:assert/strict";
import { evaluatePrMergePolicy, isHumanOnlyLedger, isMetadataOnly } from "../src/pr-merge.ts";
import type { ReviewPullRequestResult } from "../src/pr-review.ts";
import type { BenchVerdict } from "../../kernel/src/loop.ts";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

const goodVerdict: BenchVerdict = {
  contractOk: true,
  deterministicOk: true,
  manipulationOk: true,
  newCaseOk: true,
  liveRegression: false,
  perfRegression: false,
  holdoutOk: true,
};

function review(overrides: Partial<ReviewPullRequestResult> = {}): ReviewPullRequestResult {
  return {
    prNumber: 1,
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    author: "taammul-operator[bot]",
    reviewerModel: "opencode-go/kimi-k3.2-flash",
    verdict: "ship",
    findings: [],
    reviewId: 1,
    posted: true,
    postError: null,
    identity: "reviewer:6480434",
    files: ["core/src/x.ts", "core/test/x.test.ts"],
    addedFiles: ["core/test/x.test.ts"],
    entry: {} as ReviewPullRequestResult["entry"],
    usageEntry: {
      ts: "2026-01-01T00:00:00Z",
      cycleId: "pr-1-review",
      outcome: "ship",
      usage: [
        {
          role: "reviewer",
          model: "opencode-go/kimi-k3.2-flash",
          sessionId: "s",
          inputTokens: 10,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 5,
          toolCalls: 0,
          costUnits: 0,
          cacheHitRate: 0,
        },
      ],
    },
    ...overrides,
  };
}

const operatorConfig = {
  appId: "6479429",
  privateKeyPath: "~/.taammul/secrets/app.pem",
  owner: "taammul",
  repo: "taammul",
};

test("metadata-only exemption is restricted to append-only bookkeeping logs", () => {
  assert.equal(isMetadataOnly(["ledger/reviews.jsonl", "ledger/usage.jsonl"]), true);
  assert.equal(isMetadataOnly(["ledger/retro.jsonl"]), true);
  assert.equal(isMetadataOnly(["ledger/devbench/2026-01-01T00-00-00-000Z-taammul.json"]), true);
  // yardstick, rule registry and treasury files are NOT metadata-only bookkeeping
  assert.equal(isMetadataOnly(["ledger/scorecards/baseline.json"]), false);
  assert.equal(isMetadataOnly(["ledger/rules.jsonl"]), false);
  assert.equal(isMetadataOnly(["ledger/donations.jsonl"]), false);
  assert.equal(isMetadataOnly(["ledger/spend.jsonl"]), false);
  assert.equal(isHumanOnlyLedger(["ledger/scorecards/baseline.json"]), true);
  assert.equal(isHumanOnlyLedger(["ledger/donations.jsonl"]), true);
  assert.equal(isHumanOnlyLedger(["ledger/rules.jsonl"]), true);
  assert.equal(isHumanOnlyLedger(["ledger/reviews.jsonl"]), false);
});

test("evaluatePrMergePolicy: ledger bookkeeping PRs pass decideMerge without a new case", async () => {
  let gateCalls = 0;
  const result = await evaluatePrMergePolicy({
    root: ROOT,
    result: review({ files: ["ledger/reviews.jsonl", "ledger/usage.jsonl"], addedFiles: [] }),
    operatorConfig,
    token: "t",
    deps: {
      runGates: async () => {
        gateCalls++;
        return { ...goodVerdict, newCaseOk: false };
      },
    },
  });
  assert.equal(gateCalls, 1);
  assert.deepEqual(result, { allowed: true, reasons: [] });
});

test("evaluatePrMergePolicy: refuses root-of-trust, yardstick, treasury, sensitive and findings", async () => {
  let called = 0;
  const runGates = async (): Promise<BenchVerdict> => {
    called++;
    return goodVerdict;
  };
  const base = { root: ROOT, operatorConfig, token: "t", deps: { runGates } };
  for (const files of [
    ["kernel/mode"],
    [".github/workflows/ci.yml"],
    ["ledger/scorecards/baseline.json"],
    ["ledger/rules.jsonl"],
    ["ledger/donations.jsonl"],
    ["package.json"],
  ]) {
    const out = await evaluatePrMergePolicy({ ...base, result: review({ files, addedFiles: [] }) });
    assert.equal(out.allowed, false, files.join(","));
  }
  assert.equal(called, 0, "policy refusals must happen before running gates");

  const findings = await evaluatePrMergePolicy({
    ...base,
    result: review({ verdict: "findings", findings: ["bad"] }),
  });
  assert.equal(findings.allowed, false);
  assert.match(findings.reasons.join(";"), /reviewer findings unresolved/);

  const noNewCase = await evaluatePrMergePolicy({
    ...base,
    deps: { runGates: async () => ({ ...goodVerdict, newCaseOk: false }) },
    result: review(),
  });
  assert.equal(noNewCase.allowed, false);
  assert.match(noNewCase.reasons.join(";"), /missing fail-before/);
});
