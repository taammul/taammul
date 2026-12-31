// Kernel policy: pure data and types. No I/O. (ARCHITECTURE §2 A2)

export type Mode = "bootstrap" | "gated";

export function parseMode(raw: string): Mode {
  const value = raw.trim();
  if (value === "bootstrap" || value === "gated") return value;
  throw new Error(`invalid mode: ${JSON.stringify(raw)}`);
}

export interface BudgetCaps {
  /** max model/tool requests in one turn */
  maxRequestsPerTurn: number;
  /** max tokens (in + out) in one turn */
  maxTokensPerTurn: number;
  /** max requests in one improvement cycle */
  maxRequestsPerCycle: number;
  /** max improvement cycles started per UTC day */
  maxCyclesPerDay: number;
  /** max spend per cycle, in ledger cost units */
  cycleSpendCap: number;
  /** spend above this, in ledger cost units, needs recorded human approval */
  humanApprovalThreshold: number;
}

/** Provisional values; frozen at baseline (SPEC §10). */
export const DEFAULT_CAPS: BudgetCaps = {
  maxRequestsPerTurn: 12,
  maxTokensPerTurn: 60_000,
  maxRequestsPerCycle: 80,
  maxCyclesPerDay: 8,
  cycleSpendCap: 10.0,
  humanApprovalThreshold: 5.0,
};

/** Default consent wait before the gate denies (SPEC K2.3). */
export const DEFAULT_CONSENT_TIMEOUT_MS = 120_000;

export interface ReviewerPolicy {
  /** reviewer must not share the implementer's model family */
  differentFamily: true;
  /** reviewer is read-only and returns ship | findings */
  readOnly: true;
}

export const REVIEWER_POLICY: ReviewerPolicy = {
  differentFamily: true,
  readOnly: true,
};

/** Models/providers that must never be registered or called (CONSTITUTION §8). */
export const FORBIDDEN_PROVIDER_PATTERN = /(^|\/)(anthropic|claude)(\/|$|[-_.])/i;

export function isForbiddenProvider(id: string): boolean {
  return FORBIDDEN_PROVIDER_PATTERN.test(id.trim().toLowerCase());
}

const GENERIC_FAMILY_TOKENS = new Set([
  "opencode", "anthropic", "openai", "google",
  "flash", "pro", "max", "mini", "fast", "lite", "turbo", "plus", "ultra", "air",
  "chat", "preview", "latest", "beta", "alpha", "instruct", "reasoning", "thinking",
  "high", "medium", "low", "free",
]);

function familyTokens(id: string): Set<string> {
  return new Set(
    id
      .trim()
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((token) => token.length >= 3 && !/\d/.test(token) && !GENERIC_FAMILY_TOKENS.has(token)),
  );
}

/**
 * Reviewer/implementer family comparison (K5.1). Conservative: two ids share a
 * family if any alphabetic token (length >= 3) overlaps, e.g. "deepseek" and
 * "DeepSeek-R1" or "kimi" and "kimi/k3.2-flash". Unknown ids compare as the
 * same family so they escalate rather than auto-merge.
 */
export function sameModelFamily(a: string, b: string): boolean {
  const ta = familyTokens(a);
  const tb = familyTokens(b);
  if (ta.size === 0 || tb.size === 0) return true;
  for (const token of ta) if (tb.has(token)) return true;
  return false;
}
