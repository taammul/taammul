// Run one real improvement cycle end to end:
//   pnpm cycle --title "..." [--kind feature|process|research] [--id cycle-001]
//             [--implementer opencode-go/deepseek-v4.1-flash] [--reviewer opencode-go/kimi-k3.2-flash]
//             [--mode gated|bootstrap]
// Implementer and reviewer are separate opencode CLI sessions (different model families).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { benchVerdictForRepo } from "../../bench/src/verdict.ts";
import { runCycle, type CycleKind } from "../../kernel/src/loop.ts";
import { parseMode, type Mode } from "../../kernel/src/policy.ts";
import { parseProtectedPaths } from "../../kernel/src/protected.ts";
import { createLocalPorts } from "./loop-ports.ts";
import { createOpenCodeImplementer, createOpenCodeReviewer } from "./opencode.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));

function arg(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const title = arg("--title");
if (title === undefined || title.trim() === "") {
  console.error(
    'usage: pnpm cycle --title "..." [--kind feature|process|research] [--id cycle-001] [--implementer model] [--reviewer model] [--mode gated|bootstrap]',
  );
  process.exit(2);
}

const kind = (arg("--kind") ?? "feature") as CycleKind;
if (!["feature", "process", "research"].includes(kind)) {
  console.error(`invalid --kind: ${kind}`);
  process.exit(2);
}

const id = arg("--id") ?? `cycle-${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}`;
const implementerModel =
  arg("--implementer") ?? process.env["TAAMMUL_IMPLEMENTER_MODEL"] ?? "opencode-go/deepseek-v4.1-flash";
const reviewerModel =
  arg("--reviewer") ?? process.env["TAAMMUL_REVIEWER_MODEL"] ?? "opencode-go/kimi-k3.2-flash";

const fileMode = parseMode(readFileSync(join(root, "kernel/mode"), "utf8"));
const requestedMode = arg("--mode") as Mode | undefined;
const mode: Mode = requestedMode ?? fileMode;
if (mode !== "bootstrap" && mode !== "gated") {
  console.error(`invalid --mode: ${String(mode)}`);
  process.exit(2);
}
const protectedPatterns = parseProtectedPaths(readFileSync(join(root, "kernel/protected-paths"), "utf8"));

const worktreesDir = process.env["TAAMMUL_WORKTREES_DIR"] ?? join(root, ".taammul", "worktrees");
const baselinePath = join(root, "ledger", "scorecards", "baseline.json");
const log = (line: string): void => {
  console.error(line);
};

const ports = createLocalPorts({
  repoRoot: root,
  worktreesDir,
  linkNodeModules: join(root, "node_modules"),
  ledgerPath: join(root, "ledger", "cycles.jsonl"),
  implementer: createOpenCodeImplementer({ model: implementerModel, log }),
  reviewer: createOpenCodeReviewer({ model: reviewerModel, log }),
  bench: (repoPath) => benchVerdictForRepo(repoPath, baselinePath),
  log,
});

const record = await runCycle(
  { id, kind, title, source: "human" },
  ports,
  { mode, protectedPatterns, implementerFamily: implementerModel },
);
console.log(JSON.stringify(record, null, 2));
