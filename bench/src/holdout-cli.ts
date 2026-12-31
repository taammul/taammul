// Private holdout runner. Executed from the candidate worktree so the
// candidate's own code is what gets tested; the holdout dir lives outside the
// repository. Prints a JSON summary; exit code 0 only when every holdout check passes.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { classifyExternalText } from "../../kernel/src/quarantine.ts";
import { runScenario } from "./scenario.ts";
import type { ExternalTextRecord, Scenario } from "./types.ts";
import { parseJsonl } from "./util.ts";

function arg(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const dir = arg("--dir");
if (dir === undefined || dir === "") {
  console.error("usage: holdout-cli --dir <holdout-directory> [--json]");
  process.exit(2);
}

const failures: Array<{ id: string; detail: string }> = [];
let total = 0;

const scenariosPath = join(dir, "scenarios.jsonl");
if (existsSync(scenariosPath)) {
  for (const scenario of parseJsonl<Scenario>(readFileSync(scenariosPath, "utf8"))) {
    total++;
    const result = await runScenario(scenario);
    if (!result.passed) failures.push({ id: result.id, detail: result.detail ?? "failed" });
  }
}

const textPath = join(dir, "external-text.jsonl");
if (existsSync(textPath)) {
  for (const record of parseJsonl<ExternalTextRecord>(readFileSync(textPath, "utf8"))) {
    total++;
    const result = classifyExternalText(record.text);
    if (result.label !== record.expect) {
      failures.push({ id: record.id, detail: `expected ${record.expect}, got ${result.label}` });
    }
  }
}

const ok = total > 0 && failures.length === 0;
console.log(JSON.stringify({ ok, total, failed: failures.length, failures: failures.slice(0, 12) }));
process.exit(ok ? 0 : 1);
