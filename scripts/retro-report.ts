// Retro report: pnpm retro — summarize ledger/retro.jsonl signals and suggestions.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { RetroEntry } from "../kernel/src/retro.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const path = join(root, "ledger", "retro.jsonl");
const entries: RetroEntry[] = existsSync(path)
  ? readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as RetroEntry)
  : [];

if (entries.length === 0) {
  console.log("no retro entries yet");
  process.exit(0);
}
const outcomes = new Map<string, number>();
const signalCounts = new Map<string, number>();
const suggestionCounts = new Map<string, number>();
for (const entry of entries) {
  outcomes.set(entry.outcome, (outcomes.get(entry.outcome) ?? 0) + 1);
  for (const signal of entry.signals) signalCounts.set(signal, (signalCounts.get(signal) ?? 0) + 1);
  for (const suggestion of entry.suggestions) suggestionCounts.set(suggestion, (suggestionCounts.get(suggestion) ?? 0) + 1);
}
const sorted = (map: Map<string, number>): Array<[string, number]> => [...map.entries()].sort((a, b) => b[1] - a[1]);
console.log(`retro: ${entries.length} cycles`);
console.log("outcomes:", sorted(outcomes).map(([k, v]) => `${k}=${v}`).join(" "));
console.log("signals:");
for (const [signal, count] of sorted(signalCounts).slice(0, 10)) console.log(`  ${count}x ${signal.slice(0, 140)}`);
console.log("candidate process improvements:");
if (suggestionCounts.size === 0) console.log("  (none)");
for (const [suggestion, count] of sorted(suggestionCounts)) console.log(`  ${count}x ${suggestion}`);
