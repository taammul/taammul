import test from "node:test";
import assert from "node:assert/strict";
import { cacheHitRate } from "../src/cache.mjs";

test("hit rate includes cache writes in the denominator", () => {
  assert.equal(cacheHitRate({ inputTokens: 25, cacheReadTokens: 75, cacheWriteTokens: 0 }), 0.75);
  assert.equal(cacheHitRate({ inputTokens: 0, cacheReadTokens: 50, cacheWriteTokens: 50 }), 0.5);
  assert.equal(cacheHitRate({ inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 10 }), 0);
});

test("zero total returns 0", () => {
  assert.equal(cacheHitRate({ inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }), 0);
});
