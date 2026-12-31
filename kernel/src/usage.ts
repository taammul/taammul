// Model usage + prompt-cache accounting (SPEC §6.1, L5 cache budgets).
// `inputTokens` are non-cached prompt tokens; total prompt tokens are
// inputTokens + cacheReadTokens + cacheWriteTokens.

export type UsageRole = "implementer" | "reviewer" | "operator";

export interface CacheCounters {
  /** prompt tokens not served from cache */
  inputTokens: number;
  /** prompt tokens served from the prompt cache (cache hits) */
  cacheReadTokens: number;
  /** prompt tokens written to the prompt cache */
  cacheWriteTokens: number;
}

export interface RoleUsage extends CacheCounters {
  role: UsageRole;
  model: string;
  sessionId: string | null;
  outputTokens: number;
  /** tool invocations made by this role's session */
  toolCalls: number;
  costUnits: number;
  /** cacheReadTokens / (inputTokens + cacheReadTokens + cacheWriteTokens), in [0, 1] */
  cacheHitRate: number;
}

export interface RoleUsageInput extends CacheCounters {
  model: string;
  sessionId?: string | null;
  outputTokens: number;
  toolCalls?: number;
  costUnits?: number;
}

export function cacheHitRate(counters: CacheCounters): number {
  const total = counters.inputTokens + counters.cacheReadTokens + counters.cacheWriteTokens;
  if (!Number.isFinite(total) || total <= 0) return 0;
  return counters.cacheReadTokens / total;
}

export function makeRoleUsage(role: UsageRole, input: RoleUsageInput): RoleUsage {
  const counters: CacheCounters = {
    inputTokens: Math.max(0, input.inputTokens),
    cacheReadTokens: Math.max(0, input.cacheReadTokens),
    cacheWriteTokens: Math.max(0, input.cacheWriteTokens),
  };
  return {
    role,
    model: input.model,
    sessionId: input.sessionId ?? null,
    ...counters,
    outputTokens: Math.max(0, input.outputTokens),
    toolCalls: Math.max(0, Math.floor(input.toolCalls ?? 0)),
    costUnits: Math.max(0, input.costUnits ?? 0),
    cacheHitRate: cacheHitRate(counters),
  };
}
