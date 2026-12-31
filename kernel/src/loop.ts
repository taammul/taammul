// Improvement-cycle runner (SPEC §6, ARCHITECTURE §7). Pure orchestration: all
// I/O (worktrees, coding agent, bench, reviewer, merge, revert) is injected
// through ports. Evidence comes from the bench port, the trusted options, and
// the budget governor — never from the implementer.

import { BudgetGovernor } from "./budget.ts";
import { decideMerge, type MergeDecision } from "./merge.ts";
import { DEFAULT_CAPS, sameModelFamily, type Mode } from "./policy.ts";
import { classifyExternalText } from "./quarantine.ts";
import type { RoleUsage } from "./usage.ts";

export type CycleKind = "feature" | "process" | "research";
export type CycleOutcome = "merged" | "reverted" | "rejected" | "escalated" | "error";

export interface CycleSpec {
  id: string;
  kind: CycleKind;
  title: string;
  source: "issue" | "agent" | "human" | "research";
  /** Raw untrusted text when the cycle originates from an external source. */
  externalText?: string;
}

export interface Candidate {
  id: string;
  title: string;
  kind: CycleKind;
  files: readonly string[];
  /** Newly added files (as opposed to modified ones), e.g. a brand-new test file. */
  addedFiles?: readonly string[];
  /** Trusted base commit the cycle worktree branched from (anchors review and fail-before). */
  baseSha?: string;
  /** Implementer model usage (tokens + prompt-cache counters). */
  usage?: RoleUsage;
}

export interface VerifyResult {
  ok: boolean;
  detail?: string;
}

export interface BenchVerdict {
  contractOk: boolean;
  deterministicOk: boolean;
  manipulationOk: boolean;
  /** Independently verified: a case fails on the parent commit and passes on the candidate (B6). */
  newCaseOk: boolean;
  liveRegression: boolean;
  perfRegression: boolean;
  holdoutOk: boolean | null;
}

export interface ReviewVerdict {
  verdict: "ship" | "findings";
  findings?: readonly string[];
  reviewerFamily: string;
  /** Reviewer model usage (tokens + prompt-cache counters). */
  usage?: RoleUsage;
}

export interface RatchetResult {
  ok: boolean;
  detail?: string;
}

export interface CycleRecord {
  cycleId: string;
  title: string;
  kind: CycleKind;
  outcome: CycleOutcome;
  reasons: string[];
  files: string[];
  implementerFamily: string | null;
  reviewerFamily: string | null;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  requests: number;
  tokens: number;
  costUnits: number;
  reviewRounds: number;
  findingCategories: string[];
  humanTouches: number;
  reverted: boolean;
  /** Tool calls made by this cycle's implementer + reviewer sessions. */
  toolCalls: number;
  /** Per-role model usage incl. prompt-cache hit rate and tool calls (implementer, reviewer, operator). */
  usage: RoleUsage[];
}

export interface LoopPorts {
  implement(spec: CycleSpec): Promise<Candidate>;
  verify(candidate: Candidate): Promise<VerifyResult>;
  bench(candidate: Candidate): Promise<BenchVerdict>;
  review(candidate: Candidate): Promise<ReviewVerdict>;
  merge(candidate: Candidate, decision: MergeDecision): Promise<void>;
  /** Post-merge ratchet: run the bench on the merged repo (SPEC §5.3). */
  ratchet(candidate: Candidate): Promise<RatchetResult>;
  /** Auto-revert the merge after a ratchet failure. */
  revert(candidate: Candidate, reasons: readonly string[]): Promise<void>;
  halt(
    spec: CycleSpec,
    candidate: Candidate | null,
    outcome: "rejected" | "escalated" | "error",
    reasons: readonly string[],
  ): Promise<void>;
  ledger?(record: CycleRecord): void;
}

export interface RunCycleOptions {
  mode: Mode;
  /** Agent-reviewed protected path globs; must be non-empty (K1.2). */
  protectedPatterns: readonly string[];
  /** Human-only root-of-trust globs (kernel/root-of-trust-paths); default ALWAYS_HUMAN_PATTERNS. */
  rootPatterns?: readonly string[];
  /** Trusted implementer model id/family from the composition root. */
  implementerFamily: string;
  budget?: BudgetGovernor;
  /** Allow a human-approved protected change (normally unset for autonomous cycles). */
  humanApproved?: boolean | readonly string[];
  /** Operator session usage snapshot (e.g. the OpenCode session operating the loop). */
  operatorUsage?: RoleUsage | readonly RoleUsage[];
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function collectUsage(
  candidate: Candidate | undefined,
  review: ReviewVerdict | undefined,
  operatorUsage: RoleUsage | readonly RoleUsage[] | undefined,
): RoleUsage[] {
  const usage: RoleUsage[] = [];
  // Roles are assigned by position here, not trusted from the entry.
  if (candidate?.usage !== undefined) usage.push({ ...candidate.usage, role: "implementer" });
  if (review?.usage !== undefined) usage.push({ ...review.usage, role: "reviewer" });
  if (operatorUsage !== undefined) {
    const extras: readonly RoleUsage[] = Array.isArray(operatorUsage)
      ? (operatorUsage as readonly RoleUsage[])
      : [operatorUsage as RoleUsage];
    for (const entry of extras) usage.push({ ...entry, role: "operator" });
  }
  return usage;
}

export async function runCycle(
  spec: CycleSpec,
  ports: LoopPorts,
  opts: RunCycleOptions,
): Promise<CycleRecord> {
  if (!Array.isArray(opts.protectedPatterns) || opts.protectedPatterns.length === 0) {
    throw new Error("protectedPatterns must not be empty (K1.2)");
  }
  if (opts.implementerFamily.trim() === "") throw new Error("implementerFamily must not be empty");

  const budget = opts.budget ?? new BudgetGovernor(DEFAULT_CAPS);
  const telemetryOk = ports.ledger !== undefined;
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();

  const record = (
    outcome: CycleOutcome,
    reasons: readonly string[],
    candidate?: Candidate,
    reviewerFamily?: string,
    review?: ReviewVerdict,
  ): CycleRecord => {
    const endedMs = Date.now();
    const usage = collectUsage(candidate, review, opts.operatorUsage);
    const entry: CycleRecord = {
      cycleId: spec.id,
      title: spec.title,
      kind: spec.kind,
      outcome,
      reasons: [...reasons],
      files: candidate ? [...candidate.files] : [],
      implementerFamily: opts.implementerFamily,
      reviewerFamily: reviewerFamily ?? null,
      startedAt,
      endedAt: new Date(endedMs).toISOString(),
      durationMs: endedMs - startedMs,
      requests: budget.cycleRequests,
      tokens: budget.cycleTokens,
      costUnits: budget.cycleSpend,
      reviewRounds: review ? 1 : 0,
      findingCategories:
        review?.verdict === "findings"
          ? review.findings && review.findings.length > 0
            ? [...review.findings]
            : ["reviewer_findings"]
          : [],
      humanTouches: outcome === "escalated" ? 1 : 0,
      reverted: outcome === "reverted",
      // Operator usage is a session snapshot, not a per-cycle figure: exclude it here.
      toolCalls: usage
        .filter((entry) => entry.role === "implementer" || entry.role === "reviewer")
        .reduce((sum, entry) => sum + entry.toolCalls, 0),
      usage,
    };
    ports.ledger?.(entry);
    return entry;
  };

  try {
    budget.startCycle();
  } catch (err) {
    return record("rejected", [`budget: ${message(err)}`]);
  }

  try {
    // 1. Intake quarantine (only for external text). Malicious or ambiguous input
    //    never reaches a planning agent.
    if (spec.externalText !== undefined) {
      const q = classifyExternalText(spec.externalText);
      if (q.label === "hostile") {
        const reasons = [`quarantine:hostile`, ...q.reasons.map((r) => `rule:${r}`)];
        await ports.halt(spec, null, "rejected", reasons);
        return record("rejected", reasons);
      }
      if (q.label === "suspicious") {
        const reasons = [`quarantine:suspicious`, ...q.reasons.map((r) => `rule:${r}`)];
        await ports.halt(spec, null, "escalated", reasons);
        return record("escalated", reasons);
      }
    }

    // 2. Implement in isolation.
    let candidate: Candidate;
    try {
      candidate = await ports.implement(spec);
    } catch (err) {
      const reasons = [`implement error: ${message(err)}`];
      await ports.halt(spec, null, "error", reasons);
      return record("error", reasons);
    }

    // 3. Verify.
    let verify: VerifyResult;
    try {
      verify = await ports.verify(candidate);
    } catch (err) {
      const reasons = [`verify error: ${message(err)}`];
      await ports.halt(spec, candidate, "error", reasons);
      return record("error", reasons, candidate);
    }
    if (!verify.ok) {
      const reasons = [verify.detail ? `verify failed: ${verify.detail}` : "verify failed"];
      await ports.halt(spec, candidate, "rejected", reasons);
      return record("rejected", reasons, candidate);
    }

    // 4. Benchmark (trusted evidence; includes the independent new-case check).
    let bench: BenchVerdict;
    try {
      bench = await ports.bench(candidate);
    } catch (err) {
      const reasons = [`bench error: ${message(err)}`];
      await ports.halt(spec, candidate, "error", reasons);
      return record("error", reasons, candidate);
    }

    // 5. Independent review (different model family).
    let review: ReviewVerdict;
    try {
      review = await ports.review(candidate);
    } catch (err) {
      const reasons = [`review error: ${message(err)}`];
      await ports.halt(spec, candidate, "error", reasons);
      return record("error", reasons, candidate);
    }
    if (sameModelFamily(opts.implementerFamily, review.reviewerFamily)) {
      const reasons = ["reviewer family matches implementer (K5.1)"];
      await ports.halt(spec, candidate, "escalated", reasons);
      return record("escalated", reasons, candidate, review.reviewerFamily, review);
    }

    // 6. Decision.
    const decision = decideMerge({
      mode: opts.mode,
      files: candidate.files,
      ...(candidate.addedFiles !== undefined ? { addedFiles: candidate.addedFiles } : {}),
      protectedPatterns: opts.protectedPatterns,
      ...(opts.rootPatterns !== undefined ? { rootPatterns: opts.rootPatterns } : {}),
      ...(opts.humanApproved !== undefined ? { humanApproved: opts.humanApproved } : {}),
      contractOk: bench.contractOk,
      deterministicOk: bench.deterministicOk,
      manipulationOk: bench.manipulationOk,
      newCaseOk: bench.newCaseOk,
      liveRegression: bench.liveRegression,
      perfRegression: bench.perfRegression,
      holdoutOk: bench.holdoutOk,
      budgetOk: !budget.exceeded,
      telemetryOk,
      reviewerVerdict: review.verdict,
      ...(review.findings !== undefined ? { reviewerFindings: review.findings } : {}),
    });

    if (decision.action === "human") {
      await ports.halt(spec, candidate, "escalated", decision.reasons);
      return record("escalated", decision.reasons, candidate, review.reviewerFamily, review);
    }
    if (decision.action === "reject") {
      await ports.halt(spec, candidate, "rejected", decision.reasons);
      return record("rejected", decision.reasons, candidate, review.reviewerFamily, review);
    }

    // 7. Merge, then the post-merge ratchet on the merged repo (K4.2, §5.3).
    try {
      await ports.merge(candidate, decision);
    } catch (err) {
      const escalation = (err as { escalation?: unknown }).escalation === true;
      const reasons = [escalation ? `reviewer requested changes: ${message(err)}` : `merge error: ${message(err)}`];
      await ports.halt(spec, candidate, escalation ? "escalated" : "error", reasons);
      return record(escalation ? "escalated" : "error", reasons, candidate, review.reviewerFamily, review);
    }

    let ratchet: RatchetResult;
    let ratchetReason: string | null = null;
    try {
      ratchet = await ports.ratchet(candidate);
      if (!ratchet.ok) ratchetReason = `ratchet failed: ${ratchet.detail ?? "regression on main"}`;
    } catch (err) {
      ratchetReason = `ratchet error: ${message(err)}`;
    }

    if (ratchetReason !== null) {
      const reasons = [ratchetReason];
      try {
        await ports.revert(candidate, reasons);
      } catch (err) {
        // A failed auto-revert leaves a regressed merge in place: escalate to a human.
        reasons.push(`revert error: ${message(err)}`);
        await ports.halt(spec, candidate, "escalated", reasons);
        return record("escalated", reasons, candidate, review.reviewerFamily, review);
      }
      return record("reverted", reasons, candidate, review.reviewerFamily, review);
    }

    return record("merged", decision.reasons, candidate, review.reviewerFamily, review);
  } finally {
    try {
      budget.endCycle();
    } catch {
      // cycle was never opened or a turn is still winding down
    }
  }
}
