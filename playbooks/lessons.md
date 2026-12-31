# Playbooks — lessons

Accumulated, versioned lessons from real cycles. Every rule needs evidence in `ledger/rules.jsonl`.

- [PB-01] A test that fails only in CI: reproduce with a shallow clone (`fetch-depth: 1`) before
  touching code — the failure is often missing git history, not a bad candidate.
- [PB-02] Before blaming a candidate for a red check, confirm the same check on the trusted base;
  main CI was already red while a PR took the blame.
- [PB-03] Devbench single runs are noisy: a pass-set flip between runs is not evidence a rule
  matters. Repeat tasks (N>=3) before any ablation-based pruning.
