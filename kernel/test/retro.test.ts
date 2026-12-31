import test from "node:test";
import assert from "node:assert/strict";
import { buildRetro, type RetroInput } from "../src/retro.ts";

const base = (over: Partial<RetroInput> = {}): RetroInput => ({
  cycleId: "c1",
  endedAt: "2026-12-31T00:00:00.000Z",
  outcome: "merged",
  reasons: [],
  toolCalls: 5,
  durationMs: 30_000,
  findingCategories: [],
  reviewRounds: 1,
  usage: [],
  ...over,
});

test("a clean cycle records a clean signal and no suggestions", () => {
  const entry = buildRetro(base());
  assert.deepEqual(entry, {
    ts: "2026-12-31T00:00:00.000Z",
    cycleId: "c1",
    outcome: "merged",
    signals: ["clean cycle: no anomalies detected"],
    suggestions: [],
  });
});

test("failures, findings, reverts and slow cycles produce signals + suggestions", () => {
  const errored = buildRetro(base({ outcome: "error", reasons: ["merge error: PR #2 not mergeable"], toolCalls: 25, durationMs: 200_000 }));
  assert.ok(errored.signals.some((s) => s.startsWith("reasons:")));
  assert.ok(errored.signals.includes("high tool count: 25"));
  assert.ok(errored.signals.includes("slow cycle: 200000ms"));
  assert.ok(errored.suggestions.some((s) => /trusted base/.test(s)));
  assert.ok(errored.suggestions.some((s) => /tool trajectory/.test(s)));

  const findings = buildRetro(base({ findingCategories: ["missing test"] }));
  assert.ok(findings.signals.includes("reviewer findings: 1"));
  assert.ok(findings.suggestions.some((s) => /test or checklist/.test(s)));

  const reverted = buildRetro(base({ outcome: "reverted" }));
  assert.ok(reverted.signals.includes("post-merge ratchet reverted this cycle"));
  assert.ok(reverted.suggestions.some((s) => /reproduces the regression/.test(s)));

  const rejected = buildRetro(base({ outcome: "rejected", reasons: ["missing fail-before/pass-after case"] }));
  assert.ok(rejected.suggestions.some((s) => /fail-before\/pass-after test/.test(s)));
});

test("low cache hit is flagged for implementer/reviewer but not operator snapshots", () => {
  const usage = [
    { role: "implementer", inputTokens: 5000, cacheReadTokens: 1000, cacheWriteTokens: 0, cacheHitRate: 1000 / 6000 },
    { role: "reviewer", inputTokens: 100, cacheReadTokens: 900, cacheWriteTokens: 0, cacheHitRate: 0.9 },
    { role: "operator", inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: 0 },
  ];
  const entry = buildRetro(base({ usage }));
  assert.ok(entry.signals.some((s) => /low cache hit for implementer/.test(s)));
  assert.ok(!entry.signals.some((s) => /low cache hit for reviewer/.test(s)));
  assert.ok(!entry.signals.some((s) => /low cache hit for operator/.test(s)));
});
