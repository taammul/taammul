import test from "node:test";
import assert from "node:assert/strict";
import { clamp } from "../src/math.ts";

test("clamp returns value within range unchanged", () => {
  assert.equal(clamp(5, 0, 10), 5);
  assert.equal(clamp(0, 0, 10), 0);
  assert.equal(clamp(10, 0, 10), 10);
  assert.equal(clamp(-2.5, -3, -1), -2.5);
});

test("clamp bounds values below min and above max", () => {
  assert.equal(clamp(-5, 0, 10), 0);
  assert.equal(clamp(15, 0, 10), 10);
  assert.equal(clamp(-10, -3, -1), -3);
});

test("clamp supports equal min and max", () => {
  assert.equal(clamp(5, 2, 2), 2);
});

test("clamp throws when min > max", () => {
  assert.throws(() => clamp(5, 10, 0), /min.*max/i);
});
