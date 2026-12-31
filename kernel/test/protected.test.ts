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

test("bootstrap keeps auto-merge off; root-of-trust paths need a human", () => {
  assert.deepEqual(
    checkMerge({ files: ["kernel/src/gate.ts", "core/x.ts"], mode: "bootstrap", protectedPatterns: PROTECTED }),
    {
      allowed: false,
      requiresHuman: true,
      reason: "bootstrap mode: auto-merge is off until the human flips to gated",
      violations: [],
    },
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

test("gated mode: root-of-trust paths need a human; agent-reviewed protected paths do not", () => {
  const core = checkMerge({ files: ["core/x.ts"], mode: "gated", protectedPatterns: PROTECTED });
  assert.equal(core.allowed, true);
  assert.equal(core.requiresHuman, false);

  // agent-reviewed protected path (kernel code, protocol, bench/src, ledger): allowed under reviewer gate
  const kernel = checkMerge({ files: ["kernel/src/gate.ts"], mode: "gated", protectedPatterns: PROTECTED });
  assert.equal(kernel.allowed, true);
  assert.equal(kernel.requiresHuman, false);
  assert.match(kernel.reason, /agent-reviewed protected/);

  const roots = [".github/workflows/ci.yml", "bench/versions/v1/scenarios.jsonl", "kernel/src/protected.ts", "LICENSE"];
  for (const path of roots) {
    const root = checkMerge({
      files: [path],
      mode: "gated",
      protectedPatterns: PROTECTED,
      rootPatterns: ["CONSTITUTION.md", "kernel/mode", "LICENSE*", ".github/**", "bench/versions/**", "kernel/src/protected.ts"],
    });
    assert.equal(root.allowed, false, path);
    assert.equal(root.requiresHuman, true, path);
    assert.deepEqual(root.violations, [path]);

    const approved = checkMerge({
      files: [path],
      mode: "gated",
      protectedPatterns: PROTECTED,
      rootPatterns: [".github/**", "bench/versions/**", "kernel/src/protected.ts", "LICENSE*"],
      humanApproved: [path],
    });
    assert.equal(approved.allowed, true, path);
    assert.equal(approved.requiresHuman, true, path);
  }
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
