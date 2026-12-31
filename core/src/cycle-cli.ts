// Run one real improvement cycle end to end:
//   pnpm cycle --title "..." [--kind feature|process|research] [--id cycle-001]
//             [--implementer opencode-go/deepseek-v4.1-flash] [--reviewer opencode-go/kimi-k3.2-flash]
//             [--mode gated|bootstrap] [--operator-session ses_...]
// Implementer and reviewer are separate opencode CLI sessions (different model families).
// Sessions are archived on creation, usage (incl. cache hit rate) is recorded in
// ledger/usage.jsonl, and scripted sessions are deleted afterwards.

import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { benchVerdictForRepo } from "../../bench/src/verdict.ts";
import { runCycle, type CycleKind } from "../../kernel/src/loop.ts";
import { buildRetro } from "../../kernel/src/retro.ts";
import { parseMode, type Mode } from "../../kernel/src/policy.ts";
import { parseProtectedPaths, parseRootPaths } from "../../kernel/src/protected.ts";
import { makeRoleUsage, type RoleUsage } from "../../kernel/src/usage.ts";
import { GitHubAppClient, loadGitHubAppConfig } from "./github-app.ts";
import { createLocalPorts } from "./loop-ports.ts";
import { GitHubPrFlow } from "./pr-flow.ts";
import { recordReviewResult, reviewPullRequest, type ReviewPullRequestResult } from "./pr-review.ts";
import {
  createOpenCodeImplementer,
  createOpenCodeReviewer,
  deleteOpenCodeSession,
  readOpenCodeSessionUsage,
} from "./opencode.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));

function arg(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const title = arg("--title");
if (title === undefined || title.trim() === "") {
  console.error(
    'usage: pnpm cycle --title "..." [--kind feature|process|research] [--id cycle-001] [--implementer model] [--reviewer model] [--mode gated|bootstrap] [--operator-session ses_...]',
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
const rootPatterns = parseRootPaths(readFileSync(join(root, "kernel/root-of-trust-paths"), "utf8"));

const worktreesDir = process.env["TAAMMUL_WORKTREES_DIR"] ?? join(root, ".taammul", "worktrees");
const baselinePath = join(root, "ledger", "scorecards", "baseline.json");
const log = (line: string): void => {
  console.error(line);
};

// Operator usage snapshot (the OpenCode session driving this cycle), if known.
const operatorSessionId =
  arg("--operator-session") ?? process.env["TAAMMUL_OPERATOR_SESSION"] ?? process.env["OPENCODE_SESSION_ID"];
let operatorUsage: RoleUsage | undefined;
if (operatorSessionId !== undefined && operatorSessionId.trim() !== "") {
  const snapshot = await readOpenCodeSessionUsage(operatorSessionId);
  if (snapshot !== null) {
    operatorUsage = makeRoleUsage("operator", {
      model: snapshot.model,
      sessionId: snapshot.sessionId !== "" ? snapshot.sessionId : operatorSessionId,
      inputTokens: snapshot.inputTokens,
      cacheReadTokens: snapshot.cacheReadTokens,
      cacheWriteTokens: snapshot.cacheWriteTokens,
      outputTokens: snapshot.outputTokens,
      toolCalls: snapshot.toolCalls,
      costUnits: snapshot.costUnits,
    });
  } else {
    log(`[operator] session usage export failed for ${operatorSessionId}; operator role omitted`);
  }
}

// GitHub App PR flow (optional): configured in ~/.taammul/github.json, key in
// ~/.taammul/secrets/app.pem. When present, merges/escalations go through PRs.
const githubConfig = loadGitHubAppConfig();
const pendingReviews: ReviewPullRequestResult[] = [];
const prFlow =
  githubConfig === null
    ? undefined
    : new GitHubPrFlow({
        client: new GitHubAppClient(githubConfig),
        log,
        reviewPr: async (pr) => {
          const result = await reviewPullRequest({
            prNumber: pr.number,
            root,
            reviewerModel,
            requireReviewerApp: true,
            recordLedger: false,
            log,
          });
          pendingReviews.push(result);
          return {
            verdict: result.verdict === "ship" ? "ship" : "fix",
            ...(result.findings.length > 0 ? { detail: result.findings.slice(0, 3).join("; ") } : {}),
          };
        },
      });
if (githubConfig !== null) {
  log(`[github] PR flow enabled via app ${githubConfig.appId} (${githubConfig.owner}/${githubConfig.repo})`);
} else {
  log("[github] no ~/.taammul/github.json config; local merge mode");
}

const ports = createLocalPorts({
  repoRoot: root,
  worktreesDir,
  linkNodeModules: join(root, "node_modules"),
  ledgerPath: join(root, "ledger", "cycles.jsonl"),
  implementer: createOpenCodeImplementer({ model: implementerModel, log }),
  reviewer: createOpenCodeReviewer({ model: reviewerModel, log }),
  ...(prFlow !== undefined ? { prFlow } : {}),
  implementerModel,
  bench: (repoPath, candidate) => {
    if (candidate.baseSha === undefined || candidate.baseSha === "") {
      return Promise.reject(new Error("candidate is missing trusted baseSha"));
    }
    return benchVerdictForRepo(repoPath, baselinePath, { baseSha: candidate.baseSha });
  },
  log,
});

const record = await runCycle(
  { id, kind, title, source: "human" },
  ports,
  {
    mode,
    protectedPatterns,
    rootPatterns,
    implementerFamily: implementerModel,
    ...(operatorUsage !== undefined ? { operatorUsage } : {}),
  },
);

// Independent PR review records (written after the PR flow has merged/synced).
for (const result of pendingReviews) recordReviewResult(root, result);

// Usage ledger: one JSONL record per cycle with per-role token + cache counters.
const usageLedger = join(root, "ledger", "usage.jsonl");
mkdirSync(dirname(usageLedger), { recursive: true });
appendFileSync(
  usageLedger,
  JSON.stringify({
    ts: record.endedAt,
    cycleId: record.cycleId,
    outcome: record.outcome,
    usage: record.usage,
  }) + "\n",
);

// Retro step: record signals + candidate process improvements for this cycle.
const retroLedger = join(root, "ledger", "retro.jsonl");
mkdirSync(dirname(retroLedger), { recursive: true });
const retro = buildRetro(record);
appendFileSync(retroLedger, JSON.stringify(retro) + "\n");

// Usage is safely in the ledger; now delete the scripted sessions. (Failures and
// timeouts without a record are already cleaned up by runOpenCode.)
for (const entry of record.usage) {
  if (entry.role !== "implementer" && entry.role !== "reviewer") continue;
  if (entry.sessionId === null || entry.sessionId === "") continue;
  const deleted = await deleteOpenCodeSession(entry.sessionId);
  log(`[cycle ${record.cycleId}] session ${entry.sessionId} (${entry.role}) ${deleted ? "deleted" : "delete failed"}`);
}

console.log(JSON.stringify(record, null, 2));
