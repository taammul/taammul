import test from "node:test";
import assert from "node:assert/strict";
import { parseMode, isForbiddenProvider, sameModelFamily, DEFAULT_CAPS } from "../src/policy.ts";

test("parseMode accepts only bootstrap or gated", () => {
  assert.equal(parseMode("bootstrap\n"), "bootstrap");
  assert.equal(parseMode("  gated "), "gated");
  assert.throws(() => parseMode("staging"), /invalid mode/);
  assert.throws(() => parseMode(""), /invalid mode/);
});

test("Claude/Anthropic providers are forbidden", () => {
  for (const id of ["claude", "anthropic/claude-sonnet-4", "opencode/claude-code", "Claude", "anthropic"]) {
    assert.equal(isForbiddenProvider(id), true, id);
  }
  for (const id of ["opencode-go/deepseek-v4.1-flash", "muse/ember-1.1", "kimi/k3.2-flash", "openrouter/meta/llama"]) {
    assert.equal(isForbiddenProvider(id), false, id);
  }
});

test("default caps are sane", () => {
  assert.ok(DEFAULT_CAPS.humanApprovalThreshold <= DEFAULT_CAPS.cycleSpendCap);
  assert.ok(DEFAULT_CAPS.maxRequestsPerTurn <= DEFAULT_CAPS.maxRequestsPerCycle);
  assert.ok(DEFAULT_CAPS.maxCyclesPerDay >= 1);
});

test("sameModelFamily is conservative and normalizes ids", () => {
  assert.equal(sameModelFamily("deepseek", "DeepSeek-R1"), true);
  assert.equal(sameModelFamily("deepseek-v4.1-flash", "opencode-go/deepseek-v4.1-flash#max"), true);
  assert.equal(sameModelFamily("muse", "muse/ember-1.1"), true);
  assert.equal(sameModelFamily("kimi", "kimi/k3.2-flash"), true);
  assert.equal(sameModelFamily("deepseek", "kimi/k3.2-flash"), false);
  // real ids: shared provider ("opencode") and modifier ("flash") must not count as family
  assert.equal(sameModelFamily("opencode-go/deepseek-v4.1-flash", "opencode-go/kimi-k3.2-flash"), false);
  assert.equal(sameModelFamily("opencode-go/deepseek-v4.1-flash", "opencode-go/deepseek-v4-pro"), true);
  assert.equal(sameModelFamily("opencode-go/glm-5.3", "opencode-go/glm-5.4"), true);
  assert.equal(sameModelFamily("deepseek", "muse/ember-1.1"), false);
  // unknown/empty ids compare as the same family => escalate rather than auto-merge
  assert.equal(sameModelFamily("", "kimi"), true);
  assert.equal(sameModelFamily("123/456", "kimi"), true);
});
