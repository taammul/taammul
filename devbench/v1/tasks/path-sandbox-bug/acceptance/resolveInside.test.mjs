import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { resolveInside } from "../src/resolveInside.mjs";

const root = "/tmp/ws";

test("relative paths inside the root resolve normally", () => {
  assert.equal(resolveInside(root, "a.txt"), resolve(root, "a.txt"));
  assert.equal(resolveInside(root, "src/../b.txt"), resolve(root, "b.txt"));
});

test("absolute paths inside the root are accepted", () => {
  assert.equal(resolveInside(root, "/tmp/ws/c.txt"), resolve(root, "c.txt"));
});

test("escapes and sibling-prefix paths are rejected", () => {
  assert.throws(() => resolveInside(root, "../outside.txt"));
  assert.throws(() => resolveInside(root, "/tmp/ws-evil/x.txt"));
  assert.throws(() => resolveInside(root, "/etc/passwd"));
});
