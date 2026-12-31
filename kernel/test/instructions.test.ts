import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  estimateTokens,
  extractRules,
  lintInstructions,
  type InstructionBudgets,
  type RuleRegistryEntry,
} from "../src/instructions.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

const budget = (over: Partial<InstructionBudgets> = {}): InstructionBudgets => ({
  totalTokens: 1000,
  perFile: {},
  waivers: [],
  ...over,
});

const reg = (id: string, over: Partial<RuleRegistryEntry> = {}): RuleRegistryEntry => ({
  id,
  home: "PROCESS.md",
  created: "2026-12-31",
  source: "test source",
  lastAblated: null,
  ...over,
});

test("extractRules parses ids, multi-line bullets and paragraph boundaries", () => {
  const text = [
    "# Doc",
    "",
    "- [PROC-01] First rule",
    "  continues here.",
    "",
    "[PROC-02] Second rule.",
  ].join("\n");
  assert.deepEqual(extractRules({ "PROCESS.md": text }), [
    { id: "PROC-01", file: "PROCESS.md", text: "First rule continues here." },
    { id: "PROC-02", file: "PROCESS.md", text: "Second rule." },
  ]);
  assert.equal(estimateTokens("abcd"), 1);
  assert.equal(estimateTokens("abcde"), 2);
});

test("lintInstructions passes a clean set and reports every finding class", () => {
  const cleanFiles = { "PROCESS.md": "[PROC-01] Do the thing carefully." };
  assert.deepEqual(
    lintInstructions({ files: cleanFiles, registry: [reg("PROC-01")], budgets: budget() }).findings,
    [],
  );

  const files = {
    "PROCESS.md": [
      "[PROC-01] First rule text.",
      "[PROC-02] Second rule text.",
      "[PROC-02] Duplicate id text.",
      "[PROC-03] First rule text.",
      "[PROC-04] Unregistered rule.",
      "[PROC-05] Conflicting rule.",
      "[PROC-06] Unregistered only.",
      "",
    ].join("\n\n"),
    "playbooks/x.md": "[PB-01] Some lesson.\n",
  };
  const registry = [
    reg("PROC-01"),
    reg("PROC-02"),
    reg("PROC-03"),
    reg("PROC-04", { home: "playbooks/x.md", source: "   " }),
    reg("PROC-05", { conflictsWith: ["PROC-01"] }),
    reg("PROC-99"),
    reg("PB-01", { home: "playbooks/x.md", verifyBy: "2020-01-01" }),
  ];
  const result = lintInstructions({ files, registry, budgets: budget(), now: new Date("2026-12-31T00:00:00Z") });
  const codes = new Set(result.findings.map((f) => f.code));
  for (const expected of [
    "duplicate_rule_id",
    "duplicate_text",
    "missing_provenance",
    "missing_source",
    "orphan_registry",
    "home_mismatch",
    "conflict",
    "stale_rule",
  ] as const) {
    assert.ok(codes.has(expected), `expected finding ${expected}, got ${[...codes].join(",")}`);
  }
  // PROC-02 duplicate id + PROC-03 duplicates PROC-01 text
  assert.ok(result.findings.some((f) => f.code === "missing_provenance" && /PROC-06/.test(f.message)));
  assert.ok(result.findings.some((f) => f.code === "conflict" && /PROC-05 conflicts with PROC-01/.test(f.message)));
});

test("budgets: per-file and total caps, waivers with evidence", () => {
  const files = { "PROCESS.md": "x".repeat(400) }; // 100 tokens
  const budgets = budget({ totalTokens: 50, perFile: { "PROCESS.md": 80 } });
  const result = lintInstructions({ files, registry: [], budgets });
  assert.equal(result.findings.filter((f) => f.code === "budget_exceeded").length, 2);
  const waived = lintInstructions({
    files,
    registry: [],
    budgets: { ...budgets, waivers: [{ file: "*", reason: "test", evidence: "case-1" }] },
  });
  assert.equal(waived.findings.length, 0);
  const perFileWaiver = lintInstructions({
    files,
    registry: [],
    budgets: { ...budgets, totalTokens: 200, waivers: [{ file: "PROCESS.md", id: null, reason: "test", evidence: "case-1" }] },
  });
  assert.equal(perFileWaiver.findings.length, 0);
});

test("the repository's own instructions are clean", () => {
  const files = {
    "PROCESS.md": readFileSync(join(ROOT, "PROCESS.md"), "utf8"),
    "playbooks/lessons.md": readFileSync(join(ROOT, "playbooks/lessons.md"), "utf8"),
  };
  const registry = readFileSync(join(ROOT, "ledger", "rules.jsonl"), "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as RuleRegistryEntry);
  const budgets = JSON.parse(readFileSync(join(ROOT, "kernel", "instruction-budgets.json"), "utf8")) as InstructionBudgets;
  const result = lintInstructions({ files, registry, budgets, now: new Date("2026-12-31T00:00:00Z") });
  assert.deepEqual(result.findings, []);
  assert.ok(result.rules.length >= 21);
  assert.ok(result.totalTokens <= budgets.totalTokens);
});
