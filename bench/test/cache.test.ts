import test from "node:test";
import assert from "node:assert/strict";
import { makeRoleUsage } from "../../kernel/src/usage.ts";
import { aggregateUsage, validateUsageRecord, type UsageLedgerRecord } from "../src/cache.ts";

const usage = (
  role: "implementer" | "reviewer" | "operator",
  sessionId: string,
  inputTokens: number,
  cacheReadTokens: number,
  cacheWriteTokens = 0,
) =>
  makeRoleUsage(role, {
    model: "opencode-go/test-model",
    sessionId,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens: 1,
    costUnits: 0,
  });

test("validateUsageRecord accepts well-formed records", () => {
  const record: UsageLedgerRecord = {
    ts: "2026-12-31T00:00:00.000Z",
    cycleId: "c1",
    outcome: "merged",
    usage: [usage("implementer", "s1", 100, 100)],
  };
  assert.deepEqual(validateUsageRecord(record), []);
  assert.deepEqual(validateUsageRecord({ usage: [] }), []);
});

test("validateUsageRecord flags missing fields, bad roles, and wrong hit rates", () => {
  assert.ok(validateUsageRecord(null).length > 0);
  assert.ok(validateUsageRecord({}).length > 0);
  const bad = {
    usage: [
      { role: "wizard", model: "m", sessionId: null, inputTokens: 1, outputTokens: 1, cacheReadTokens: 1, cacheWriteTokens: 0, cacheHitRate: 0.9 },
      { role: "reviewer", model: "", sessionId: 7, inputTokens: -1, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: 0.5 },
    ],
  };
  const failures = validateUsageRecord(bad);
  assert.ok(failures.some((f) => /role is invalid/.test(f)));
  assert.ok(failures.some((f) => /cacheHitRate .* != recomputed/.test(f)));
  assert.ok(failures.some((f) => /model must be/.test(f)));
  assert.ok(failures.some((f) => /sessionId must be/.test(f)));
  assert.ok(failures.some((f) => /inputTokens must be/.test(f)));
});

test("aggregateUsage sums distinct sessions per role and uses the latest snapshot per session", () => {
  const records: UsageLedgerRecord[] = [
    {
      cycleId: "c1",
      usage: [
        usage("implementer", "impl-1", 100, 100), // 0.5
        usage("operator", "op-session", 100, 0), // snapshot 0.0
      ],
    },
    {
      cycleId: "c2",
      usage: [
        usage("implementer", "impl-2", 0, 100), // 1.0
        usage("reviewer", "rev-1", 50, 50, 0), // 0.5
        usage("operator", "op-session", 0, 100), // newer snapshot 1.0 replaces 0.0
      ],
    },
  ];
  const aggregates = aggregateUsage(records);
  const byRole = new Map(aggregates.map((a) => [a.role, a]));
  const impl = byRole.get("implementer");
  assert.ok(impl);
  assert.equal(impl.sessions, 2);
  assert.equal(impl.inputTokens, 100);
  assert.equal(impl.cacheReadTokens, 200);
  assert.ok(Math.abs(impl.hitRate - 200 / 300) < 1e-9);

  const op = byRole.get("operator");
  assert.ok(op);
  assert.equal(op.sessions, 1, "repeated cumulative snapshot counts once");
  assert.equal(op.hitRate, 1);

  assert.equal(byRole.get("reviewer")?.hitRate, 0.5);
});

test("aggregateUsage returns no entry for roles without samples", () => {
  assert.deepEqual(aggregateUsage([]), []);
  const onlyImpl = aggregateUsage([{ cycleId: "c", usage: [usage("implementer", "i", 1, 99)] }]);
  assert.deepEqual(onlyImpl.map((a) => a.role), ["implementer"]);
});
