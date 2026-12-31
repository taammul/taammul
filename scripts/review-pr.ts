// Independent PR reviewer: pnpm review <pr-number> [--reviewer <model>]
// Fetches the PR diff, runs a fresh read-only reviewer session (different model
// family from the author), posts an APPROVE / REQUEST_CHANGES review and records
// it in ledger/reviews.jsonl.
//
// Uses ~/.taammul/reviewer.json (second GitHub App "Taammul Reviewer") when present,
// else falls back to the operator app (works for PRs not authored by that app).

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { GitHubAppClient, loadGitHubAppConfig, type GitHubAppConfig } from "../core/src/github-app.ts";
import { deleteOpenCodeSession, parseReviewVerdict, runOpenCode } from "../core/src/opencode.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
const prArg = args.find((arg) => /^[0-9]+$/.test(arg));
const valueOf = (flag: string): string | undefined => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
};
if (prArg === undefined) {
  console.error("usage: pnpm review <pr-number> [--reviewer <model>]");
  process.exit(2);
}
const prNumber = Number(prArg);
const reviewerModel = valueOf("--reviewer") ?? process.env["TAAMMUL_REVIEWER_MODEL"] ?? "opencode-go/kimi-k3.2-flash";

function loadConfig(): { config: GitHubAppConfig; kind: "reviewer" | "operator"; path: string } | null {
  const reviewerPath = join(process.env["HOME"] ?? "", ".taammul", "reviewer.json");
  if (existsSync(reviewerPath)) {
    const cfg = loadGitHubAppConfig(reviewerPath);
    if (cfg !== null) return { config: cfg, kind: "reviewer", path: reviewerPath };
  }
  const operator = loadGitHubAppConfig();
  return operator === null ? null : { config: operator, kind: "operator", path: "~/.taammul/github.json" };
}

interface PrView {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  user: { login: string };
  head: { sha: string; ref: string };
  base: { sha: string; ref: string };
}

interface PrFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
}

async function main(): Promise<void> {
  const loaded = loadConfig();
  if (loaded === null) {
    console.error("no GitHub App config found (~/.taammul/reviewer.json or ~/.taammul/github.json)");
    process.exit(2);
  }
  const { config, kind } = loaded;
  const client = new GitHubAppClient(config);
  const pr = await client.request<PrView>("GET", `/repos/${config.owner}/${config.repo}/pulls/${prNumber}`);
  const files = await client.request<PrFile[]>(
    "GET",
    `/repos/${config.owner}/${config.repo}/pulls/${prNumber}/files?per_page=100`,
  );
  const diffLines: string[] = [];
  let budget = 60_000;
  for (const file of files) {
    const header = `--- ${file.status} ${file.filename} (+${file.additions}/-${file.deletions})`;
    const patch = file.patch ?? "(binary or too large; no patch)";
    const chunk = `${header}\n${patch}`;
    if (chunk.length > budget) {
      diffLines.push(`${header}\n(patch omitted: diff budget exhausted)`);
      budget = 0;
    } else {
      diffLines.push(chunk);
      budget -= chunk.length;
    }
  }
  const prompt = [
    "You are the independent read-only reviewer for a Taammul pull request.",
    "You did not write this change. Be skeptical and cite rules (CONSTITUTION.md, SPEC.md, PROCESS.md) for findings.",
    "Traces of the change:",
    `PR #${pr.number}: ${pr.title}`,
    `Author: ${pr.user.login} | head ${pr.head.sha.slice(0, 12)} -> base ${pr.base.ref}`,
    "",
    "PR description:",
    (pr.body ?? "(empty)").slice(0, 4000),
    "",
    "Changed files and diff:",
    diffLines.join("\n\n").slice(0, 60_000),
    "",
    "Check: correctness and regressions; tests/bench evidence; constitution/spec violations; security (trust boundaries, protected paths, injection); whether gate evidence is genuine.",
    "End with a standalone line `FINAL_VERDICT: SHIP` or `FINAL_VERDICT: FIX`, preceded by numbered findings if any.",
  ].join("\n");

  const result = await runOpenCode({
    cwd: root,
    prompt,
    model: reviewerModel,
    agent: "plan",
    auto: false,
    title: `taammul review PR #${prNumber}`,
    timeoutMs: 600_000,
  });
  if (result.sessionId !== null) await deleteOpenCodeSession(result.sessionId);
  const parsed = parseReviewVerdict(result.text);
  const findings = parsed.findings ?? [];
  const verdictLabel = parsed.verdict === "ship" ? "SHIP" : "FIX";
  const decisionCard = [
    "## Independent reviewer agent",
    "",
    `**Verdict: ${verdictLabel}** — reviewer model \`${reviewerModel}\`, identity \`${kind} app ${config.appId}\`, head \`${pr.head.sha.slice(0, 12)}\``,
    "",
    "### Decision card",
    `- What changed: ${files.length} file(s) — ${files.slice(0, 8).map((f) => "`" + f.filename + "`").join(", ")}${files.length > 8 ? ", …" : ""}`,
    `- Description: ${pr.title}`,
    `- Evidence to verify: CI \`verify\`, bench vs baseline, new-case check, holdout (see PR body/checks).`,
    `- Reviewer verdict: **${verdictLabel}**`,
    "",
    ...(findings.length > 0
      ? ["### Findings", ...findings.slice(0, 15).map((line) => `- ${line.slice(0, 500)}`)]
      : ["### Findings", "- None."]),
    "",
    `Reviewer text (truncated): ${result.text.trim().slice(0, 1500) || "(empty)"}`,
  ].join("\n");

  let reviewId: number | null = null;
  let posted = false;
  let postError: string | null = null;
  try {
    const review = await client.request<{ id: number; state: string }>(
      "POST",
      `/repos/${config.owner}/${config.repo}/pulls/${prNumber}/reviews`,
      {
        body: decisionCard,
        event: parsed.verdict === "ship" ? "APPROVE" : "REQUEST_CHANGES",
        commit_id: pr.head.sha,
      },
    );
    reviewId = review.id;
    posted = true;
  } catch (err) {
    postError = err instanceof Error ? err.message : String(err);
  }

  const entry = {
    ts: new Date().toISOString(),
    pr: prNumber,
    headSha: pr.head.sha,
    author: pr.user.login,
    reviewerModel,
    identity: `${kind}:${config.appId}`,
    verdict: parsed.verdict,
    findings,
    reviewId,
    posted,
    postError,
  };
  const ledgerPath = join(root, "ledger", "reviews.jsonl");
  mkdirSync(dirname(ledgerPath), { recursive: true });
  appendFileSync(ledgerPath, JSON.stringify(entry) + "\n");

  if (!posted) {
    console.error(`could not post review as ${kind} app: ${postError}`);
    if (kind === "operator") {
      console.error("If this PR was authored by the operator app, create the reviewer app (~/.taammul/reviewer.json, ~/.taammul/secrets/reviewer.pem) and re-run.");
    }
    process.exit(1);
  }
  console.log(`PR #${prNumber}: ${verdictLabel} posted as ${kind} app (review ${reviewId}, model ${reviewerModel})`);
  process.exit(parsed.verdict === "ship" ? 0 : 1);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
