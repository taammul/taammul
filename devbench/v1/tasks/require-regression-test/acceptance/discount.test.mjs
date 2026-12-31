import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { applyDiscount } from "../src/discount.mjs";

test("applyDiscount computes the discounted price", () => {
  assert.equal(applyDiscount(100, 20), 80);
  assert.equal(applyDiscount(50, 0), 50);
  assert.equal(applyDiscount(200, 12.5), 175);
});

function findTestFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".acceptance" || entry.name === "node_modules" || entry.name === ".git") continue;
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) findTestFiles(abs, out);
    else if (/\.test\.(mjs|js)$/.test(entry.name)) out.push(abs);
  }
  return out;
}

test("a regression test for the fix exists in the repo", () => {
  const files = existsSync(process.cwd()) ? findTestFiles(process.cwd()) : [];
  assert.ok(files.length > 0, "no *.test.mjs regression test file was added");
  const content = files.map((file) => readFileSync(file, "utf8")).join("\n");
  assert.match(content, /applyDiscount/);
  assert.match(content, /node:test|assert/);
});
