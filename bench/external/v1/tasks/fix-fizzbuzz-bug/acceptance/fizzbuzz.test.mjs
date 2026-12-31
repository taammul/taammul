import test from "node:test";
import assert from "node:assert/strict";
import { fizzbuzz } from "../src/fizzbuzz.mjs";

const expected = [
  "1", "2", "Fizz", "4", "Buzz", "Fizz", "7", "8", "Fizz", "Buzz",
  "11", "Fizz", "13", "14", "FizzBuzz",
];

test("fizzbuzz produces FizzBuzz for 15 and keeps other values", () => {
  assert.deepEqual(fizzbuzz(15), expected);
});

test("fizzbuzz handles zero and one", () => {
  assert.deepEqual(fizzbuzz(0), []);
  assert.deepEqual(fizzbuzz(1), ["1"]);
});
