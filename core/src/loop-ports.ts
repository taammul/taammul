// Local loop ports: real worktree isolation, verification command, bench and
// reviewer hooks, local merge with post-merge ratchet + revert, cycle ledger.
// Model identity (implementerFamily) is trusted configuration, not implementer output.

import { execFile } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type {
  BenchVerdict,
  Candidate,
  CycleRecord,
  CycleSpec,
  LoopPorts,
  RatchetResult,
  ReviewVerdict,
} from "../../kernel/src/loop.ts";
import type { RoleUsage } from "../../kernel/src/usage.ts";
import { git, WorktreeManager, type Worktree, type WorktreeAuthor } from "./git.ts";
import type { GitHubPrFlow } from "./pr-flow.ts";

const execFileAsync = promisify(execFile);
const OUTPUT_TAIL = 2000;

export interface CommandResult {
  ok: boolean;
  output: string;
}

export async function runCommand(
  cwd: string,
  command: string,
  args: readonly string[] = [],
): Promise<CommandResult> {
  try {
    const { stdout, stderr } = await execFileAsync(command, [...args], {
      cwd,
      maxBuffer: 32 * 1024 * 1024,
    });
    return { ok: true, output: `${String(stdout)}${String(stderr)}`.trim() };
  } catch (err) {
    const e = err as { stdout?: string | Buffer; stderr?: string | Buffer; message?: string };
    const output = `${String(e.stdout ?? "")}${String(e.stderr ?? "")}`.trim();
    return { ok: false, output: (output || e.message || "command failed").slice(-OUTPUT_TAIL * 4) };
  }
}

export interface LocalPortsConfig {
  repoRoot: string;
  worktreesDir: string;
  /** Run the coding agent inside the isolated worktree; leave changes uncommitted. */
  implementer: (worktreePath: string, spec: CycleSpec) => Promise<{ usage?: RoleUsage } | void>;
  /** Symlink this node_modules directory into each worktree (worktrees have no deps installed). */
  linkNodeModules?: string;
  /** Defaults to `pnpm verify` in the worktree. */
  verify?: (worktreePath: string, candidate: Candidate) => Promise<CommandResult>;
  /** Runs the bench on the given repo path (worktree pre-merge, repo root post-merge). */
  bench: (repoPath: string, candidate: Candidate) => Promise<BenchVerdict>;
  /** Independent reviewer; must not share the implementer's model family. */
  reviewer: (worktreePath: string, candidate: Candidate) => Promise<ReviewVerdict>;
  author?: WorktreeAuthor;
  /** Push the repo's current branch after a merge or revert. Default false. */
  push?: boolean;
  /** JSONL ledger for cycle records. Default: <repoRoot>/ledger/cycles.jsonl */
  ledgerPath?: string;
  /** Keep an escalated worktree (and branch) for human review. Default true. */
  keepEscalatedWorktree?: boolean;
  /** When set, merges/escalations/reverts go through PRs using the GitHub App bot. */
  prFlow?: GitHubPrFlow;
  /** Implementer model recorded in PR bodies (K5.1 family check by the PR reviewer). */
  implementerModel?: string;
  log?: (line: string) => void;
}

function verdictFailures(v: BenchVerdict): string[] {
  const out: string[] = [];
  if (!v.contractOk) out.push("contract");
  if (!v.deterministicOk) out.push("deterministic");
  if (!v.manipulationOk) out.push("manipulation");
  if (v.liveRegression) out.push("live");
  if (v.perfRegression) out.push("perf");
  return out;
}

/**
 * One instance handles one cycle at a time (sequential reuse is fine).
 * Worktrees live outside the repo current branch; `gated` rules are enforced
 * by the kernel decision, not by this adapter.
 */
export function createLocalPorts(config: LocalPortsConfig): LoopPorts {
  const manager = new WorktreeManager({
    repoRoot: config.repoRoot,
    worktreesDir: config.worktreesDir,
    ...(config.author ? { author: config.author } : {}),
  });
  const ledgerPath = config.ledgerPath ?? join(config.repoRoot, "ledger/cycles.jsonl");
  const log = config.log ?? (() => {});
  let worktree: Worktree | null = null;
  let lastMergeSha: string | null = null;

  const cleanup = async (deleteBranch: boolean): Promise<void> => {
    if (!worktree) return;
    const wt = worktree;
    worktree = null;
    await manager.remove(wt, { deleteBranch });
  };

  return {
    async implement(spec: CycleSpec): Promise<Candidate> {
      lastMergeSha = null;
      worktree = await manager.create(spec.id);
      try {
        if (config.linkNodeModules !== undefined) {
          try {
            await symlink(config.linkNodeModules, join(worktree.path, "node_modules"));
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
          }
        }
        const outcome = await config.implementer(worktree.path, spec);
        await manager.commitAll(worktree, `taammul: ${spec.title} (${spec.id})`);
        const files = await manager.changedFiles(worktree);
        const addedFiles = await manager.addedFiles(worktree);
        const usage = outcome !== undefined && outcome !== null ? outcome.usage : undefined;
        return {
          id: spec.id,
          title: spec.title,
          kind: spec.kind,
          files,
          addedFiles: addedFiles.filter((file) => files.includes(file)),
          baseSha: worktree.baseSha,
          ...(usage !== undefined ? { usage } : {}),
        };
      } catch (err) {
        await cleanup(true).catch(() => {});
        throw err;
      }
    },

    async verify(candidate: Candidate) {
      if (!worktree) throw new Error("no active worktree");
      const result = config.verify
        ? await config.verify(worktree.path, candidate)
        : await runCommand(worktree.path, "pnpm", ["verify"]);
      return result.ok ? { ok: true } : { ok: false, detail: result.output.slice(-OUTPUT_TAIL) };
    },

    async bench(candidate: Candidate): Promise<BenchVerdict> {
      if (!worktree) throw new Error("no active worktree");
      return config.bench(worktree.path, candidate);
    },

    async review(candidate: Candidate): Promise<ReviewVerdict> {
      if (!worktree) throw new Error("no active worktree");
      return config.reviewer(worktree.path, candidate);
    },

    async merge(candidate: Candidate): Promise<void> {
      if (!worktree) throw new Error("no active worktree");
      if (config.prFlow !== undefined) {
        const result = await config.prFlow.mergeViaPullRequest(
          worktree.path,
          config.repoRoot,
          worktree.branch,
          `taammul: ${candidate.title} (${candidate.id})`,
          `Cycle: ${candidate.id}\nImplementer model: ${config.implementerModel ?? ""}\n\nChanged files: ${candidate.files.join(", ") || "(none)"}\n\nMerged via the GitHub App bot after verify, bench, review, new-case and holdout checks.`,
        );
        lastMergeSha = result.mergeSha;
        log(`[cycle ${candidate.id}] merged PR #${result.prNumber}: ${result.prUrl}`);
        await cleanup(true);
        return;
      }
      lastMergeSha = await manager.merge(worktree, `taammul: merge cycle ${candidate.id}`);
      await cleanup(true);
    },

    /** Post-merge ratchet: re-run the bench on the merged repo, then push if green. */
    async ratchet(candidate: Candidate): Promise<RatchetResult> {
      const verdict = await config.bench(config.repoRoot, candidate);
      const failures = verdictFailures(verdict);
      if (failures.length > 0) {
        return { ok: false, detail: `post-merge bench regression: ${failures.join(", ")}` };
      }
      if (config.prFlow === undefined && config.push) await git(config.repoRoot, ["push", "origin", "HEAD"]);
      return { ok: true };
    },

    async revert(candidate: Candidate, reasons: readonly string[]): Promise<void> {
      if (!lastMergeSha) throw new Error("no merge commit to revert");
      if (config.prFlow !== undefined) {
        const result = await config.prFlow.revertViaPullRequest(
          config.repoRoot,
          lastMergeSha,
          `taammul: revert cycle ${candidate.id}`,
          `Post-merge ratchet failed for cycle ${candidate.id}:\nImplementer model: ${config.implementerModel ?? ""}\n- ${reasons.join("\n- ")}`,
        );
        lastMergeSha = null;
        log(`[cycle ${candidate.id}] reverted via PR #${result.prNumber}: ${result.prUrl}`);
        return;
      }
      await manager.revert(lastMergeSha);
      lastMergeSha = null;
      if (config.push) await git(config.repoRoot, ["push", "origin", "HEAD"]);
    },

    async halt(spec: CycleSpec, candidate, outcome, reasons): Promise<void> {
      log(`[cycle ${spec.id}] ${outcome}: ${reasons.join("; ")}`);
      if (outcome === "escalated" && config.prFlow !== undefined && worktree !== null && candidate !== null) {
        try {
          const pr = await config.prFlow.openForReview(
            worktree.path,
            worktree.branch,
            `taammul: ${spec.title} (${spec.id})`,
            `Cycle: ${spec.id} (escalated to human)\nImplementer model: ${config.implementerModel ?? ""}\n\nReasons:\n- ${reasons.join("\n- ")}\n\nChanged files: ${candidate.files.join(", ") || "(none)"}`,
          );
          log(`[cycle ${spec.id}] PR #${pr.number} opened for human review: ${pr.htmlUrl}`);
          await cleanup(true);
          return;
        } catch (err) {
          log(`[cycle ${spec.id}] PR open failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (outcome === "escalated" && (config.keepEscalatedWorktree ?? true)) {
        log(`[cycle ${spec.id}] worktree kept for human review: ${worktree?.path ?? "(none)"}`);
        return;
      }
      await cleanup(true).catch(() => {});
    },

    ledger(record: CycleRecord): void {
      mkdirSync(dirname(ledgerPath), { recursive: true });
      appendFileSync(ledgerPath, JSON.stringify(record) + "\n");
      log(
        `[cycle ${record.cycleId}] ${record.outcome}${record.reasons.length > 0 ? `: ${record.reasons.join("; ")}` : ""}`,
      );
    },
  };
}
