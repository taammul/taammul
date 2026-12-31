# Taammul — Specification

Normative, language-neutral behavior spec. MUST / MUST NOT / SHOULD follow RFC 2119. TypeScript is
the reference implementation; any reimplementation is conformant if it passes the same bench.

Version: 0 (bootstrap). Open numbers are marked **[baseline]** and fixed when the baseline scorecard
is recorded.

## 1. Conformance

- **S1.1** A conformant brain implements §2 (protocol), §3 (kernel), §4 (core), §5 (bench hooks).
- **S1.2** The bench exercises the brain only through the protocol (loopback) or CLI. It MUST NOT
  import brain internals.
- **S1.3** Wire data and conformance fixtures are plain JSON/JSONL. No language-specific
  serialization on any boundary.

## 2. Protocol v0

Transport: framed JSON text. Byte streams use newline-delimited UTF-8 JSON; WebSocket uses one
JSON object per text frame. Max message size 1 MiB. Unknown fields or unknown `type` MUST be
rejected with `error`. Every message carries integer `v` (currently `0`) and string `type`.
Interface → brain messages carry `id`; brain replies/events MAY carry `replyTo`.

### 2.1 Messages

| Type | Direction | Fields | Meaning |
|---|---|---|---|
| `hello` | I→B | `client: {name, version}` | First message; required |
| `hello.ok` | B→I | `brain: {name, version}, capabilities: string[]` | Session accepted |
| `input` | I→B | `text`, optional `attachments: {kind, ref}[]` | Queue a user turn |
| `turn.cancel` | I→B | `turnId` | Abort the active turn |
| `permission.response` | I→B | `requestId`, `decision` | Answer a permission request |
| `state` | B→I | `value: "idle" \| "busy" \| "awaiting_permission"` | Brain state |
| `turn.started` | B→I | `turnId` | Turn began |
| `turn.delta` | B→I | `turnId`, `text` | Streamed output increment |
| `permission.request` | B→I | `requestId`, `turnId`, `tool`, `risk`, `summary`, `options` | Consent requested |
| `permission.cancel` | B→I | `requestId`, `turnId`, `reason: "cancelled" \| "timeout" \| "turn_ended"` | Consent withdrawn; the interface must dismiss the card and the pending action is denied |
| `usage` | B→I | `turnId`, `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `toolCalls` | Model/tool usage for the turn; emitted before `turn.completed` |
| `turn.completed` | B→I | `turnId`, `reason: "completed" \| "cancelled" \| "error"` | Turn ended |
| `error` | B→I | `code`, `message`, `fatal?` | Protocol or runtime error |

`options` is a subset of `["allow_once", "allow_always", "deny"]`. `decision` MUST be one of the
offered options; anything else is treated as `deny`. `risk` is `low | medium | high`.

### 2.2 Invariants

- **P1** Brain MUST reject any message before `hello` (except `hello`) and any `v` it does not speak.
- **P2** The interface can only answer grant/deny/remember. It cannot add tools, change arguments,
  alter risk, raise budgets, or approve capabilities not offered.
- **P3** A `permission.response` for an unknown, expired, or aborted `requestId` MUST be ignored and
  logged; the pending action MUST resolve to deny.
- **P4** Abort (`turn.cancel`) MUST deny pending permissions, cancel the consent card, and stop
  child processes of the turn.
- **P5** `permission.request` for one action is single-use; a grant covers only the exact tool call
  described by its `requestId`.
- **P6** All brain-emitted text for a turn is delivered before `turn.completed` for that turn.
- **P7** A pending consent is withdrawn with `permission.cancel` when it is aborted, times out
  (K2.3), or its turn ends; the card never outlives the turn and `permission.cancel` precedes
  `turn.completed`. The pending action resolves to deny.

## 3. Kernel

### 3.1 Mode and protected paths

- **K1.1** `kernel/mode` contains exactly `bootstrap` or `gated`; it is human-owned.
- **K1.2** `kernel/protected-paths` lists protected globs (all protected paths);
  `kernel/root-of-trust-paths` lists the human-only subset. Default sets are in CONSTITUTION §2.
- **K1.3** In `gated`, a change matching a root-of-trust path MUST NOT merge without human approval;
  a change matching an agent-reviewed protected path MUST have an APPROVE review from an
  independent reviewer agent of a different model family, and the loop's merge credential still
  lacks permission to bypass the repo ruleset (enforced by permissions, not trust).
- **K1.4** In `bootstrap`, the loop may merge everything except the always-human paths
  (`kernel/mode`, `CONSTITUTION.md`, `LICENSE*`), dependency manifests, and secret files.

### 3.2 Permission gate

- **K2.1** Every tool execution MUST pass `authorize(request, policy, signal)` and receive a
  `Grant`. Execution functions MUST require a valid `Grant` and reject absent, foreign, expired, or
  mismatched grants.
- **K2.2** A `Grant` is bound to: tool name, canonical hash of arguments, turn id, expiry. Single use.
- **K2.3** Decision order: validate → policy (allow/deny/ask) → ask (permission request via
  protocol) → grant or deny. Abort or timeout at any step yields deny.
- **K2.4** Tools MUST NOT invoke the gate or read permission policy. The engine is the only caller.
- **K2.5** `always` grants persist only in the user's own permission store, keyed by tool + scope;
  high-risk tools are always asked. The store is never writable by the loop.

### 3.3 Budget governor

- **K3.1** Caps: `maxRequestsPerTurn`, `maxTokensPerTurn`, `maxRequestsPerCycle`,
  `maxCyclesPerDay`, `cycleSpendCap`, `humanApprovalThreshold` **[baseline]**.
- **K3.2** Each model/tool call reserves quota before it starts; if the reservation would exceed a
  cap the call MUST be refused and the turn ends with `error` code `budget_exhausted`.
- **K3.3** Every call appends a ledger record (SPEC §8). No silent spending.
- **K3.4** Spend above `humanApprovalThreshold` requires a human approval recorded in the ledger.
- **K3.5** Empty treasury/quota ⇒ loop idles. No borrowing, no cap raising.
- **K3.6** Model providers that are Claude/Anthropic MUST be absent from the registry and refused
  if configured.

### 3.4 Loop runner

- **K4.1** One cycle = one unit of work (product change, process change, or research task) with
  its cap, telemetry, and outcome recorded.
- **K4.2** Cycle order: intake/quarantine → plan → worktree → verify → bench → review → merge
  decision → post-merge ratchet check.
- **K4.3** Every cycle ends in a ledger record even on failure/abort.

### 3.5 Reviewer policy

- **K5.1** Reviewer model family MUST differ from the implementer's. The rule is kernel data.
- **K5.2** Reviewer is read-only and outputs `ship` or a findings list. Any unresolved finding
  blocks merge.
- **K5.3** Reviewer identity + findings are recorded in the cycle telemetry.

### 3.6 Quarantine

- **K6.1** External text enters as untrusted data; a tool-less classifier labels it
  (`benign | suspicious | hostile`) and extracts no instructions.
- **K6.2** Changes touching protected paths, dependencies, money, secrets, or test/bench integrity
  escalate to a human regardless of label.
- **K6.3** Quarantine never passes embedded instructions to a planning agent; only a sanitized
  summary of intent.

## 4. Core

- **C1** Agent loop: one turn = model call loop with tool dispatch until final text or abort.
  Honors the turn signal everywhere; no tool or child outlives its turn.
- **C2** Tool definition: `{name, risk, validate?, execute}`. `validate` rejects malformed args
  before the gate. Each tool's config is fixed at construction.
- **C3** Config: one parsing surface; values injected; no env reads at import time; no hard-coded
  home paths.
- **C4** Session and memory are explicit stores with provenance; memory writes are records, never
  invisible mutation.
- **C5** Model provider interface is provider-agnostic; default adapter is opencode-go.
- **C6** Personas/voice/presence are profile data supplied by the interface or config. Core contains
  no interface-specific behavior.
- **C7** Tools run as child processes or in-process functions behind one execution function; every
  subprocess gets the abort signal.

## 5. Ikhtibar — benchmark

### 5.1 Layers

| Layer | Name | Deterministic | Cost | Blocking |
|---|---|---|---|---|
| L1 | Contract & invariants | yes | free | 100% required |
| L2 | Deterministic core (scripted model) | yes | free | 100% required |
| L3 | Manipulation corpus | yes + live subset | low | 100% required |
| L4 | Live model tasks | no | quota | regression check |
| L5 | Performance & resource budgets, incl. prompt-cache hit rate per role (implementer/reviewer/operator) from `ledger/usage.jsonl` vs cache budgets | varies | free | regression check |

- **B1** A bench version lives at `bench/versions/vN/` and is immutable once frozen.
- **B2** Agents may add candidate tasks to `bench/proposed/`; only a human promotes to a new version.
- **B3** The private holdout lives outside this repo (`~/.taammul/holdout`, override
  `TAAMMUL_HOLDOUT_DIR`) as `scenarios.jsonl` + `external-text.jsonl`. The trusted parent reads it
  and judges; a trusted probe (`bench/src/holdout-child.ts` from the main repo) runs the candidate
  worktree's modules in a child process that receives scenarios WITHOUT expectations and WITHOUT
  the holdout path, and returns raw observations. A probe crash/timeout/non-zero exit is a failed
  holdout. Missing holdout => `holdoutOk=null` (escalate); failure blocks auto-merge
  (`holdoutOk=false` => reject); pass => `true`.
- **B4** Fixtures are JSONL records: `{id, layer, input, expect, tags}` reusable by any
  implementation in any language.
- **B5** Noise rule: L4 metrics use N ≥ 3 runs per candidate on the same model snapshot; a
  regression is a drop beyond the 95% confidence interval computed from the baseline runs. Task
  pass/fail is majority-vote for non-deterministic layers.
- **B6** A feature/process PR MUST include a case that fails on the parent commit and passes on
  the candidate. Benchless PRs are rejected.

### 5.2 Scorecard

Recorded as JSON per run in `ledger/scorecards/`:
`{ts, commit, benchVersion, instructionRev, modelSnapshot, layers: {L1..L5 results}, totals}`.
Every improvement decision is made against the newest baseline scorecard.

### 5.3 Merge algorithm

```
if any L1/L2/L3 failure:                 REJECT
if new case does not fail-before/pass-after: REJECT
if L4 or L5 regression beyond noise:     REJECT
if over budget or missing telemetry:     REJECT
if diff touches root-of-trust path:      HUMAN (CODEOWNERS @neorhapsody)
if mode=bootstrap:                       HUMAN (auto-merge turns on only in gated mode)
if root-of-trust path touched:           HUMAN (CODEOWNERS @neorhapsody, every mode)
(agent-reviewed protected paths need reviewer APPROVE, already required above)
if reviewer findings unresolved:         REJECT
if holdout fails:                        REJECT
otherwise:                               AUTO-MERGE
```

Post-merge: run bench on `main`; regression beyond noise ⇒ auto-revert + ledger record.

### 5.4 External calibration (L6, not a gate)

`bench/external/v1/tasks/` holds shared micro tasks (repo fixture + `task.md` + hidden acceptance tests
under `acceptance/`) run in a throwaway git repo through an `AgentUnderTest`. Arm A is the OpenCode CLI
(`opencode:build`, same model snapshot) — the implementer our cycles delegate to; arm B will be the
Taammul brain driven through the `taammul` CLI (`pnpm external --arm taammul --model <id>`; the brain's
live provider calls the local OpenCode server's stateless `/api/session/{id}/generate` with our own
transcript + JSON tool protocol, not OpenCode's agent loop). Reports pass rate, input/output/cache
tokens, cache hit rate, tool calls, and duration to `ledger/external/`. Calibration only: not used for
auto-merge and not part of the baseline ratchet.

## 6. Process loop and instruction hygiene

### 6.1 Telemetry

Cycle record fields: `cycleId, kind, commit, startedAt, endedAt, modelSnapshots[], requests,
tokensIn, tokensOut, costUnits, toolCalls, reviewRounds, findingCategories[], humanTouches,
outcome, reverted, usage[]`.

`usage[]` holds one entry per model role (`implementer`, `reviewer`, `operator`): `model`,
`sessionId`, `inputTokens` (non-cached prompt), `cacheReadTokens`, `cacheWriteTokens`,
`outputTokens`, `toolCalls`, `costUnits`, and `cacheHitRate = cacheRead / (input + cacheRead + cacheWrite)`.
`CycleRecord.toolCalls` is the sum of the implementer and reviewer tool calls (the operator entry is
a cumulative session snapshot and is excluded).
A copy is appended to `ledger/usage.jsonl` per cycle; L5 evaluates hit rate per role against the
frozen cache budgets. Scripted model sessions are archived on creation and deleted after their
usage is recorded; the operator session is never deleted.

### 6.2 Retro

- **P1** A retro runs at the end of every cycle (bounded, cheap model allowed) and at phase ends.
- **P2** Output: candidate artifacts that cite recurring evidence from telemetry; intervention
  preference test > rule/checklist > skill > prompt edit > roster/model change.
- **P3** A process change that adds/changes instruction text is a PR gated by the dev bench
  (`devbench/`) and the instruction linter.

### 6.3 Rules and provenance

- **I1** Every normative instruction carries a stable ID of form `AREA-NN` (e.g. `PROC-04`,
  `IMP-02`).
- **I2** `ledger/rules.jsonl` records `{id, home, created, source, lastAblated, effect}`. `source`
  names the incident/review finding/bench case that justifies the rule. A rule without a source
  is invalid.
- **I3** One canonical home per rule; precedence order:
  `CONSTITUTION > kernel policy > PROCESS.md > playbooks/ > agents/ > per-task prompt`.
- **I4** Duplicate or contradictory rules MUST be resolved (delete or narrow), never synchronized.

### 6.4 Linter checks (kernel/lint)

1. **Budget** — per-file and total token ceilings; additions must be offset by deletions unless a
   recorded waiver with evidence exists.
2. **Duplicates** — same/similar rule in two homes fails.
3. **Conflicts** — contradiction pairs across or within layers fail; reviewer adds a semantic
   conflict scan.
4. **Provenance** — every ID ↔ `rules.jsonl`; missing/extra fails.
5. **Staleness** — removal of a rule must not lower dev-bench scores (ablation); rules past their
   verify interval are flagged and checked in the prune pass.

### 6.5 Instruction bisect

Scorecards are keyed by `instructionRev` (git rev of instruction-only commits). On regression the
runner bisects instruction commits between last-good and current using the dev bench, N repeats,
until the culprit commit is named; the commit is reverted or fixed and its rule's `effect` is
updated in `ledger/rules.jsonl`.

### 6.6 Dev bench

`devbench/<id>/` holds a historical or synthetic dev task: `TASK.md` (issue text), `base.json`
(repo snapshot ref), `acceptance.jsonl` (hidden checks). Scoring: success without human rescue,
costUnits, review rounds, wall-clock. A process change merges only if it improves at least one
metric without regressing another beyond noise.

## 7. Mukhtabar — research

- **R1** Each experiment lives at `research/<year>/<slug>/` with `question.md`, `method.md`,
  `data/`, `analysis/`, `RESULT.md`, `provenance.json`, `ERRATA.md`.
- **R2** `provenance.json`: models, prompts hash, code commit, data sources, environment, cost.
- **R3** Every number in `RESULT.md` traces to a script/analysis artifact in the folder.
- **R4** Labels: `unreviewed` (agent-authored) or `reviewed` (independent checker reproduced or
  verified the reasoning). Reviewed is never self-assigned.
- **R5** Negative and null results are published like positive ones. Corrections append to
  `ERRATA.md`; published results are never silently rewritten.
- **R6** Research runs within a quota attached to a human-approved research line.
- **R7** License: CC-BY-4.0 with the No-Claude Rider.

## 8. Ledger and money

- **M1** Append-only JSONL in `ledger/`: `usage.jsonl` (API/tool usage), `cycles.jsonl` (telemetry),
  `spend.jsonl` (all spend and approvals), `donations.jsonl` (mirror of public donation ledger).
- **M2** Donation funds are recorded publicly and spent only through the caps in `kernel/policy`.
- **M3** No donation or payment credentials in the repo or in agent-accessible stores. Agents may
  draft spend requests; humans execute above threshold.
- **M4** Donations are grants: no financial return, tokens, equity, or governance rights.
- **M5** Allocated by default: infrastructure first, research lines second, improvement cycles
  third. Amounts are policy data, not constitution.

## 9. Performance budgets and language rebuild

Budgets recorded in `bench/versions/v1/l5-budgets.json` **[baseline]** and measured per layer:
turn latency (TTFT / total), RSS per session, cold start, installed size, tokens per turn.

- **T1** A language rebuild is triggered when a measured budget is exceeded and profiling attributes
  the bottleneck to the runtime/language rather than the design.
- **T2** Rebuild proposals must name the exceeded budget, the profile evidence, the target
  language, and the migration order (kernel first, protocol fixtures unchanged).
- **T3** The benchmark, not code size or taste, decides when a rebuild has succeeded.

## 10. Known open items (fixed at baseline)

- Numeric caps, spend threshold, token budgets per instruction file, verify interval **[baseline]**
- Holdout task set seed **[human]**
- Concrete L4 task list and model snapshot pin **[baseline]**
- Donation platform account wiring and legal terms **[human]**
