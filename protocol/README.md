# @taammul/protocol

Protocol v0 for Taammul: message types, hand-written validators, NDJSON framing, an in-memory
loopback transport for the benchmark, and language-neutral conformance fixtures.

Normative definition: [SPEC.md §2](../SPEC.md).

## Conformance fixtures

JSONL files in `fixtures/` are the cross-language contract:

- `valid-inbound.jsonl`, `valid-outbound.jsonl` — each line is a message that must validate.
- `invalid-inbound.jsonl`, `invalid-outbound.jsonl` — each line is `{"why": "...", "message": {...}}`
  and the message must be rejected.

Bootstrap implementation is TypeScript; the fixtures are plain JSON and are reused verbatim by any
reimplementation.
