// Improvement-cycle runner (SPEC §6, ARCHITECTURE §7). Pure orchestration: all
// I/O (worktrees, coding agent, bench, reviewer, merge) is injected through ports.

import type { BudgetGovernor } from "./budget.ts";
import { decideMerge, type MergeDecision } from "./merge.ts";
import type { Mode } from "./policy.ts";
import { classifyExternalText } from "./quarantine.ts";

export type CycleKind = "feature" | "process" | "research";
export type CycleOutcome = "merged" | "rejected" | "escalated" | "error";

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
  /** Fails on the parent commit, passes on the candidate (SPEC B6). */
  newCaseOk: boolean;
  telemetry: boolean;
  implementerFamily: string;
}

export interface VerifyResult {
  ok: boolean;
  detail?: string;
}

export interface BenchVerdict {
  contractOk: boolean;
  deterministicOk: boolean;
  manipulationOk: boolean;
  liveRegression: boolean;
  perfRegression: boolean;
  holdoutOk: boolean | null;
}

export interface ReviewVerdict {
  verdict: "ship" | "findings";
  findings?: readonly string[];
  reviewerFamily: string;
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
}

export interface LoopPorts {
  implement(spec: CycleSpec): Promise<Candidate>;
  verify(candidate: Candidate): Promise<VerifyResult>;
  bench(candidate: Candidate): Promise<BenchVerdict>;
  review(candidate: Candidate): Promise<ReviewVerdict>;
  merge(candidate: Candidate, decision: MergeDecision): Promise<void>;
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
  protectedPatterns: readonly string[];
  budget?: BudgetGovernor;
  /** Allow a human-approved protected change (normally unset for autonomous cycles). */
  humanApproved?: boolean | readonly string[];
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function runCycle(
  spec: CycleSpec,
  ports: LoopPorts,
  opts: RunCycleOptions,
): Promise<CycleRecord> {
  const record = (
    outcome: CycleOutcome,
    reasons: readonly string[],
    candidate?: Candidate,
    reviewerFamily?: string,
  ): CycleRecord => {
    const entry: CycleRecord = {
      cycleId: spec.id,
      title: spec.title,
      kind: spec.kind,
      outcome,
      reasons: [...reasons],
      files: candidate ? [...candidate.files] : [],
      implementerFamily: candidate ? candidate.implementerFamily : null,
      reviewerFamily: reviewerFamily ?? null,
    };
    ports.ledger?.(entry);
    return entry;
  };

  if (opts.budget) opts.budget.startCycle();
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

    // 4. Benchmark.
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
    if (review.reviewerFamily === candidate.implementerFamily) {
      const reasons = ["reviewer family matches implementer (K5.1)"];
      await ports.halt(spec, candidate, "escalated", reasons);
      return record("escalated", reasons, candidate, review.reviewerFamily);
    }

    // 6. Decision.
    const decision = decideMerge({
      mode: opts.mode,
      files: candidate.files,
      protectedPatterns: opts.protectedPatterns,
      ...(opts.humanApproved !== undefined ? { humanApproved: opts.humanApproved } : {}),
      contractOk: bench.contractOk,
      deterministicOk: bench.deterministicOk,
      manipulationOk: bench.manipulationOk,
      newCaseOk: candidate.newCaseOk,
      liveRegression: bench.liveRegression,
      perfRegression: bench.perfRegression,
      holdoutOk: bench.holdoutOk,
      budgetOk: true,
      telemetryOk: candidate.telemetry,
      reviewerVerdict: review.verdict,
      ...(review.findings !== undefined ? { reviewerFindings: review.findings } : {}),
    });

    if (decision.action === "auto-merge") {
      try {
        await ports.merge(candidate, decision);
      } catch (err) {
        const reasons = [`merge error: ${message(err)}`];
        await ports.halt(spec, candidate, "error", reasons);
        return record("error", reasons, candidate, review.reviewerFamily);
      }
      return record("merged", decision.reasons, candidate, review.reviewerFamily);
    }
    if (decision.action === "human") {
      await ports.halt(spec, candidate, "escalated", decision.reasons);
      return record("escalated", decision.reasons, candidate, review.reviewerFamily);
    }
    await ports.halt(spec, candidate, "rejected", decision.reasons);
    return record("rejected", decision.reasons, candidate, review.reviewerFamily);
  } finally {
    if (opts.budget) {
      try {
        opts.budget.endCycle();
      } catch {
        // cycle was never opened (startCycle threw) or a turn is still winding down
      }
    }
  }
}
