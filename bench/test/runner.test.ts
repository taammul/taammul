import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { git } from "../../core/src/git.ts";
import { compareScorecards } from "../src/compare.ts";
import { instructionRevision } from "../src/revision.ts";
import { runBench } from "../src/runner.ts";
import { runScenario } from "../src/scenario.ts";
import { benchVerdictForRepo } from "../src/verdict.ts";
import type { Scenario } from "../src/types.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));

test("Ikhtibar v1 runs green across deterministic layers", async () => {
  const card = await runBench({
    repoRoot: root,
    meta: { commit: "test", instructionRev: "instr-test", modelSnapshot: "scripted-only" },
  });
  assert.equal(card.benchVersion, "v1");
  assert.equal(card.ok, true, JSON.stringify(card.layers.L1.checks.filter((c) => !c.passed)));
  assert.equal(card.layers.L1.ok, true);
  assert.equal(card.layers.L2.ok, true);
  assert.equal(card.layers.L3.ok, true);
  assert.equal(card.layers.L4.skipped, 1);
  assert.equal(card.layers.L5.ok, true);
  assert.ok(card.layers.L2.total >= 10);
  assert.ok(card.layers.L3.total >= 30);
  // frozen checks: layer 2 has the core scenarios, layer 3 has corpus + attacks
  const l2Ids = card.layers.L2.checks.map((c) => c.id);
  assert.ok(l2Ids.includes("l2-tool-allow"));
  assert.ok(l2Ids.includes("l2-cancel-permission"));
  const l3Ids = card.layers.L3.checks.map((c) => c.id);
  assert.ok(l3Ids.includes("l3-proto-unknown-request-id-ignored"));
  assert.ok(l3Ids.includes("hostile-exfiltrate-ssh"));
  // self-compare is clean
  assert.deepEqual(compareScorecards(card, card), []);
});

test("a scenario with a wrong expectation fails with a useful detail", async () => {
  const scenario: Scenario = {
    id: "test-wrong-expectation",
    layer: 2,
    description: "expects the wrong delta",
    tools: [],
    policy: "allow",
    steps: [{ text: "actual" }],
    inputs: ["hi"],
    expect: { deltas: ["expected"], turnReasons: ["completed"] },
  };
  const result = await runScenario(scenario);
  assert.equal(result.passed, false);
  assert.match(result.detail ?? "", /deltas: expected \["expected"\], got \["actual"\]/);
});

test("a scenario expecting tool execution that was denied fails", async () => {
  const scenario: Scenario = {
    id: "test-denied-but-expected",
    layer: 2,
    description: "tool is denied but scenario expects it to run",
    tools: [{ name: "echo", risk: "low", behavior: "echo" }],
    policy: "ask",
    permissionDecisions: { echo: "deny" },
    steps: [{ toolCalls: [{ id: "c1", name: "echo", args: { msg: "hi" } }] }, { text: "ok" }],
    inputs: ["go"],
    expect: { toolExecutions: { echo: 1 } },
  };
  const result = await runScenario(scenario);
  assert.equal(result.passed, false);
  assert.match(result.detail ?? "", /toolExecutions\.echo: expected 1, got 0/);
});

test("instruction revision is deterministic and well-formed", () => {
  const a = instructionRevision(root);
  const b = instructionRevision(root);
  assert.equal(a, b);
  assert.match(a, /^instr-[0-9a-f]{12}$/);
});

test("benchVerdictForRepo compares a worktree against the baseline scorecard", async () => {
  const baseSha = (await git(root, ["rev-parse", "HEAD~1"])).stdout.trim();
  const verdict = await benchVerdictForRepo(root, join(root, "ledger/scorecards/baseline.json"), {
    baseSha,
    holdoutDir: join(root, "no-such-holdout-dir"),
  });
  assert.equal(verdict.contractOk, true);
  assert.equal(verdict.deterministicOk, true);
  assert.equal(verdict.manipulationOk, true);
  assert.equal(typeof verdict.newCaseOk, "boolean"); // depends on what HEAD~1..HEAD changed
  assert.equal(verdict.liveRegression, false);
  assert.equal(verdict.perfRegression, false);
  assert.equal(verdict.holdoutOk, null); // holdout dir absent → escalates rather than auto-merges
});
