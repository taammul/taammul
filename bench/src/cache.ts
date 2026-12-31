// Cache-efficiency evaluation for the benchmark (SPEC §5.1 L5): validates
// ledger/usage.jsonl and aggregates prompt-cache hit rate per role.

import { cacheHitRate, type RoleUsage, type UsageRole } from "../../kernel/src/usage.ts";

export interface UsageLedgerRecord {
  ts?: string;
  cycleId?: string;
  outcome?: string;
  usage?: RoleUsage[];
}

export const USAGE_ROLES: readonly UsageRole[] = ["implementer", "reviewer", "operator"];

const NUMERIC_FIELDS = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "cacheHitRate"] as const;

export function validateUsageRecord(record: unknown): string[] {
  if (typeof record !== "object" || record === null) return ["record is not an object"];
  const usage = (record as Record<string, unknown>)["usage"];
  if (!Array.isArray(usage)) return ["usage must be an array"];
  const failures: string[] = [];

  usage.forEach((raw, index) => {
    const where = `usage[${index}]`;
    if (typeof raw !== "object" || raw === null) {
      failures.push(`${where} is not an object`);
      return;
    }
    const entry = raw as Record<string, unknown>;
    if (typeof entry["role"] !== "string" || !(USAGE_ROLES as readonly string[]).includes(entry["role"])) {
      failures.push(`${where}.role is invalid: ${String(entry["role"])}`);
    }
    if (typeof entry["model"] !== "string" || entry["model"].trim() === "") {
      failures.push(`${where}.model must be a non-empty string`);
    }
    if (entry["sessionId"] !== null && typeof entry["sessionId"] !== "string") {
      failures.push(`${where}.sessionId must be a string or null`);
    }
    for (const field of NUMERIC_FIELDS) {
      const value = entry[field];
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
        failures.push(`${where}.${field} must be a non-negative number`);
      }
    }
    // toolCalls was added after the first ledger backfill; validate when present.
    if (entry["toolCalls"] !== undefined) {
      if (typeof entry["toolCalls"] !== "number" || !Number.isFinite(entry["toolCalls"]) || entry["toolCalls"] < 0) {
        failures.push(`${where}.toolCalls must be a non-negative number`);
      }
    }
    if (
      typeof entry["inputTokens"] === "number" &&
      typeof entry["cacheReadTokens"] === "number" &&
      typeof entry["cacheWriteTokens"] === "number" &&
      typeof entry["cacheHitRate"] === "number"
    ) {
      const expected = cacheHitRate({
        inputTokens: entry["inputTokens"],
        cacheReadTokens: entry["cacheReadTokens"],
        cacheWriteTokens: entry["cacheWriteTokens"],
      });
      if (Math.abs(expected - entry["cacheHitRate"]) > 0.005) {
        failures.push(`${where}.cacheHitRate ${entry["cacheHitRate"]} != recomputed ${expected.toFixed(4)}`);
      }
    }
  });

  return failures;
}

export interface RoleAggregate {
  role: UsageRole;
  /** distinct model sessions aggregated */
  sessions: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  hitRate: number;
}

/**
 * Aggregate usage per role. Entries sharing a sessionId are the same session
 * (cumulative snapshot, e.g. the operator session recorded each cycle): the
 * latest occurrence wins. Distinct sessions are summed.
 */
export function aggregateUsage(records: readonly UsageLedgerRecord[]): RoleAggregate[] {
  const byRole = new Map<UsageRole, Map<string, RoleUsage>>();
  let anonymous = 0;

  for (const record of records) {
    for (const entry of record.usage ?? []) {
      if (!(USAGE_ROLES as readonly string[]).includes(entry.role)) continue;
      const bucket = byRole.get(entry.role) ?? new Map<string, RoleUsage>();
      byRole.set(entry.role, bucket);
      const key =
        entry.sessionId !== null && entry.sessionId !== ""
          ? entry.sessionId
          : `anonymous-${record.cycleId ?? "?"}-${anonymous++}`;
      bucket.set(key, entry);
    }
  }

  const aggregates: RoleAggregate[] = [];
  for (const role of USAGE_ROLES) {
    const entries = [...(byRole.get(role)?.values() ?? [])];
    if (entries.length === 0) continue;
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;
    for (const entry of entries) {
      inputTokens += entry.inputTokens;
      outputTokens += entry.outputTokens;
      cacheReadTokens += entry.cacheReadTokens;
      cacheWriteTokens += entry.cacheWriteTokens;
    }
    aggregates.push({
      role,
      sessions: entries.length,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      hitRate: cacheHitRate({ inputTokens, cacheReadTokens, cacheWriteTokens }),
    });
  }
  return aggregates;
}
