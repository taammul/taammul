// Retro step (SPEC §6.2, PROCESS PROC-04): turn one cycle record into signals and
// candidate process improvements. Pure; the caller appends the entry to the ledger.

export interface RetroInput {
  cycleId: string;
  endedAt: string;
  outcome: string;
  reasons: readonly string[];
  toolCalls?: number;
  durationMs?: number;
  findingCategories?: readonly string[];
  reviewRounds?: number;
  usage?: ReadonlyArray<{
    role: string;
    inputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    cacheHitRate: number;
  }>;
}

export interface RetroEntry {
  ts: string;
  cycleId: string;
  outcome: string;
  signals: string[];
  suggestions: string[];
}

export function buildRetro(record: RetroInput): RetroEntry {
  const signals: string[] = [];
  const suggestions: string[] = [];
  const reasons = record.reasons;

  if (reasons.length > 0) {
    signals.push(`reasons: ${reasons.join("; ").slice(0, 240)}`);
  }
  if (record.reviewRounds !== undefined && record.reviewRounds > 0 && (record.findingCategories?.length ?? 0) > 0) {
    signals.push(`reviewer findings: ${(record.findingCategories ?? []).length}`);
    suggestions.push(
      "turn the recurring reviewer finding into a test or checklist item before adding prompt text (test > rule > skill > prompt)",
    );
  }
  if (record.outcome === "reverted") {
    signals.push("post-merge ratchet reverted this cycle");
    suggestions.push("add a bench or holdout case that reproduces the regression");
  }
  if (record.outcome === "rejected" && reasons.some((reason) => reason.includes("missing fail-before"))) {
    suggestions.push("include a fail-before/pass-after test in the change");
  }
  if (record.outcome === "error" && reasons.some((reason) => reason.startsWith("merge error:"))) {
    suggestions.push("check the required CI check on the trusted base before blaming the candidate (see PB-02)");
  }
  const toolCalls = record.toolCalls ?? 0;
  if (toolCalls > 20) {
    signals.push(`high tool count: ${toolCalls}`);
    suggestions.push("inspect the tool trajectory; consider tighter playbook guidance");
  }
  for (const entry of record.usage ?? []) {
    if (entry.role === "operator") continue;
    const promptTokens = entry.inputTokens + entry.cacheReadTokens + entry.cacheWriteTokens;
    if (promptTokens > 1000 && entry.cacheHitRate < 0.5) {
      signals.push(`low cache hit for ${entry.role}: ${(entry.cacheHitRate * 100).toFixed(0)}%`);
      suggestions.push(`check ${entry.role} prompt stability and cache reuse`);
    }
  }
  if ((record.durationMs ?? 0) > 120_000) {
    signals.push(`slow cycle: ${record.durationMs}ms`);
    suggestions.push("profile the slow stage; consider splitting the task");
  }
  if (signals.length === 0) signals.push("clean cycle: no anomalies detected");

  return {
    ts: record.endedAt,
    cycleId: record.cycleId,
    outcome: record.outcome,
    signals: [...new Set(signals)],
    suggestions: [...new Set(suggestions)],
  };
}
