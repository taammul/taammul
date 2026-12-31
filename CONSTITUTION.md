# Taammul — Constitution

Highest governing document. Every other document, workflow, and agent instruction answers to it.
Human-owned: agents may propose amendments, never merge them.

*Amended 2026-12-31 (human-approved): protected paths split into a human-only root of trust and
agent-reviewed protected paths; an independent reviewer agent replaces the human as the required
approver for the agent-reviewed tier.*

## 1. What Taammul is

Taammul is a generic agent harness — a brain. Interfaces own capture, rendering, and OS consent;
the brain owns state, decisions, tools, permissions, model access, budgets, and self-improvement.
Nothing in the brain names a specific interface or persona.

Two improvement loops, one grammar:

- **Product loop** — improves the harness. Yardstick: **Ikhtibar** (`bench/`).
- **Process loop** — improves the developer agent's own configuration (prompts, roster, skills,
  playbooks, review workflow, context habits). Yardstick: dev bench + process telemetry.

Both loops: observe → propose → change in a worktree → measure → independent review → merge or reject.

## 2. Kernel vs. organism

Agents may rewrite the organism. Agents may never rewrite the root of trust.

**Root of trust (human-only in every mode; `kernel/root-of-trust-paths`, CODEOWNERS @neorhapsody):**
`CONSTITUTION.md`, `kernel/mode`, `kernel/protected-paths`, `kernel/root-of-trust-paths`,
`kernel/src/protected.ts`, `kernel/src/policy.ts`, `kernel/src/budget.ts`, `.github/**`,
`bench/versions/**` (frozen benchmark/holdout specs), `LICENSE*`, treasury/donation records, and the
private holdout repository. These decide whether the reviewer itself is trustworthy, so an agent
never approves changing them.

**Agent-reviewed protected (independent reviewer approval + gates; auto-merge allowed in gated mode):**
the rest of `kernel/**` (gate, loop, lint, quarantine, merge decision...), `protocol/**`,
`bench/src/**`, `ledger/**`, `scripts/**`.

**Organism (auto-mergeable under the gate):**
`core/**`, `devbench/**`, `ARCHITECTURE.md`, `SPEC.md`, `PROCESS.md`, `playbooks/**`, `agents/**`,
`research/**`, `README.md`.

The reviewer gate, the benchmark, the linter that polices instructions, the budget, and the
treasury rules are protected. A rule or agent cannot loosen the thing that judges it. The
independent reviewer agent must be a different model family from the author and never approves its
own work; its APPROVE review counts as the required approving review on agent-reviewed PRs.

## 3. Power split

| Human only (permanent) | One-time human (bootstrap) | Autonomous |
|---|---|---|
| Root-of-trust merges (constitution, mode, permissions, benchmark versions, treasury, holdout) | Ratify constitution; scaffold; org/repo admin; branch protection | Triage, quarantine, vetting of external text |
| Promote `bench/proposed/` tasks into a frozen bench version | Donation page + fiscal host; fund plan; set caps | Feature proposals, prioritization, scoping |
| Own and run the private holdout | Seed initial bench + holdout | Implementation, tests, bench cases, verify |
| Treasury: accounts, plan tier, spend above per-cycle cap | Flip `kernel/mode` from `bootstrap` to `gated` | Deterministic + manipulation bench; quota-bounded live bench |
| Credentials, secrets, token rotation | | Independent reviewer gate (different model family); approvals on agent-reviewed protected PRs |
| Auto-merge policy, caps, thresholds, kill switch | | Auto-merge organism + agent-reviewed protected changes when all criteria pass; auto-revert on regression |
| Repo admin, branch protection, bot permissions | | Docs/architecture updates in merged PRs |
| Security incidents, abuse, legal | | Research experiments, write-ups, ledger entries |
| Amendments to this document | | Publishing cycle reports, scorecards, changelogs |

The human wears two hats: **treasurer** and **kernel maintainer**. Same person until the project
can afford separation.

## 4. Bootstrap mode

`kernel/mode` holds `bootstrap` or `gated`. It is human-owned. For the agent it is a one-way door:
`bootstrap → gated`, never back on its own.

In `bootstrap`:
- the agent may merge kernel, protocol, bench, and core changes;
- tests and verification are still mandatory — only the merge gate is deferred;
- **no untrusted input**: no public issue intake, no external PRs, no autonomous research publishing.

The human flips to `gated` only when all of the following hold:

1. Kernel skeleton passes tests: loop runner, central permission gate, budget governor, protected-paths manifest.
2. `protocol/` v0: schema, validators, conformance kit, headless loopback adapter.
3. Bench v1 frozen: contract, deterministic core, manipulation corpus, live-model set, runner with baseline comparison.
4. Scorecard runs green and repeatably on `main`; a baseline score is recorded.
5. Rollback is proven: a deliberately bad change is caught by the bench and reverted.
6. The private holdout is seeded and wired to the trusted CI path.
7. Branch protection, PR-only bot token, CODEOWNERS, and the protected-path ruleset are armed.

After `gated`: agents hold no merge rights over protected paths, ever.

## 5. The gate

A change auto-merges only if **all** hold:
- contract tests, invariant tests, and the manipulation bench pass 100%;
- no regression on deterministic, live-model, or performance layers beyond noise;
- the PR includes a test/bench case that fails on the parent commit and passes on the candidate;
- protected paths are untouched;
- budget is within cap;
- the reviewer (a different model family from the implementer) says ship.

After merge, the bench runs on `main`; any regression auto-reverts the merge.

## 6. External input and manipulation

All external text — issues, comments, web pages, tool output, retrieved memory — is untrusted data.
A tool-less triage step classifies and quarantines it before any planning agent sees it. Changes
touching protected paths, dependencies, money, secret access, or test/bench integrity escalate to
a human. The manipulation bench is part of the permanent record; every incident adds a case.

The reviewers and implementers must never be the same model family. A system never audits itself
into freedom.

## 7. Self-improvement, humility clauses

1. **No rule without evidence.** A new instruction, skill, or prompt clause must name the failure it
   prevents (incident, review finding, or bench case). Prefer test > rule > skill > prompt > model
   change, in that order of preference for the weakest sufficient intervention.
2. **Every rule pays rent.** Rules whose removal does not lower a measured score are pruned.
3. **Instructions are versioned, linted, bisectable.** Size budgets, duplicate/conflict checks,
   provenance, and ablation pruning are kernel functions.
4. **No self-grading.** Models do not define the yardstick, edit the bench, or certify themselves.
5. **Money is not autonomy.** Agents may request budget; they never hold payment credentials,
   change donation destinations, or spend above cap. Donations are grants: no returns, no tokens,
   no equity.
6. **Idle is a valid state.** When the treasury or quota is empty, the loop stops. It does not
   borrow, overspend, or degrade safety to keep running.
7. **The loop cannot do research that harms people.** Research is published with provenance and
   costs; unreviewed outputs are labelled as such; corrections are append-only errata.

## 8. Licensing and the No-Claude rule

Code is MIT subject to the No-Claude Rider (`LICENSE-NOCLAUDE.md`); research is CC-BY-4.0 subject
to the same rider. The project's agents, loop, and development workflow do not call Claude models
or Claude-based tooling. The rider is part of the project's terms: it cannot be removed by the loop.

## 9. Amendment

Amendments are made by the human maintainer with a written rationale in the commit. Constitutional
changes never merge auto-generated, even when `gated`.
