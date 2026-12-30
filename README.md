# Taammul

**Taammul** (تأمّل — "reflection, deliberation") is a self-improving agent harness: the brain.
Interfaces — a voice/face HUD, a TUI, an IDE client — connect to it over a typed protocol.
The brain owns decisions, session state, tools, permissions, memory, model access, budgets,
and the two loops that improve the harness and the agents that build it.

> **Status: bootstrap.** The kernel is being built; the benchmark baseline does not exist yet.
> Untrusted issue intake and autonomous research publishing are **off** until the baseline is
> reached and the human maintainer flips the mode. See [PLAN.md](./PLAN.md).

## Names

| Name | Meaning | Role |
|---|---|---|
| **Taammul** | reflection, deliberation | the brain / this repository |
| **Mukhtabar** | laboratory | research track (`research/`) |
| **Ikhtibar** | test, examination | benchmark and scorecards (`bench/`) |

Interfaces live in their own repositories (`hud-harness`, `taammul-tui`, `taammul-ide`) and
carry their own transport adapters, OS permissions, and consent UI.

## Documents

- [CONSTITUTION.md](./CONSTITUTION.md) — governing rules: kernel vs. organism, human/auto powers, money, safety
- [ARCHITECTURE.md](./ARCHITECTURE.md) — how the brain is structured and why; portability rules
- [SPEC.md](./SPEC.md) — language-neutral behavioral specification (normative)
- [PLAN.md](./PLAN.md) — phases, bootstrap exit criteria, milestone history
- [PROCESS.md](./PROCESS.md) — how the developer agent works and how its workflow improves

## License

Code: [MIT](./LICENSE), subject to the [No-Claude Rider](./LICENSE-NOCLAUDE.md).
Research outputs: CC-BY-4.0 with the same rider. See the rider — it excludes Claude/Anthropic
from every grant, which means this is **not** OSI-approved open source.
