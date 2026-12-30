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
