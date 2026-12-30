import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ProtocolError, validateInbound, validateOutbound } from "../src/validate.ts";
import { MAX_TEXT_CHARS } from "../src/messages.ts";

function fixture<T = unknown>(name: string): T[] {
  const raw = readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8");
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as T);
}

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof ProtocolError, `expected ProtocolError, got ${String(err)}`);
    return err.code;
  }
  assert.fail("expected validation to throw");
}

test("valid inbound fixtures all validate", () => {
  const records = fixture("valid-inbound.jsonl");
  assert.ok(records.length >= 7);
  for (const record of records) validateInbound(record);
});

test("valid outbound fixtures all validate", () => {
  const records = fixture("valid-outbound.jsonl");
  assert.ok(records.length >= 12);
  for (const record of records) validateOutbound(record);
});

test("every invalid inbound fixture is rejected", () => {
  const records = fixture<{ why: string; message: unknown }>("invalid-inbound.jsonl");
  assert.ok(records.length >= 20);
  for (const { why, message } of records) {
    assert.throws(() => validateInbound(message), ProtocolError, why);
  }
});

test("every invalid outbound fixture is rejected", () => {
  const records = fixture<{ why: string; message: unknown }>("invalid-outbound.jsonl");
  assert.ok(records.length >= 20);
  for (const { why, message } of records) {
    assert.throws(() => validateOutbound(message), ProtocolError, why);
  }
});

test("invalid fixtures are rejected with the intended error class", () => {
  const byWhy = new Map(
    fixture<{ why: string; message: unknown }>("invalid-inbound.jsonl").map((r) => [r.why, r.message]),
  );
  assert.equal(codeOf(() => validateInbound(byWhy.get("unsupported version"))), "unsupported_version");
  assert.equal(codeOf(() => validateInbound(byWhy.get("unknown type"))), "unknown_type");
  assert.equal(codeOf(() => validateInbound(byWhy.get("outbound type sent inbound"))), "unknown_type");
  assert.equal(codeOf(() => validateInbound(byWhy.get("unknown top-level field"))), "invalid_message");
  assert.equal(codeOf(() => validateInbound(byWhy.get("missing id"))), "invalid_message");

  const outByWhy = new Map(
    fixture<{ why: string; message: unknown }>("invalid-outbound.jsonl").map((r) => [r.why, r.message]),
  );
  assert.equal(codeOf(() => validateOutbound(outByWhy.get("unknown type"))), "unknown_type");
  assert.equal(codeOf(() => validateOutbound(outByWhy.get("inbound type sent outbound"))), "unknown_type");
  assert.equal(codeOf(() => validateOutbound(outByWhy.get("outbound message with id field"))), "invalid_message");
  assert.equal(codeOf(() => validateOutbound(outByWhy.get("permission.request missing options"))), "invalid_message");
});

test("non-object and primitive messages are rejected", () => {
  for (const bad of [null, undefined, 0, "input", true, [], [{ v: 0 }]]) {
    assert.throws(() => validateInbound(bad), ProtocolError);
    assert.throws(() => validateOutbound(bad), ProtocolError);
  }
});

test("text length limit is enforced", () => {
  const atLimit = { v: 0, type: "input", id: "m1", text: "a".repeat(MAX_TEXT_CHARS) };
  validateInbound(atLimit);
  const overLimit = { v: 0, type: "input", id: "m1", text: "a".repeat(MAX_TEXT_CHARS + 1) };
  assert.throws(() => validateInbound(overLimit), /exceeds/);
});

test("a message valid in one direction is not valid in the other", () => {
  const hello = { v: 0, type: "hello", id: "m1", client: { name: "c", version: "1" } };
  validateInbound(hello);
  assert.throws(() => validateOutbound(hello), ProtocolError);

  const state = { v: 0, type: "state", value: "idle" };
  validateOutbound(state);
  assert.throws(() => validateInbound(state), ProtocolError);
});
