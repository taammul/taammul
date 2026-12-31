import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  evaluateMergeDecision,
  humanOnlyReasons,
  isHumanOnlyLedger,
  isMetadataOnly,
  readTrustedPatterns,
  reviewUsageFromPending,
} from "../src/pr-merge.ts";
import type { BenchVerdict } from "../../kernel/src/loop.ts";
import type { RoleUsage } from "../../kernel/src/usage.ts";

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

const usage: RoleUsage[] = [
  {
    role: "reviewer",
    model: "opencode-go/kimi-k3.2-flash",
    sessionId: "s",
    inputTokens: 100,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 20,
    toolCalls: 1,
    costUnits: 0,
    cacheHitRate: 0,
  },
];

test("metadata-only exemption is restricted to append-only bookkeeping logs", () => {
  assert.equal(isMetadataOnly(["ledger/reviews.jsonl", "ledger/usage.jsonl"]), true);
  assert.equal(isMetadataOnly(["ledger/retro.jsonl", "ledger/cycles.jsonl", "ledger/ablations.jsonl"]), true);
  assert.equal(isMetadataOnly(["ledger/devbench/2026-01-01T00-00-00-000Z-taammul.json"]), true);
  assert.equal(isMetadataOnly(["ledger/scorecards/baseline.json"]), false);
  assert.equal(isMetadataOnly(["ledger/rules.jsonl"]), false);
  assert.equal(isMetadataOnly(["ledger/donations.jsonl"]), false);
  assert.equal(isMetadataOnly(["ledger/spend.jsonl"]), false);
  assert.equal(isHumanOnlyLedger(["ledger/scorecards/baseline.json"]), true);
  assert.equal(isHumanOnlyLedger(["ledger/donations.jsonl"]), true);
  assert.equal(isHumanOnlyLedger(["ledger/rules.jsonl"]), true);
  assert.equal(isHumanOnlyLedger(["ledger/reviews.jsonl"]), false);
});

test("humanOnlyReasons refuses root-of-trust, yardstick/rules/treasury, sensitive and test-integrity paths", async () => {
  const { rootPatterns, protectedPatterns } = await readTrustedPatterns(ROOT);
  const reasons = (files: string[], added: string[] = []) =>
    humanOnlyReasons(files, added, rootPatterns, protectedPatterns).join(";");
  assert.equal(reasons(["core/src/x.ts", "core/test/new.test.ts"], ["core/test/new.test.ts"]), "");
  assert.equal(reasons(["ledger/reviews.jsonl"]), "");
  assert.match(reasons(["kernel/mode"]), /root-of-trust/);
  assert.match(reasons([".github/workflows/ci.yml"]), /root-of-trust/);
  assert.match(reasons(["core/src/pr-review.ts"]), /root-of-trust/); // reviewer instructions are human-only
  assert.match(reasons(["ledger/scorecards/baseline.json"]), /human approval/);
  assert.match(reasons(["ledger/rules.jsonl"]), /human approval/);
  assert.match(reasons(["ledger/donations.jsonl"]), /human approval/);
  assert.match(reasons(["ledger/spend.jsonl"]), /human approval/);
  assert.match(reasons(["treasury/plan.md"]), /money\/treasury/);
  assert.match(reasons(["package.json"]), /sensitive change/);
  assert.match(reasons(["protocol/fixtures/invalid-inbound.jsonl"]), /test\/bench integrity/);
  assert.equal(reasons(["protocol/fixtures/new.jsonl"], ["protocol/fixtures/new.jsonl"]), "");
  assert.match(reasons(["core/test/old.test.ts"]), /test\/bench integrity/);
});

test("evaluateMergeDecision: normal PR requires telemetry and all gates", () => {
  const base = {
    root: ROOT,
    files: ["core/src/x.ts", "core/test/new.test.ts"],
    addedFiles: ["core/test/new.test.ts"],
    reviewerVerdict: "ship" as const,
    reviewerFindings: [],
    verdict: goodVerdict,
    usage,
  };
  const allowed = evaluateMergeDecision(base);
  assert.equal(allowed.allowed, true, allowed.reasons.join("; "));
  assert.equal(allowed.evidence?.telemetryOk, true);
  assert.equal(allowed.evidence?.budgetOk, true);

  const noTelemetry = evaluateMergeDecision({ ...base, usage: null });
  assert.equal(noTelemetry.allowed, false);
  assert.match(noTelemetry.reasons.join(";"), /missing telemetry/);

  const findings = evaluateMergeDecision({ ...base, reviewerVerdict: "findings", reviewerFindings: ["bug"] });
  assert.equal(findings.allowed, false);
  assert.match(findings.reasons.join(";"), /reviewer findings unresolved/);

  const noNewCase = evaluateMergeDecision({ ...base, verdict: { ...goodVerdict, newCaseOk: false } });
  assert.equal(noNewCase.allowed, false);
  assert.match(noNewCase.reasons.join(";"), /missing fail-before/);

  const failedHoldout = evaluateMergeDecision({ ...base, verdict: { ...goodVerdict, holdoutOk: false } });
  assert.equal(failedHoldout.allowed, false);
  assert.match(failedHoldout.reasons.join(";"), /holdout failed/);
});

test("evaluateMergeDecision: bookkeeping-only ledger PR skips the new-case gate; yardstick/rules/treasury are human-only", () => {
  const meta = evaluateMergeDecision({
    root: ROOT,
    files: ["ledger/reviews.jsonl", "ledger/usage.jsonl"],
    addedFiles: [],
    reviewerVerdict: "ship",
    reviewerFindings: [],
    verdict: { ...goodVerdict, newCaseOk: false },
    usage,
  });
  assert.equal(meta.allowed, true, meta.reasons.join("; "));
  assert.equal(meta.evidence?.metadataOnly, true);
  assert.equal(meta.evidence?.newCaseOk, true);

  for (const file of ["ledger/scorecards/baseline.json", "ledger/rules.jsonl", "ledger/donations.jsonl", "kernel/mode"]) {
    const refused = evaluateMergeDecision({
      root: ROOT,
      files: [file],
      addedFiles: [],
      reviewerVerdict: "ship",
      reviewerFindings: [],
      verdict: goodVerdict,
      usage,
    });
    assert.equal(refused.allowed, false, file);
  }
});

test("reviewUsageFromPending only accepts a ship review for the exact PR head with usage", () => {
  const dir = mkdtempSync(join(tmpdir(), "taammul-pending-"));
  try {
    writeFileSync(
      join(dir, "reviews.jsonl"),
      JSON.stringify({ pr: 7, headSha: "abc", verdict: "ship" }) + "\n" + JSON.stringify({ pr: 8, headSha: "def", verdict: "findings" }) + "\n",
    );
    writeFileSync(
      join(dir, "usage.jsonl"),
      JSON.stringify({ pr: 7, cycleId: "pr-7-review", outcome: "ship", usage }) + "\n" + JSON.stringify({ pr: 8, cycleId: "pr-8-review", outcome: "findings", usage }) + "\n",
    );
    assert.equal(reviewUsageFromPending(dir, 7, "abc")?.length, 1);
    assert.equal(reviewUsageFromPending(dir, 7, "other"), null);
    assert.equal(reviewUsageFromPending(dir, 8, "def"), null);
    assert.equal(reviewUsageFromPending(join(dir, "missing"), 7, "abc"), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
