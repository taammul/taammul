// Local loop ports: real worktree isolation, verification command, bench and
// reviewer hooks, local merge, and the append-only cycle ledger.

import { execFile } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type {
  BenchVerdict,
  Candidate,
  CycleRecord,
  CycleSpec,
  LoopPorts,
  ReviewVerdict,
} from "../../kernel/src/loop.ts";
import { git, WorktreeManager, type Worktree, type WorktreeAuthor } from "./git.ts";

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

export interface ImplementationEvidence {
  implementerFamily: string;
  /** A case that fails before the change and passes after (SPEC B6). */
  newCaseOk: boolean;
  telemetry: boolean;
}

export interface LocalPortsConfig {
  repoRoot: string;
  worktreesDir: string;
  /** Run the coding agent inside the isolated worktree; leave changes uncommitted. */
  implementer: (worktreePath: string, spec: CycleSpec) => Promise<ImplementationEvidence>;
  /** Defaults to `pnpm verify` in the worktree. */
  verify?: (worktreePath: string, candidate: Candidate) => Promise<CommandResult>;
  bench: (worktreePath: string, candidate: Candidate) => Promise<BenchVerdict>;
  /** Independent reviewer; must not share the implementer's model family. */
  reviewer: (worktreePath: string, candidate: Candidate) => Promise<ReviewVerdict>;
  author?: WorktreeAuthor;
  /** Push the repo's current branch after a local merge. Default false. */
  push?: boolean;
  /** JSONL ledger for cycle records. Default: <repoRoot>/ledger/cycles.jsonl */
  ledgerPath?: string;
  /** Keep an escalated worktree (and branch) for human review. Default true. */
  keepEscalatedWorktree?: boolean;
  log?: (line: string) => void;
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

  const cleanup = async (deleteBranch: boolean): Promise<void> => {
    if (!worktree) return;
    const wt = worktree;
    worktree = null;
    await manager.remove(wt, { deleteBranch });
  };

  return {
    async implement(spec: CycleSpec): Promise<Candidate> {
      worktree = await manager.create(spec.id);
      try {
        const evidence = await config.implementer(worktree.path, spec);
        await manager.commitAll(worktree, `taammul: ${spec.title} (${spec.id})`);
        const files = await manager.changedFiles(worktree);
        return {
          id: spec.id,
          title: spec.title,
          kind: spec.kind,
          files,
          newCaseOk: evidence.newCaseOk,
          telemetry: evidence.telemetry,
          implementerFamily: evidence.implementerFamily,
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

    async merge(candidate: Candidate, decision): Promise<void> {
      if (!worktree) throw new Error("no active worktree");
      await manager.merge(worktree, `taammul: merge cycle ${candidate.id}`);
      if (config.push) await git(config.repoRoot, ["push", "origin", "HEAD"]);
      await cleanup(true);
    },

    async halt(spec: CycleSpec, _candidate, outcome, reasons): Promise<void> {
      log(`[cycle ${spec.id}] ${outcome}: ${reasons.join("; ")}`);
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
