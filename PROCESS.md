# Taammul — Process

How the developer agent works, and how that workflow improves itself. Rules here follow the
instruction rules: stable IDs, canonical home, evidence-backed, pruned when stale.

## 1. Roles

- **Lead (implementer)** — plans, implements, verifies, owns the cycle. Cannot approve its own work.
- **Reviewer** — read-only; different model family from the lead; returns `ship` or findings.
- **Triage** — tool-less; classifies external text (bootstrap: unused, no external input).
- **Retro** — reads telemetry, proposes process/instruction changes with evidence.
- **Human** — treasurer + kernel maintainer; flips mode; owns kernel/bench/holdout.

## 2. Current mode: bootstrap

- The lead may merge kernel, protocol, bench, and core changes.
- Verification is still mandatory on every change: typecheck, tests, and the relevant bench layer.
- No external issue intake, no external PR merges, no research publishing.
- Mode flips to `gated` only by the human (CONSTITUTION §4).

## 3. Change classes

| Class | Paths | Gate now (bootstrap) | Gate after baseline |
|---|---|---|---|
| Kernel | `kernel/`, `protocol/`, `bench/`, `ledger/`, constitution, `.github/` | lead merges + verify | human approval; loop cannot |
| Organism | `core/`, docs, `agents/`, `playbooks/`, `research/` | lead merges + verify | auto-merge if SPEC §5.3 passes |
| Process / instruction | `PROCESS.md`, `playbooks/`, `agents/` | lead + human review | linter + dev bench + reviewer |

[PROC-01] One cycle = one coherent change. Never mix instruction edits with feature code in one
commit. Instruction commits are atomic (one rule change) and tagged with the rule ID.

[PROC-02] Every pull request states: what changed, why, evidence (test/bench case), risk, and the
protected-path check result.

[PROC-03] Every behavior change includes a case that fails before and passes after.

[IMPL-01] Abort signals propagate to every tool, child process, and fetch. No work outlives its turn.

[IMPL-02] No module reads environment variables or hard-coded home paths at import time; one config
surface, injected.

[IMPL-03] Single definitions. Dead code is deleted, not commented out.

[REV-01] Reviewer must be a different model family from the implementer, is read-only, and cites
the architecture rule or spec clause for each finding.

[REV-02] Findings block merge until fixed or explicitly rebutted in writing with evidence.

## 4. Verification

- `pnpm verify` = typecheck + unit tests (contract, invariants, deterministic bench).
- Bench layer runs are recorded in `ledger/scorecards/`.
- A merge without a fresh scorecard entry is invalid once the bench exists.

## 5. Self-improvement of this workflow

- [PROC-04] At the end of every cycle the lead writes a short retro: what failed, what repeated,
  what to change. Recurring findings become candidate artifacts, weakest intervention first:
  test > rule/checklist > skill > prompt > roster/model change.
- [PROC-05] Any new rule cites its source (incident, review finding, or bench case) in
  `ledger/rules.jsonl`; rules without evidence are deleted by the linter.
- [PROC-06] Instruction files have token budgets. Adding text without removing some requires a
  recorded waiver with evidence.
- [PROC-07] Prune pass on a cadence: ablate old rules against the dev bench; delete rules whose
  removal costs nothing; flag rules past their verify date.
- [PROC-08] Instruction-only commits are bisectable; when the benchmark regresses, bisect the
  instruction commits first and name the culprit in the ledger.

## 6. Bootstrapping the process loop itself

Until `devbench/`, the linter, and the retro agent exist, the lead performs the retro manually at
phase boundaries and writes lessons into this file or `playbooks/` as part of the phase commit.
The human reviews. When the tools exist, the manual gate becomes the automated one.
