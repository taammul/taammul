import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  checkMerge,
  isProtected,
  matchesPattern,
  normalizeRepoPath,
  parseProtectedPaths,
} from "../src/protected.ts";
import { parseMode } from "../src/policy.ts";

const PROTECTED = ["CONSTITUTION.md", "kernel/**", "protocol/**", "bench/**", "ledger/**", "LICENSE*"];

test("normalizeRepoPath cleans and rejects escapes", () => {
  assert.equal(normalizeRepoPath("./kernel/src/gate.ts"), "kernel/src/gate.ts");
  assert.equal(normalizeRepoPath("kernel/../bench/x.json"), "bench/x.json");
  assert.equal(normalizeRepoPath("kernel//src/./gate.ts"), "kernel/src/gate.ts");
  assert.throws(() => normalizeRepoPath("../outside"), /escapes/);
  assert.throws(() => normalizeRepoPath("/etc/passwd"), /absolute/);
  assert.throws(() => normalizeRepoPath(""), /empty/);
  assert.throws(() => normalizeRepoPath("a/../.."), /escapes/);
});

test("glob matching: **, * and ?", () => {
  assert.ok(matchesPattern("kernel/src/gate.ts", "kernel/**"));
  assert.ok(matchesPattern("kernel/mode", "kernel/**"));
  assert.ok(!matchesPattern("core/gate.ts", "kernel/**"));
  assert.ok(matchesPattern("LICENSE", "LICENSE*"));
  assert.ok(matchesPattern("LICENSE-NOCLAUDE.md", "LICENSE*"));
  assert.ok(matchesPattern("bench/versions/v1/x.json", "bench/**"));
  assert.ok(matchesPattern("kernel/a\nb.ts", "kernel/**"), "glob ** must match paths containing newlines");
  assert.ok(isProtected("kernel/x\ny", ["kernel/**"]));
  assert.ok(matchesPattern("a/b/c.ts", "**/*.ts"));
  assert.ok(matchesPattern("kernel/a", "kernel/?"));
  assert.ok(!matchesPattern("kernel/ab", "kernel/?"));
  assert.ok(!matchesPattern("kernel/a/b", "kernel/*"));
});

test("bootstrap allows kernel changes but not always-human paths", () => {
  assert.deepEqual(
    checkMerge({ files: ["kernel/src/gate.ts", "core/x.ts"], mode: "bootstrap", protectedPatterns: PROTECTED }),
    { allowed: true, requiresHuman: false, reason: "bootstrap allows non-reserved changes", violations: [] },
  );

  for (const path of ["kernel/mode", "CONSTITUTION.md", "LICENSE", "LICENSE-NOCLAUDE.md"]) {
    const d = checkMerge({ files: [path], mode: "bootstrap", protectedPatterns: PROTECTED });
    assert.equal(d.allowed, false, path);
    assert.equal(d.requiresHuman, true, path);
    assert.deepEqual(d.violations, [path]);
  }
});

test("always-human paths are allowed only with approval", () => {
  const d1 = checkMerge({
    files: ["kernel/mode"],
    mode: "bootstrap",
    protectedPatterns: PROTECTED,
    humanApproved: true,
  });
  assert.equal(d1.allowed, true);

  const d2 = checkMerge({
    files: ["LICENSE", "core/x.ts"],
    mode: "bootstrap",
    protectedPatterns: PROTECTED,
    humanApproved: ["LICENSE"],
  });
  assert.equal(d2.allowed, true);

  const d3 = checkMerge({
    files: ["LICENSE", "kernel/mode"],
    mode: "bootstrap",
    protectedPatterns: PROTECTED,
    humanApproved: ["LICENSE"],
  });
  assert.equal(d3.allowed, false);
  assert.deepEqual(d3.violations, ["kernel/mode"]);
});

test("gated mode requires human approval for protected paths", () => {
  const core = checkMerge({ files: ["core/x.ts"], mode: "gated", protectedPatterns: PROTECTED });
  assert.equal(core.allowed, true);
  assert.equal(core.requiresHuman, false);

  const kernel = checkMerge({ files: ["kernel/src/gate.ts"], mode: "gated", protectedPatterns: PROTECTED });
  assert.equal(kernel.allowed, false);
  assert.equal(kernel.requiresHuman, true);
  assert.deepEqual(kernel.violations, ["kernel/src/gate.ts"]);

  const approved = checkMerge({
    files: ["kernel/src/gate.ts"],
    mode: "gated",
    protectedPatterns: PROTECTED,
    humanApproved: ["kernel/src/gate.ts"],
  });
  assert.equal(approved.allowed, true);
  assert.equal(approved.requiresHuman, true);

  const wrongApproval = checkMerge({
    files: ["kernel/src/gate.ts"],
    mode: "gated",
    protectedPatterns: PROTECTED,
    humanApproved: ["core/x.ts"],
  });
  assert.equal(wrongApproval.allowed, false);

  const bench = checkMerge({ files: ["bench/versions/v1/tasks.jsonl"], mode: "gated", protectedPatterns: PROTECTED });
  assert.equal(bench.allowed, false);
});

test("the repository's own mode and protected-paths files are consistent", () => {
  const modeRaw = readFileSync(new URL("../../kernel/mode", import.meta.url), "utf8");
  const mode = parseMode(modeRaw);
  assert.ok(mode === "bootstrap" || mode === "gated");

  const patterns = parseProtectedPaths(
    readFileSync(new URL("../../kernel/protected-paths", import.meta.url), "utf8"),
  );
  for (const must of ["CONSTITUTION.md", "kernel/**", "protocol/**", "bench/**", "ledger/**", ".github/**", "LICENSE*"]) {
    assert.ok(patterns.includes(must), `protected-paths missing ${must}`);
  }
  assert.ok(isProtected("kernel/src/gate.ts", patterns));
  assert.ok(isProtected("bench/proposed/task.json", patterns));
  assert.ok(!isProtected("core/agent-loop.ts", patterns));
});
