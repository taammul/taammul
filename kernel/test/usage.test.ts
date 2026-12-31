import test from "node:test";
import assert from "node:assert/strict";
import { cacheHitRate, makeRoleUsage } from "../src/usage.ts";

test("cacheHitRate = cacheRead / (input + cacheRead + cacheWrite)", () => {
  assert.equal(
    cacheHitRate({ inputTokens: 25, cacheReadTokens: 75, cacheWriteTokens: 0 }),
    0.75,
  );
  assert.equal(
    cacheHitRate({ inputTokens: 10, cacheReadTokens: 90, cacheWriteTokens: 0 }),
    0.9,
  );
  // cache writes count against the hit rate (first-time prompt tokens)
  assert.ok(
    cacheHitRate({ inputTokens: 0, cacheReadTokens: 50, cacheWriteTokens: 50 }) === 0.5,
  );
  assert.equal(cacheHitRate({ inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }), 0);
  assert.equal(cacheHitRate({ inputTokens: -5, cacheReadTokens: 0, cacheWriteTokens: 0 }), 0);
});

test("makeRoleUsage fills sessionId, clamps negatives, computes hit rate", () => {
  const usage = makeRoleUsage("reviewer", {
    model: "opencode-go/kimi-k3.2-flash",
    sessionId: "ses_1",
    inputTokens: 634,
    cacheReadTokens: 71680,
    cacheWriteTokens: 26880,
    outputTokens: 762,
    toolCalls: 3.9,
    costUnits: 0,
  });
  assert.equal(usage.role, "reviewer");
  assert.equal(usage.sessionId, "ses_1");
  assert.equal(usage.cacheHitRate, 71680 / (634 + 71680 + 26880));
  assert.equal(usage.toolCalls, 3, "toolCalls floored");
  const noSession = makeRoleUsage("operator", {
    model: "m",
    inputTokens: -1,
    cacheReadTokens: -2,
    cacheWriteTokens: -3,
    outputTokens: -4,
  });
  assert.deepEqual(
    { sessionId: noSession.sessionId, input: noSession.inputTokens, out: noSession.outputTokens, tools: noSession.toolCalls, hit: noSession.cacheHitRate },
    { sessionId: null, input: 0, out: 0, tools: 0, hit: 0 },
  );
});
