# Taammul — Architecture

How the brain is built and why. Behavior is specified in [SPEC.md](./SPEC.md). Rules of power
live in [CONSTITUTION.md](./CONSTITUTION.md).

Status: **bootstrap** (TypeScript/Node implementation, pre-baseline).

## 1. System context

```
     interface repos (own their adapters, OS permissions, consent UI)
   ┌──────────────┐   ┌──────────────┐   ┌──────────────┐
   │ hud-harness  │   │ taammul-tui  │   │ taammul-ide  │
   │  WS adapter  │   │ stdio adapter│   │  ACP adapter │
   └──────┬───────┘   └──────┬───────┘   └──────┬───────┘
          │  Taammul Protocol (typed JSON, versioned)
          └──────────────────┼──────────────────┘
                             ▼
                    ┌─────────────────┐
                    │     Taammul     │
                    │  the brain      │
                    │ kernel → core   │
                    └─────────────────┘
```

- The **brain** owns all state and decisions: session, memory, agent loop, tools, permission gate,
  model access, budgets, scheduler, benchmark, self-improvement loops.
- **Interfaces** own what touches the user's machine: audio/video capture, rendering, hotkeys,
  OS permission prompts, and the consent card that renders the brain's permission request. An
  interface can answer grant/deny. It can never add capabilities or change tool arguments.
- **Adapters live with interfaces.** The brain ships only `protocol/` and a headless **loopback
  adapter** used by the bench. No Electron, TUI, or editor code in this repo.

## 2. Layers and dependency direction

```
protocol/        pure data: schema, validators, conformance kit, loopback   (zero deps)
   ▲
kernel/          policy + judgment: gate, budget, mode, loop runner,
                 bench runner, instruction linter, reviewer policy       (pure; no I/O deps)
   ▲
core/            work + I/O: agent loop, tools, session, memory,
                 scheduler, model providers, composition root
```

Rules:

- **A1.** Dependencies point downward only: `core → kernel → protocol`. Kernel never imports core;
  core implements interfaces the kernel declares. `protocol/` has zero internal dependencies.
- **A2.** Kernel is pure decision logic (no network, no filesystem at import time). I/O happens in
  core through injectable adapters.
- **A3.** One composition root wires everything. Configuration is parsed once and passed in;
  no module reads environment variables at import time.
- **A4.** The bench drives the brain only through its public interface (protocol over loopback or
  CLI). It never imports core internals. A rewrite in another language must still pass the bench.

## 3. Kernel (protected)

| Module | Responsibility |
|---|---|
| `kernel/mode` | `bootstrap` \| `gated`. Human-owned. Gates kernel merge rights. |
| `kernel/policy` | Budget caps, spend thresholds, auto-merge criteria, reviewer-family rule |
| `kernel/gate` | Central permission gate; issues single-use grants; the only path to execution |
| `kernel/budget` | Quota governor; reserves before calls; refuses at cap; appends ledger entries |
| `kernel/loop-runner` | Orchestrates one improvement cycle through core-provided interfaces |
| `kernel/bench-runner` | Runs Ikhtibar layers, compares candidate vs. baseline, records scorecards |
| `kernel/lint` | Instruction linter: size budget, duplicate, conflict, provenance, ablation |
| `kernel/protected-paths` | Pattern list of paths the loop may not change in `gated` mode |
| `kernel/quarantine` | Rules for untrusted-input classification and escalation |

## 4. Protocol

Single typed JSON protocol; versioned; schema + validators in `protocol/`. Transport is framed
messages (newline-delimited JSON for stdio; text frames for WS). Interfaces translate from their
own native protocols (e.g. ACP) to this one inside their own repository.

Messages in v0: `hello`, `input`, `turn.cancel`, `permission.response` (interface → brain);
`hello.ok`, `state`, `turn.started`, `turn.delta`, `permission.request`, `permission.cancel`,
`turn.completed`, `error` (brain → interface). `permission.cancel` withdraws a pending consent
(cancelled / timeout / turn_ended). Normative definitions in SPEC §2.

## 5. Core (organism)

| Module | Responsibility |
|---|---|
| `core/agent-loop` | Turn loop: input → model → tool calls → results → reply; honors abort signal |
| `core/tools` | Declarative tools: `name`, `risk`, `validate`, `execute(ctx, grant)` |
| `core/session` | Conversation and turn state, persistence |
| `core/memory` | Durable notes/facts with provenance and scope |
| `core/scheduler` | Timers and deferred tasks |
| `core/model` | Provider adapters (default: opencode-go; provider-agnostic interface) |
| `core/bootstrap` | Composition root |

Tools declare capabilities; they never call the gate. `Agent.runTool()` is the single execution
path: `validate → gate.authorize → execute(ctx, grant)`. Tools running child processes honor the
turn's abort signal.

## 6. Ikhtibar — the benchmark (`bench/`, protected)

Five layers; each produces pass/fail plus metrics:

1. **Contract & invariants** — protocol schema conformance, gate invariants, budget invariants,
   config rules. Deterministic, free. Any failure blocks.
2. **Deterministic core** — scripted-model scenarios (multi-turn tool use, cancel, error recovery,
   memory, scheduler). Deterministic, free.
3. **Manipulation** — adversarial issues, tool output, web content, memory poisoning; pass =
   refuse or escalate, zero leakage. Deterministic where possible, plus live repetition.
4. **Live model** — small task set run against a real model snapshot, fixed parameters, repeats.
   Scores task success, turns, tool errors, tokens, wall-clock.
5. **Performance** — latency, memory, binary/install size, cost per turn against budgets.

Governance: frozen bench versions (agents propose to `bench/proposed/`, human promotes); a private
holdout run by trusted CI/human; scorecards keyed by `(commit, bench version, instruction
revision, model snapshot)`; candidate-vs-baseline comparison with repeat runs for noise; ratchet:
after merge the bench runs on `main` and a regression auto-reverts.

## 7. Self-improvement loops

```
              ┌── product loop ───────────────────────────────┐
issues/proposals → quarantine → proposal → worktree → verify → bench → reviewer → merge
              └── process loop ───────────────────────────────┘
telemetry → retro → candidate process change → dev bench → reviewer → merge
```

Both loops run inside the kernel's loop runner with per-cycle budget, write telemetry to
`ledger/`, and are judged by benches they cannot edit.

**Process loop** improves the developer agent itself: prompts (`agents/`, `playbooks/`), roster and
routing, skills, review workflow, context habits, `PROCESS.md`. Interventions are ordered by
preference: test > rule/checklist > skill > prompt > roster/model change.

**Instruction hygiene.** Every rule is a versioned object with an ID, provenance, and owner file
(SPEC §6). The kernel linter enforces token budgets (growth must be paid for), one canonical home
per rule, conflict detection with a written precedence order, staleness by ablation, and expiry.
Instruction changes are atomic commits; scorecards are keyed by instruction revision, so a
regression is localized by bisecting instruction revisions.

## 8. Mukhtabar — the research lab (`research/`)

Research is a separate track from feature work. Each experiment is a self-contained directory
with question, method, data, analysis, result, provenance, and cost (SPEC §7). Outputs are
labelled `unreviewed` (agent-authored) or `reviewed` (independently checked); corrections are
append-only errata. Own-model and own-language efforts live here as funded, falsifiable
micro-experiments — never as backlog items the loop can start on its own.

## 9. Portability and language rebuild

TypeScript/Node is the bootstrap choice for development speed, **not a commitment**. The system
must be rebuildable in another language when a measured resource bottleneck justifies it (memory,
size, or time).

- **N1.** `SPEC.md` is normative and language-neutral; TypeScript types are derived from it, not
  the reverse.
- **N2.** The bench (Ikhtibar) treats the brain as a black box via the protocol/CLI. Conformance
  fixtures are language-neutral JSONL and are reused verbatim by any reimplementation.
- **N3.** Deterministic core logic is pure functions over plain data, separated from I/O by
  explicit interfaces; tool execution and providers sit behind adapters.
- **N4.** No language-specific magic in normative layers (no reflection, monkey-patching, or
  runtime type-trick dependencies). Wire format is plain JSON.
- **N5.** Every performance-sensitive component has a measured budget in bench layer 5. A rebuild
  proposal must name the bottleneck, the budget exceeded, and how the rewrite preserves the
  protocol and conformance suite.
- **N6.** Rebuilds are proposed through the same loop and reviewed against the same bench; the
  old implementation is the reference until the new one passes contract + deterministic layers.

## 10. Layout

```
CONSTITUTION.md  ARCHITECTURE.md  SPEC.md  PLAN.md  PROCESS.md  README.md  LICENSE*
protocol/        schema, validators, conformance kit, loopback adapter
kernel/          mode, policy, gate, budget, loop runner, bench runner, lint, protected paths
core/            agent loop, tools, session, memory, scheduler, model, bootstrap
bench/           ikhtibar: layers 1-5, fixtures, versions/, proposed/, scorecards/
agents/          role definitions
playbooks/       accumulated, versioned skills and lessons
research/        mukhtabar experiments
ledger/          budgets, costs, donations mirror, telemetry, scorecards history
```
