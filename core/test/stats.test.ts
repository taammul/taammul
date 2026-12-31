import test from "node:test";
import assert from "node:assert/strict";
import { mean } from "../src/stats.ts";

test("mean averages a list of numbers", () => {
  assert.equal(mean([1, 2, 3]), 2);
  assert.equal(mean([0]), 0);
  assert.equal(mean([-2, 2]), 0);
  assert.equal(mean([1.5, 2.5]), 2);
});

test("mean does not mutate its input", () => {
  const values = [3, 1, 2];
  assert.equal(mean(values), 2);
  assert.deepEqual(values, [3, 1, 2]);
});

test("mean throws on an empty array", () => {
  assert.throws(() => mean([]), /empty/i);
});
