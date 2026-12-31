import test from "node:test";
import assert from "node:assert/strict";
import { BudgetError, BudgetGovernor, spendDecision, type LedgerEntry } from "../src/budget.ts";
import type { BudgetCaps } from "../src/policy.ts";

const caps = (over: Partial<BudgetCaps> = {}): BudgetCaps => ({
  maxRequestsPerTurn: 2,
  maxTokensPerTurn: 100,
  maxRequestsPerCycle: 5,
  maxCyclesPerDay: 2,
  cycleSpendCap: 10,
  humanApprovalThreshold: 5,
  ...over,
});

const isBudget = (err: unknown) => err instanceof BudgetError && err.code === "budget_exhausted";

test("settlement corrects the token count and can only happen once", () => {
  const g = new BudgetGovernor(caps({ maxTokensPerTurn: 100 }));
  g.startCycle();
  g.startTurn();

  const a = g.reserve(60, "model");
  a.settle(20); // counted as 20, not 60
  assert.throws(() => a.settle(20), /already settled/);

  g.reserve(70, "model").settle(70); // 20 + 70 = 90 <= 100
  assert.throws(() => g.reserve(20), isBudget); // 90 + 20 > 100
});

test("a failed reservation leaves counters untouched", () => {
  const g = new BudgetGovernor(caps({ maxTokensPerTurn: 100 }));
  g.startCycle();
  g.startTurn();
  g.reserve(60).settle(60);
  assert.throws(() => g.reserve(50), isBudget); // 60 + 50 > 100
  g.reserve(40).settle(40); // 60 + 40 = 100; would fail if the refused 50 had counted
  assert.throws(() => g.reserve(1), isBudget);
});

test("turn request cap resets on the next turn", () => {
  const g = new BudgetGovernor(caps({ maxRequestsPerTurn: 2 }));
  g.startCycle();
  g.startTurn();
  g.reserve(1).settle(1);
  g.reserve(1).settle(1);
  assert.throws(() => g.reserve(1), isBudget);
  g.endTurn();
  g.startTurn();
  g.reserve(1).settle(1);
});

test("cycle request cap spans turns", () => {
  const g = new BudgetGovernor(caps({ maxRequestsPerCycle: 3 }));
  g.startCycle();
  g.startTurn();
  g.reserve(1).settle(1);
  g.reserve(1).settle(1);
  g.endTurn();
  g.startTurn();
  g.reserve(1).settle(1);
  assert.throws(() => g.reserve(1), isBudget);
});

test("cycle ordering is enforced", () => {
  const g = new BudgetGovernor(caps());
  assert.throws(() => g.startTurn(), /outside a cycle/);
  g.startCycle();
  assert.throws(() => g.startCycle(), /already open/);
  g.startTurn();
  assert.throws(() => g.endCycle(), /while a turn is open/);
  assert.throws(() => g.startTurn(), /already open/);
});

test("daily cycle cap rolls over at UTC midnight", () => {
  let now = Date.parse("2026-12-30T23:00:00Z");
  const g = new BudgetGovernor(caps({ maxCyclesPerDay: 2 }), { now: () => now });
  g.startCycle();
  g.endCycle();
  g.startCycle();
  g.endCycle();
  assert.throws(() => g.startCycle(), isBudget);

  now = Date.parse("2026-12-31T00:00:01Z");
  g.startCycle();
  assert.equal(g.cyclesToday, 1);
  g.endCycle();
});

test("ledger sink receives cycle, reserve and settle entries", () => {
  const entries: LedgerEntry[] = [];
  const g = new BudgetGovernor(caps(), { sink: (e) => entries.push(e), now: () => 123 });
  g.startCycle();
  g.startTurn();
  g.reserve(30, "model").settle(12);
  assert.deepEqual(
    entries.map((e) => e.kind),
    ["cycle", "reserve", "settle"],
  );
  assert.equal(entries[1]?.tokens, 30);
  assert.equal(entries[1]?.label, "model");
  assert.equal(entries[2]?.actual, 12);
  assert.ok(entries.every((e) => e.ts === 123));
});

test("invalid caps and inputs are rejected", () => {
  assert.throws(() => new BudgetGovernor(caps({ maxRequestsPerTurn: -1 })), /invalid cap/);
  const g = new BudgetGovernor(caps());
  g.startCycle();
  g.startTurn();
  assert.throws(() => g.reserve(-5), /invalid token estimate/);
  assert.throws(() => g.reserve(Number.NaN), /invalid token estimate/);
});

test("spend decisions respect cap and approval threshold", () => {
  const c = caps();
  assert.equal(spendDecision(c, 3), "ok");
  assert.equal(spendDecision(c, 7), "needs_human_approval");
  assert.equal(spendDecision(c, 7, "fikri"), "ok");
  assert.equal(spendDecision(c, 11, "fikri"), "over_cap");
  assert.throws(() => spendDecision(c, -1), /invalid amount/);
});

test("exceeded is per-cycle and resets when the next cycle opens", () => {
  const g = new BudgetGovernor(caps({ maxRequestsPerTurn: 1, maxCyclesPerDay: 5 }));
  g.startCycle();
  g.startTurn();
  g.reserve(1).settle(1);
  assert.throws(() => g.reserve(1), isBudget);
  assert.equal(g.exceeded, true);
  g.endTurn();
  g.endCycle();

  g.startCycle();
  assert.equal(g.exceeded, false);
  assert.equal(g.cycleRequests, 0);
  assert.equal(g.cycleTokens, 0);
  g.startTurn();
  g.reserve(1).settle(1);
  assert.equal(g.cycleRequests, 1);
});

test("cycle counters track tokens; spend enforces approval threshold and cap", () => {
  const entries: LedgerEntry[] = [];
  const g = new BudgetGovernor(caps({ cycleSpendCap: 10, humanApprovalThreshold: 5, maxCyclesPerDay: 5 }), {
    sink: (e) => entries.push(e),
    now: () => 500,
  });
  assert.throws(() => g.recordSpend(1), /outside a cycle/);
  g.startCycle();
  g.startTurn();
  g.reserve(100, "model").settle(40);
  assert.equal(g.cycleRequests, 1);
  assert.equal(g.cycleTokens, 40);
  g.endTurn();
  g.endCycle();

  g.startCycle();
  g.recordSpend(3);
  assert.equal(g.cycleSpend, 3);
  assert.throws(() => g.recordSpend(4), /human approval/); // cumulative 7 > threshold 5
  assert.equal(g.exceeded, true);
  assert.equal(g.cycleSpend, 3, "refused spend is not counted");
  g.recordSpend(4, { approvedBy: "fikri" }); // cumulative 7, approved
  assert.equal(g.cycleSpend, 7);
  assert.throws(() => g.recordSpend(4, { approvedBy: "fikri" }), /spend cap exceeded/); // 11 > cap 10
  const spends = entries.filter((e) => e.kind === "spend");
  assert.equal(spends.length, 2);
  assert.equal(spends[1]?.approvedBy, "fikri");
  g.endCycle();

  g.startCycle();
  assert.equal(g.cycleSpend, 0);
  assert.equal(g.exceeded, false);
});
