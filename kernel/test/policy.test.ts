import test from "node:test";
import assert from "node:assert/strict";
import { parseMode, isForbiddenProvider, DEFAULT_CAPS } from "../src/policy.ts";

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
