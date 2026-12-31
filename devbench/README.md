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
pnpm devbench --arm taammul --model opencode-go/deepseek-v4.1-flash        # current instructions
pnpm devbench --arm taammul --drop-rule PROC-09                            # ablation run
pnpm devbench --arm taammul --instructions-file candidate.md --baseline <report.json>
```

- Default instructions = `PROCESS.md` + `playbooks/**/*.md`.
- `--drop-rule ID` (repeatable) removes one `[ID]` rule block for ablation runs.
- `--baseline <report.json>`: compare against a previous report; candidate must not turn any baseline-passing task into a
  failure; if the pass set is unchanged, total tokens may not grow by more than 10%. Newly passing
  tasks count as improvements.
- Reports are written to `ledger/devbench/`.

A process/instruction change is proposed only with a devbench delta + reviewer; pruning
(PROC-07) deletes a rule when removing it costs nothing on the devbench. Running real tasks consumes
model quota, so use the `$10` plan deliberately.
