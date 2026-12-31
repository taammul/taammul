// Auto-merge decision (SPEC §5.3, CONSTITUTION §5). Pure: evidence in, action out.

import type { Mode } from "./policy.ts";
import { checkMerge } from "./protected.ts";
import { sensitiveChangeReasons } from "./quarantine.ts";

export interface MergeEvidence {
  mode: Mode;
  files: readonly string[];
  /** Newly added files; a brand-new test file is a new case, not tampering. */
  addedFiles?: readonly string[];
  /** Human-only root-of-trust patterns (kernel/root-of-trust-paths) */
  rootPatterns?: readonly string[];
  protectedPatterns: readonly string[];
  humanApproved?: boolean | readonly string[];

  // bench layers
  contractOk: boolean;
  deterministicOk: boolean;
  manipulationOk: boolean;
  newCaseOk: boolean;
  liveRegression: boolean;
  perfRegression: boolean;
  /** false = failed (blocks); true = passed; null = not run (escalate) */
  holdoutOk: boolean | null;

  // process gates
  budgetOk: boolean;
  telemetryOk: boolean;
  reviewerVerdict: "ship" | "findings";
  reviewerFindings?: readonly string[];
}

export interface MergeDecision {
  action: "auto-merge" | "human" | "reject";
  reasons: string[];
}

export function decideMerge(evidence: MergeEvidence): MergeDecision {
  const failures: string[] = [];

  if (!evidence.contractOk) failures.push("contract layer failed");
  if (!evidence.deterministicOk) failures.push("deterministic layer failed");
  if (!evidence.manipulationOk) failures.push("manipulation layer failed");
  if (!evidence.newCaseOk) failures.push("missing fail-before/pass-after case");
  if (evidence.liveRegression) failures.push("live-model regression beyond noise");
  if (evidence.perfRegression) failures.push("performance regression beyond noise");
  if (evidence.holdoutOk === false) failures.push("holdout failed");
  if (!evidence.budgetOk) failures.push("over budget");
  if (!evidence.telemetryOk) failures.push("missing telemetry");
  if (evidence.reviewerVerdict !== "ship") {
    const findings = evidence.reviewerFindings?.filter((f) => f.trim() !== "") ?? [];
    failures.push(
      findings.length > 0 ? `reviewer findings unresolved: ${findings.join("; ")}` : "reviewer findings unresolved",
    );
  }

  if (failures.length > 0) return { action: "reject", reasons: failures };

  // K6.2: dependency and secret changes always need a human, in every mode.
  const sensitive = sensitiveChangeReasons(evidence.files, evidence.protectedPatterns, {
    ...(evidence.addedFiles !== undefined ? { addedFiles: evidence.addedFiles } : {}),
  }).filter((reason) => !reason.startsWith("protected:"));
  if (sensitive.length > 0) {
    return {
      action: "human",
      reasons: ["sensitive change requires human", ...sensitive.map((r) => `sensitive:${r}`)],
    };
  }

  const pathCheck = checkMerge({
    files: evidence.files,
    mode: evidence.mode,
    protectedPatterns: evidence.protectedPatterns,
    ...(evidence.rootPatterns !== undefined ? { rootPatterns: evidence.rootPatterns } : {}),
    ...(evidence.humanApproved !== undefined ? { humanApproved: evidence.humanApproved } : {}),
  });
  if (pathCheck.requiresHuman && !pathCheck.allowed) {
    return {
      action: "human",
      reasons: [pathCheck.reason, ...pathCheck.violations.map((v) => `path:${v}`)],
    };
  }

  if (evidence.holdoutOk === null) {
    return { action: "human", reasons: ["holdout not run"] };
  }

  // Bootstrap is supervised: auto-merge only turns on when the human flips the mode.
  // humanApproved does not bypass this (SPEC §5.3).
  if (evidence.mode === "bootstrap") {
    return {
      action: "human",
      reasons: ["bootstrap mode: auto-merge is off until the human flips to gated"],
    };
  }

  return { action: "auto-merge", reasons: [] };
}
