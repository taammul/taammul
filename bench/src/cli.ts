// Ikhtibar CLI: pnpm bench [--no-write] [--baseline] [--compare <scorecard.json>] [--json]

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { compareScorecards } from "./compare.ts";
import { instructionRevision } from "./revision.ts";
import { runBench } from "./runner.ts";
import { LAYER_IDS, type Scorecard } from "./types.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));

function gitCommit(): string | null {
  try {
    return execFileSync("git", ["-C", root, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

function printSummary(card: Scorecard): void {
  console.log(`Ikhtibar ${card.benchVersion} — ${card.ok ? "PASS" : "FAIL"} (${card.durationMs}ms)`);
  for (const layer of LAYER_IDS) {
    const l = card.layers[layer];
    const skipped = l.skipped > 0 ? `, ${l.skipped} skipped` : "";
    console.log(
      `  ${layer}: ${l.passed}/${l.total - l.skipped} passed${skipped}, ${l.failed} failed (${l.durationMs}ms)`,
    );
    for (const check of l.checks) {
      if (!check.passed) console.log(`    FAIL ${check.id}: ${check.detail ?? ""}`);
    }
  }
  console.log(
    `  meta: commit=${card.commit ?? "none"} instruction=${card.instructionRev ?? "none"} model=${card.modelSnapshot ?? "none"}`,
  );
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const has = (flag: string): boolean => args.includes(flag);
  const valueOf = (flag: string): string | undefined => {
    const index = args.indexOf(flag);
    return index >= 0 ? args[index + 1] : undefined;
  };

  const live = has("--live");
  const liveModel =
    valueOf("--live-model") ?? process.env["TAAMMUL_LIVE_MODEL"] ?? "opencode-go/deepseek-v4.1-flash";
  const card = await runBench({
    repoRoot: root,
    meta: {
      commit: gitCommit(),
      instructionRev: instructionRevision(root),
      modelSnapshot: live ? liveModel : (process.env["TAAMMUL_MODEL_SNAPSHOT"] ?? "scripted-only"),
    },
    ...(live ? { live: { model: liveModel } } : {}),
  });

  if (has("--json")) {
    console.log(JSON.stringify(card, null, 2));
  } else {
    printSummary(card);
  }

  if (!has("--no-write")) {
    const dir = join(root, "ledger/scorecards");
    mkdirSync(dir, { recursive: true });
    const stamp = card.startedAt.replace(/[:.]/g, "-");
    const file = join(dir, `${stamp}-${card.commit ?? "nogit"}-${card.instructionRev ?? "noinstr"}.json`);
    writeFileSync(file, JSON.stringify(card, null, 2) + "\n");
    console.log(`scorecard: ${file}`);
    if (has("--baseline")) {
      writeFileSync(join(dir, "baseline.json"), JSON.stringify(card, null, 2) + "\n");
      console.log("baseline: ledger/scorecards/baseline.json");
    }
  }

  let exitCode = card.ok ? 0 : 1;
  const comparePath = valueOf("--compare");
  if (comparePath) {
    const baseline = JSON.parse(readFileSync(comparePath, "utf8")) as Scorecard;
    const regressions = compareScorecards(baseline, card);
    if (regressions.length > 0) {
      console.error("regressions vs baseline:");
      for (const r of regressions) console.error(`  [${r.layer}] ${r.checkId}: ${r.reason}`);
      exitCode = 1;
    } else {
      console.log(`no regressions vs ${comparePath}`);
    }
  }
  process.exit(exitCode);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
