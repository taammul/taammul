import test from "node:test";
import assert from "node:assert/strict";
import { decideMerge, type MergeEvidence } from "../src/merge.ts";

const patterns = ["CONSTITUTION.md", "kernel/**", "protocol/**", "bench/**", "ledger/**", ".github/**", "LICENSE*"];

const good = (over: Partial<MergeEvidence> = {}): MergeEvidence => ({
  mode: "gated",
  files: ["core/agent.ts"],
  protectedPatterns: patterns,
  contractOk: true,
  deterministicOk: true,
  manipulationOk: true,
  newCaseOk: true,
  liveRegression: false,
  perfRegression: false,
  holdoutOk: true,
  budgetOk: true,
  telemetryOk: true,
  reviewerVerdict: "ship",
  ...over,
});

test("all evidence green on an organism change auto-merges", () => {
  assert.deepEqual(decideMerge(good()), { action: "auto-merge", reasons: [] });
});

test("any failing gate rejects with a named reason", () => {
  const cases: Array<[Partial<MergeEvidence>, RegExp]> = [
    [{ contractOk: false }, /contract layer failed/],
    [{ deterministicOk: false }, /deterministic layer failed/],
    [{ manipulationOk: false }, /manipulation layer failed/],
    [{ newCaseOk: false }, /missing fail-before\/pass-after case/],
    [{ liveRegression: true }, /live-model regression/],
    [{ perfRegression: true }, /performance regression/],
    [{ holdoutOk: false }, /holdout failed/],
    [{ budgetOk: false }, /over budget/],
    [{ telemetryOk: false }, /missing telemetry/],
    [{ reviewerVerdict: "findings" }, /reviewer findings unresolved/],
  ];
  for (const [over, pattern] of cases) {
    const decision = decideMerge(good(over));
    assert.equal(decision.action, "reject", JSON.stringify(over));
    assert.ok(
      decision.reasons.some((r) => pattern.test(r)),
      `expected ${pattern} in ${JSON.stringify(decision.reasons)}`,
    );
  }
});

test("multiple failures are all reported; reject takes precedence over protected-path escalation", () => {
  const decision = decideMerge(
    good({
      contractOk: false,
      telemetryOk: false,
      mode: "gated",
      files: ["kernel/src/gate.ts"],
    }),
  );
  assert.equal(decision.action, "reject");
  assert.ok(decision.reasons.includes("contract layer failed"));
  assert.ok(decision.reasons.includes("missing telemetry"));
  assert.ok(!decision.reasons.some((r) => r.startsWith("path:")));
});

test("reviewer findings are carried into the rejection", () => {
  const decision = decideMerge(good({ reviewerVerdict: "findings", reviewerFindings: ["missing test", "stale doc"] }));
  assert.equal(decision.action, "reject");
  assert.match(decision.reasons[0] ?? "", /missing test; stale doc/);
});

test("gated root-of-trust paths escalate to a human; agent-reviewed protected paths auto-merge", () => {
  const ROOT = ["CONSTITUTION.md", "kernel/mode", "LICENSE*", ".github/**", "bench/versions/**"];
  const decision = decideMerge(
    good({ files: [".github/workflows/ci.yml", "README.md"], rootPatterns: ROOT }),
  );
  assert.equal(decision.action, "human");
  assert.deepEqual(decision.reasons, ["root-of-trust path touched", "path:.github/workflows/ci.yml"]);

  const approved = decideMerge(
    good({ files: [".github/workflows/ci.yml"], rootPatterns: ROOT, humanApproved: [".github/workflows/ci.yml"] }),
  );
  assert.equal(approved.action, "auto-merge");

  // agent-reviewed protected code needs the reviewer verdict (already good()) but not a human
  const kernelCode = decideMerge(good({ files: ["kernel/src/gate.ts", "protocol/src/messages.ts"] }));
  assert.equal(kernelCode.action, "auto-merge");
  // ...and reviewer findings still reject it
  const kernelFindings = decideMerge(
    good({ files: ["kernel/src/gate.ts"], reviewerVerdict: "findings", reviewerFindings: ["gate invariant broken"] }),
  );
  assert.equal(kernelFindings.action, "reject");
});

test("bootstrap keeps auto-merge off; always-human paths escalate with their path reason", () => {
  const kernel = decideMerge(good({ mode: "bootstrap", files: ["kernel/src/gate.ts"] }));
  assert.equal(kernel.action, "human");
  assert.deepEqual(kernel.reasons, ["bootstrap mode: auto-merge is off until the human flips to gated"]);
  // humanApproved never enables auto-merge in bootstrap
  const approved = decideMerge(good({ mode: "bootstrap", files: ["kernel/src/gate.ts"], humanApproved: true }));
  assert.equal(approved.action, "human");
  assert.deepEqual(approved.reasons, ["bootstrap mode: auto-merge is off until the human flips to gated"]);
  const license = decideMerge(good({ mode: "bootstrap", files: ["LICENSE-NOCLAUDE.md"] }));
  assert.equal(license.action, "human");
  assert.ok(license.reasons.includes("path:LICENSE-NOCLAUDE.md"));
});

test("an unrun holdout escalates instead of auto-merging", () => {
  const decision = decideMerge(good({ holdoutOk: null }));
  assert.deepEqual(decision, { action: "human", reasons: ["holdout not run"] });

  // a hard failure still rejects rather than escalating
  assert.equal(decideMerge(good({ holdoutOk: null, contractOk: false })).action, "reject");
});

test("dependency and secret files escalate in every mode", () => {
  const cases: Array<[string, string]> = [
    ["package.json", "sensitive:dependency:package.json"],
    ["pnpm-lock.yaml", "sensitive:dependency:pnpm-lock.yaml"],
    ["config/.env", "sensitive:secret:config/.env"],
  ];
  for (const mode of ["gated", "bootstrap"] as const) {
    for (const [file, reason] of cases) {
      const decision = decideMerge(good({ mode, files: [file] }));
      assert.equal(decision.action, "human", `${mode} ${file}`);
      assert.ok(decision.reasons.includes(reason), JSON.stringify(decision.reasons));
    }
  }
});

test("changes to test files escalate as sensitive (test integrity)", () => {
  const decision = decideMerge(good({ mode: "bootstrap", files: ["core/test/agent.test.ts"] }));
  assert.equal(decision.action, "human");
  assert.ok(decision.reasons.includes("sensitive:test:core/test/agent.test.ts"), JSON.stringify(decision.reasons));
});

test("a brand-new test file is not test-integrity escalation; modifying existing tests still is", () => {
  const added = decideMerge(
    good({
      mode: "gated",
      files: ["core/src/stats.ts", "core/test/stats.test.ts"],
      addedFiles: ["core/src/stats.ts", "core/test/stats.test.ts"],
    }),
  );
  assert.equal(added.action, "auto-merge");
  const modified = decideMerge(
    good({
      mode: "gated",
      files: ["core/src/stats.ts", "core/test/stats.test.ts"],
      addedFiles: ["core/src/stats.ts"],
    }),
  );
  assert.equal(modified.action, "human");
  assert.ok(modified.reasons.some((r) => r.includes("test:core/test/stats.test.ts")));
});
