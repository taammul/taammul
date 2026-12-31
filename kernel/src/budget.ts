// Budget governor (SPEC §3.3). Pure accounting; the ledger sink is injected.

import type { BudgetCaps } from "./policy.ts";

export class BudgetError extends Error {
  readonly code = "budget_exhausted" as const;
  constructor(message: string) {
    super(message);
    this.name = "BudgetError";
  }
}

export interface LedgerEntry {
  ts: number;
  kind: "cycle" | "reserve" | "settle" | "spend";
  [key: string]: unknown;
}

export interface Reservation {
  readonly reservedTokens: number;
  /** Report actual usage; adjusts the turn's token count exactly once. */
  settle(actualTokens: number): void;
}

export interface BudgetOptions {
  sink?: (entry: LedgerEntry) => void;
  now?: () => number;
}

export class BudgetGovernor {
  readonly #caps: BudgetCaps;
  readonly #sink: (entry: LedgerEntry) => void;
  readonly #now: () => number;

  #day: string;
  #cyclesToday = 0;
  #cycleOpen = false;
  #cycleRequests = 0;
  #cycleTokens = 0;
  #cycleSpend = 0;
  #turnOpen = false;
  #turnRequests = 0;
  #turnTokens = 0;
  #seq = 0;
  #exceeded = false;

  constructor(caps: BudgetCaps, opts: BudgetOptions = {}) {
    for (const [name, value] of Object.entries(caps)) {
      if (!Number.isFinite(value) || value < 0) throw new Error(`invalid cap ${name}: ${value}`);
    }
    this.#caps = caps;
    this.#sink = opts.sink ?? (() => {});
    this.#now = opts.now ?? (() => Date.now());
    this.#day = this.#utcDay();
  }

  startCycle(): void {
    if (this.#cycleOpen) throw new Error("a cycle is already open");
    this.#rollDay();
    if (this.#cyclesToday + 1 > this.#caps.maxCyclesPerDay) {
      this.#exceeded = true;
      throw new BudgetError("daily cycle cap reached");
    }
    this.#cyclesToday += 1;
    this.#cycleRequests = 0;
    this.#cycleTokens = 0;
    this.#cycleSpend = 0;
    this.#exceeded = false;
    this.#cycleOpen = true;
    this.#emit({ kind: "cycle", cyclesToday: this.#cyclesToday });
  }

  endCycle(): void {
    if (!this.#cycleOpen) throw new Error("no cycle is open");
    if (this.#turnOpen) throw new Error("cannot end cycle while a turn is open");
    this.#cycleOpen = false;
  }

  startTurn(): void {
    if (!this.#cycleOpen) throw new Error("cannot start a turn outside a cycle");
    if (this.#turnOpen) throw new Error("a turn is already open");
    this.#turnRequests = 0;
    this.#turnTokens = 0;
    this.#turnOpen = true;
  }

  endTurn(): void {
    if (!this.#turnOpen) throw new Error("no turn is open");
    this.#turnOpen = false;
  }

  /** Reserve quota for one model/tool request before it starts. */
  reserve(estimatedTokens: number, label = "request"): Reservation {
    if (!this.#turnOpen) throw new Error("cannot reserve outside a turn");
    if (!Number.isFinite(estimatedTokens) || estimatedTokens < 0) {
      throw new Error(`invalid token estimate: ${estimatedTokens}`);
    }
    if (this.#turnRequests + 1 > this.#caps.maxRequestsPerTurn) {
      this.#exceeded = true;
      throw new BudgetError(`turn request cap reached (${this.#caps.maxRequestsPerTurn})`);
    }
    if (this.#cycleRequests + 1 > this.#caps.maxRequestsPerCycle) {
      this.#exceeded = true;
      throw new BudgetError(`cycle request cap reached (${this.#caps.maxRequestsPerCycle})`);
    }
    if (this.#turnTokens + estimatedTokens > this.#caps.maxTokensPerTurn) {
      this.#exceeded = true;
      throw new BudgetError(`turn token cap reached (${this.#caps.maxTokensPerTurn})`);
    }

    this.#turnRequests += 1;
    this.#cycleRequests += 1;
    this.#turnTokens += estimatedTokens;
    this.#cycleTokens += estimatedTokens;
    const id = ++this.#seq;
    this.#emit({ kind: "reserve", id, label, tokens: estimatedTokens });

    let settled = false;
    const settle = (actualTokens: number): void => {
      if (settled) throw new Error("reservation already settled");
      if (!Number.isFinite(actualTokens) || actualTokens < 0) {
        throw new Error(`invalid actual tokens: ${actualTokens}`);
      }
      settled = true;
      // The turn may have closed; adjust the current turn's counter as a correction.
      this.#turnTokens = Math.max(0, this.#turnTokens - estimatedTokens + actualTokens);
      this.#cycleTokens = Math.max(0, this.#cycleTokens - estimatedTokens + actualTokens);
      this.#emit({ kind: "settle", id, reserved: estimatedTokens, actual: actualTokens });
    };
    return { reservedTokens: estimatedTokens, settle };
  }

  get cyclesToday(): number {
    this.#rollDay();
    return this.#cyclesToday;
  }

  /** True once a cap or spend rule refused something in the *current* cycle. Reset on startCycle. */
  get exceeded(): boolean {
    return this.#exceeded;
  }

  get cycleRequests(): number {
    return this.#cycleRequests;
  }

  get cycleTokens(): number {
    return this.#cycleTokens;
  }

  get cycleSpend(): number {
    return this.#cycleSpend;
  }

  /**
   * Record actual spend against the cycle cap and the human-approval threshold (K3.4).
   * Cumulative spend above `humanApprovalThreshold` requires a recorded approver;
   * above `cycleSpendCap` is refused. Both mark the cycle as over budget.
   */
  recordSpend(amount: number, approval?: { approvedBy: string }): void {
    if (!this.#cycleOpen) throw new Error("cannot record spend outside a cycle");
    const total = this.#cycleSpend + amount;
    const decision = spendDecision(this.#caps, total, approval?.approvedBy);
    if (decision === "over_cap") {
      this.#exceeded = true;
      throw new BudgetError(`cycle spend cap exceeded (${this.#caps.cycleSpendCap})`);
    }
    if (decision === "needs_human_approval") {
      this.#exceeded = true;
      throw new BudgetError("spend requires recorded human approval");
    }
    this.#cycleSpend = total;
    this.#emit({
      kind: "spend",
      amount,
      cycleSpend: total,
      ...(approval ? { approvedBy: approval.approvedBy } : {}),
    });
  }

  #emit(entry: { kind: LedgerEntry["kind"]; [key: string]: unknown }): void {
    this.#sink({ ts: this.#now(), ...entry });
  }

  #utcDay(): string {
    return new Date(this.#now()).toISOString().slice(0, 10);
  }

  #rollDay(): void {
    const today = this.#utcDay();
    if (today !== this.#day) {
      this.#day = today;
      this.#cyclesToday = 0;
    }
  }
}

export type SpendDecision = "ok" | "needs_human_approval" | "over_cap";

/** Classify a proposed spend (SPEC §3.3, K3.4). */
export function spendDecision(
  caps: Pick<BudgetCaps, "cycleSpendCap" | "humanApprovalThreshold">,
  amount: number,
  approvedBy?: string,
): SpendDecision {
  if (!Number.isFinite(amount) || amount < 0) throw new Error(`invalid amount: ${amount}`);
  if (amount > caps.cycleSpendCap) return "over_cap";
  if (amount > caps.humanApprovalThreshold && !approvedBy?.trim()) return "needs_human_approval";
  return "ok";
}
