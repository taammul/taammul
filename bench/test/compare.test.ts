import test from "node:test";
import assert from "node:assert/strict";
import { compareScorecards } from "../src/compare.ts";
import { LAYER_IDS, summarizeLayer, type CheckResult, type LayerId, type LayerResult, type Scorecard } from "../src/types.ts";

function layer(id: LayerId, checks: CheckResult[]): LayerResult {
  const passed = checks.filter((c) => c.passed && !c.skipped).length;
  const skipped = checks.filter((c) => c.skipped).length;
  const failed = checks.filter((c) => !c.passed).length;
  return { layer: id, total: checks.length, passed, failed, skipped, ok: failed === 0, durationMs: 0, checks };
}

function card(checks: Partial<Record<LayerId, CheckResult[]>>, version = "v1"): Scorecard {
  const layers = {} as Record<LayerId, LayerResult>;
  for (const id of LAYER_IDS) layers[id] = layer(id, checks[id] ?? []);
  return {
    benchVersion: version,
    startedAt: "2026-12-31T00:00:00.000Z",
    commit: "abc",
    instructionRev: "instr-000000000000",
    modelSnapshot: "scripted-only",
    durationMs: 1,
    ok: LAYER_IDS.every((id) => layers[id].ok),
    layers,
  };
}

const ok = (id: string, layer: LayerId = "L2"): CheckResult => ({ id, layer, passed: true });
const bad = (id: string, detail: string, layer: LayerId = "L2"): CheckResult => ({ id, layer, passed: false, detail });
const skip = (id: string, layer: LayerId = "L4"): CheckResult => ({ id, layer, passed: true, skipped: true });

test("identical scorecards have no regressions", () => {
  const a = card({ L2: [ok("a"), ok("b")], L4: [skip("live")] });
  assert.deepEqual(compareScorecards(a, a), []);
});

test("a previously passing check that now fails is a regression", () => {
  const base = card({ L2: [ok("a"), ok("b")] });
  const cand = card({ L2: [ok("a"), bad("b", "boom")] });
  assert.deepEqual(compareScorecards(base, cand), [{ layer: "L2", checkId: "b", reason: "failed in candidate: boom" }]);
});

test("a missing or newly skipped check is a regression", () => {
  const base = card({ L1: [ok("x", "L1")], L3: [ok("y", "L3")] });
  const cand = card({ L1: [skip("x", "L1")], L3: [] });
  assert.deepEqual(compareScorecards(base, cand), [
    { layer: "L1", checkId: "x", reason: "check skipped in candidate" },
    { layer: "L3", checkId: "y", reason: "check missing in candidate" },
  ]);
});

test("already-failing or skipped baseline checks do not regress", () => {
  const base = card({ L2: [bad("a", "old"), skip("s", "L2")] });
  const cand = card({ L2: [bad("a", "still"), skip("s", "L2")] });
  assert.deepEqual(compareScorecards(base, cand), []);
});

test("new checks and fixed checks are fine", () => {
  const base = card({ L2: [bad("a", "old")] });
  const cand = card({ L2: [ok("a"), ok("new")] });
  assert.deepEqual(compareScorecards(base, cand), []);
});

test("comparing across bench versions is refused", () => {
  const base = card({ L2: [ok("a")] }, "v1");
  const cand = card({ L2: [ok("a")] }, "v2");
  assert.throws(() => compareScorecards(base, cand), /across bench versions/);
});

test("summarizeLayer: empty and all-skipped layers are not green by default", () => {
  assert.equal(summarizeLayer("L2", [], 0).ok, false);
  const skippedOnly = summarizeLayer("L4", [skip("live", "L4")], 0);
  assert.equal(skippedOnly.ok, false);
  assert.equal(skippedOnly.skipped, 1);
  assert.equal(summarizeLayer("L4", [skip("live", "L4")], 0, { allowAllSkipped: true }).ok, true);
  assert.equal(summarizeLayer("L2", [ok("a", "L2"), bad("b", "x", "L2")], 0).ok, false);
  assert.equal(summarizeLayer("L2", [ok("a", "L2")], 0).ok, true);
});
