// Instruction linter CLI: pnpm lint:instructions [--json]
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  lintInstructions,
  type InstructionBudgets,
  type RuleRegistryEntry,
} from "../kernel/src/instructions.ts";

const root = fileURLToPath(new URL("../", import.meta.url));

function walk(dir: string, base: string): string[] {
  const abs = join(root, dir);
  if (!existsSync(abs)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(abs).sort()) {
    const child = join(abs, entry);
    const rel = `${base}/${entry}`;
    if (statSync(child).isDirectory()) out.push(...walk(`${dir}/${entry}`, rel));
    else if (entry.endsWith(".md")) out.push(rel);
  }
  return out;
}

const files: Record<string, string> = {};
for (const rel of ["PROCESS.md", ...walk("playbooks", "playbooks"), ...walk("agents", "agents")]) {
  const abs = join(root, rel);
  if (existsSync(abs)) files[rel] = readFileSync(abs, "utf8");
}

const registryPath = join(root, "ledger", "rules.jsonl");
const registry: RuleRegistryEntry[] = existsSync(registryPath)
  ? readFileSync(registryPath, "utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as RuleRegistryEntry)
  : [];
const budgets = JSON.parse(readFileSync(join(root, "kernel", "instruction-budgets.json"), "utf8")) as InstructionBudgets;

const result = lintInstructions({ files, registry, budgets });

if (process.argv.includes("--json")) {
  console.log(JSON.stringify(result, null, 2));
} else {
  console.log(
    `instructions: ${result.rules.length} rules, ~${result.totalTokens} tokens (budget ${budgets.totalTokens})`,
  );
  for (const finding of result.findings) {
    console.error(`ERROR [${finding.code}] ${finding.ruleId ? `${finding.ruleId}: ` : ""}${finding.message}`);
  }
  if (result.findings.length === 0) console.log("instruction lint: OK");
}
process.exit(result.findings.length === 0 ? 0 : 1);
