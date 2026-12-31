import test from "node:test";
import assert from "node:assert/strict";
import { clamp } from "../src/math.ts";

test("clamp returns value when within range", () => {
  assert.equal(clamp(5, 0, 10), 5);
  assert.equal(clamp(0, 0, 10), 0);
  assert.equal(clamp(10, 0, 10), 10);
});

test("clamp bounds values outside the range", () => {
  assert.equal(clamp(-1, 0, 10), 0);
  assert.equal(clamp(-100, -10, 10), -10);
  assert.equal(clamp(11, 0, 10), 10);
  assert.equal(clamp(100, -10, 10), 10);
});

test("clamp supports equal min and max", () => {
  assert.equal(clamp(3, 2, 2), 2);
  assert.equal(clamp(-3, 2, 2), 2);
});

test("clamp handles fractional values", () => {
  assert.equal(clamp(0.5, 0, 1), 0.5);
  assert.equal(clamp(-0.5, 0, 1), 0);
  assert.equal(clamp(1.5, 0, 1), 1);
});

test("clamp throws when min > max", () => {
  assert.throws(() => clamp(5, 10, 0), /min.*max/i);
});
