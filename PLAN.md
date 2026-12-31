# Taammul — Plan

Current mode: **gated** — flipped by the human owner on 2026-12-31 after the pre-gate checklist was complete. Auto-merge is now enabled for organism changes that pass every gate; protected paths remain human-only (the cycle bot is a non-admin collaborator and cannot bypass branch protection/CODEOWNERS).

## Phase 0 — Bootstrap (now)

Goal: everything the gate needs to exist, built by the developer agent with the human watching.

- [x] Name, org, repo, governing docs, license + No-Claude Rider
- [ ] Decide remaining defaults: model adapter (opencode-go), IDE protocol (ACP), donation platform
      (Open Collective + GitHub Sponsors), bot account, holdout storage
- [x] Kernel skeleton + tests: mode, policy, gate (single-use grants), budget governor,
      protected-paths manifest, reviewer policy, quarantine classifier, merge decision, cycle runner
- [x] Local loop ports: git worktree isolation, commit/diff, local merge with conflict rollback,
      verify + bench + reviewer hooks, append-only cycle ledger
- [x] Private holdout wired: private repo `taammul/holdout` cloned to `~/.taammul/holdout`
      (8 scenarios + 11 external-text cases), runner via `verifyHoldout`/`holdout-cli.ts`
- [x] Bootstrap keeps auto-merge off: a clean cycle escalates until the human flips to `gated`
- [x] Protocol v0: validators, conformance fixtures, NDJSON framing, headless loopback adapter (JSON Schema pending)
- [x] Core skeleton: agent loop, tool interface, scripted model provider, protocol-facing brain (deterministic tests)
- [x] Ikhtibar v1 frozen (deterministic): L1 contracts, L2 scenarios, L3 manipulation corpus +
      protocol attacks + quarantine classifier, L5 provisional budgets; runner, compare, CLI
- [x] Scorecard on `main`, repeatable and green; baseline recorded (`ledger/scorecards/baseline.json`)
- [x] L4 live-model task set + provider (`live-tasks.jsonl`, `pnpm bench --live`; live scorecard recorded; default/CI bench still skips L4)
- [x] Tool-call telemetry (`toolCalls` per role from session export; `CycleRecord.toolCalls` = implementer + reviewer)
- [ ] Implementer + independent reviewer wired to models; first real cycle end to end
- [ ] Rollback drill: bad change caught by bench and auto-reverted
- [x] CODEOWNERS on protected paths; main branch protection (required `verify` check, PRs for
      non-admins, code-owner review on protected paths; admin bypass while pre-gated)
- [ ] PR-only bot account/token + loop runner through PR flow (needs a separate machine identity)
- [x] Private holdout seeded (human-owned repo `taammul/holdout`, local `~/.taammul/holdout`)
- [x] Human flips `kernel/mode` → `gated` (2026-12-31)

Baseline = all boxes checked and CONSTITUTION §4 criteria (1)–(7) satisfied.

## Phase 1 — First gated loop (human-paced)

- [ ] Issue intake with quarantine → sanitized proposal → worktree build → verify → bench →
      reviewer → PR. Auto-merge only when SPEC §5.3 passes.
- [ ] Post-merge ratchet on `main` with auto-revert
- [ ] Ledger writes for every cycle (usage, telemetry, scorecards)
- [ ] Couple of small real features to prove the loop end to end

## Phase 2 — Process loop

- [x] External calibration arm A (OpenCode baseline): 3 micro tasks with hidden acceptance tests;
      runner `pnpm external --arm opencode`; report in `ledger/external/` (3/3, 76.2% cache hit, 9 tool calls, 28.0s, ~79.8k prompt tokens)
- [x] External calibration arm B (Taammul brain via CLI): live provider (stateless OpenCode gateway),
      coding tools, `taammul run` CLI (repo taammul/taammul-cli); report (3/3, 61.3% cache hit, 9 tool calls, 22.3s, ~12.9k prompt tokens)
- [x] Telemetry → retro step at cycle end (ledger/retro.jsonl, `pnpm retro`); candidate process changes as PRs
- [x] `devbench/` seeded: path-sandbox-bug, cache-hit-rate-denominator, require-regression-test; repeats (N=3), coverage tags (`devbench/v1/coverage.json`)
- [x] Instruction linter live (budget, duplicates, conflict, provenance, staleness); ablation tooling `pnpm ablate` (coverage-gated, repeats)
- [x] First valid ablation: PROC-03 load-bearing (require-regression-test pass rate 0.67 -> 0.00 without it, N=3); uncovered rules skipped, not pruned
- [x] Protected paths split (2026-12-31, human-approved amendment): root-of-trust (`kernel/root-of-trust-paths`) human-only; rest of kernel/protocol/bench/src/ledger/scripts agent-reviewed (independent reviewer APPROVE + gates)
- [x] Independent PR reviewer agent (`node --import tsx scripts/review-pr.ts <pr>`): fresh kimi review, APPROVE/REQUEST_CHANGES review + decision card, ledger/reviews.jsonl; verified on probe PR #8/#9
- [x] Second reviewer app "Taammul Reviewer" (id 6480434): creator via `node --import tsx scripts/setup-reviewer-app.ts` manifest flow; operator cannot approve its own PRs (422 verified)
- [x] PR flow runs the independent reviewer before merge; root-of-trust PRs still need human code owner; `node --import tsx scripts/land-ledger.ts` routes ledger bookkeeping through reviewed PRs
- [ ] Instruction bisect + scorecards keyed by instruction revision
- [x] `playbooks/` populated from retro lessons (PB-01..PB-03)

## Phase 3 — Sustenance and research

- [ ] Donation page live (Open Collective + GitHub Sponsors), ledger mirror, terms
- [ ] Budget policy: caps, approval threshold, idle-when-empty
- [ ] Mukhtabar experiment 001: process/bench measurement baseline
- [ ] Research lines proposed; funded micro-experiments (e.g. DSL, tiny router model) only when
      quota/treasury allows
- [ ] Cycle report published (scorecard deltas, ledger, accepted/rejected changes)

## Phase 4 — Interfaces on the protocol

- [ ] `hud-harness` ported to a Taammul protocol profile (daemon core extracted; HUD keeps TCC)
- [ ] `taammul-tui` (stdio adapter)
- [ ] `taammul-ide` (ACP adapter)
- [ ] Cross-repo contract tests pinned by protocol version

## Phase 5 — Rebuild when justified

- [ ] Track L5 budgets over time; when a language/runtime bottleneck is measured, open a rebuild
      proposal (SPEC §9) — same bench, same fixtures, new implementation.

## Milestones

| # | Name | Status |
|---|---|---|
| M0 | Docs, license, scaffold | in progress |
| M1 | Kernel + protocol v0 + bench v1 baseline | pending |
| M2 | Gated auto-merge loop | pending |
| M3 | Process loop + instruction hygiene | pending |
| M4 | Donations + Mukhtabar publishing | pending |
| M5 | First interface on protocol | pending |
