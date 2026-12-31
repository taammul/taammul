import test from "node:test";
import assert from "node:assert/strict";
import { parseConfig } from "../src/config.mjs";

test("parses key=value pairs, ignores comments and blanks, trims", () => {
  const text = "  # comment\n\n name = taammul \n version=1.0 \n";
  assert.deepEqual(parseConfig(text), { name: "taammul", version: "1.0" });
});

test("splits on the first equals sign and lets later duplicates win", () => {
  const text = "query=a=b=c\nmode=dev\nmode=prod\n";
  assert.deepEqual(parseConfig(text), { query: "a=b=c", mode: "prod" });
});

test("empty input yields an empty object and malformed lines throw", () => {
  assert.deepEqual(parseConfig(""), {});
  assert.deepEqual(parseConfig("\n# only a comment\n"), {});
  assert.throws(() => parseConfig("this line has no equals sign"));
});
