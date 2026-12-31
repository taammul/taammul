# Devbench

Small repo tasks with hidden acceptance tests used to evaluate **process / instruction changes**
(SPEC §6.6): old vs new `PROCESS.md`/`playbooks`/`agents` instructions, and rule ablation for the
prune pass (PROC-07). Not a merge gate; a calibration tool for the process loop.

## Task format (`v1/tasks/<id>/`)

- `task.md` — what the agent sees.
- `repo/` — fixture copied into a throwaway git repo (initial commit).
- `acceptance/*.test.mjs` — hidden Node tests copied in only after the agent finishes; pass = all green.

The instruction bundle under test is written into the task repo as `AGENTS.md`, which both the
Taammul brain (`brain-cli`) and OpenCode read.

## Usage

```sh
pnpm devbench --arm taammul --model opencode-go/deepseek-v4.1-flash --repeats 3   # baseline
pnpm ablate --rules PROC-03 --baseline ledger/devbench/<report>.json --repeats 3  # ablation run
pnpm devbench --arm taammul --instructions-file candidate.md --baseline <report.json> --repeats 3
```

- Default instructions = `PROCESS.md` + `playbooks/**/*.md`.
- `--repeats N` runs every task N times; results are pass rates per task, not single-run flips
  (PB-03: single runs are too noisy for pruning).
- `--drop-rule ID` (repeatable) removes one `[ID]` rule block for ablation runs.
- `--baseline <report.json>`: no task may lose pass rate; if pass rates are identical, mean
  tokens/run may not grow by more than 10%. Higher pass rates count as improvements.
- `ledger/devbench/` holds reports; `ledger/ablations.jsonl` holds ablation runs.
- `devbench/v1/coverage.json` maps task ids to the rule ids they exercise. `pnpm ablate` only runs
  (and only can prune) rules with coverage; uncovered rules are recorded as `uncovered` and
  skipped. Current coverage: `require-regression-test` -> `PROC-03`.
- Ablation result (2026-12-31, N=3): removing `PROC-03` drops `require-regression-test` pass rate
  0.67 -> 0.00 => `load_bearing`; `IMPL-03` uncovered (skipped). No rules pruned.

Running real tasks consumes model quota, so use the `$10` plan deliberately.
