import test from "node:test";
import assert from "node:assert/strict";
import { createNdjsonDecoder, encodeFrame } from "../src/codec.ts";
import { MAX_FRAME_BYTES, type InputMessage } from "../src/messages.ts";
import { ProtocolError } from "../src/validate.ts";

function collect() {
  const messages: unknown[] = [];
  const errors: ProtocolError[] = [];
  const decoder = createNdjsonDecoder({
    onMessage: (m) => messages.push(m),
    onError: (e) => errors.push(e),
  });
  return { messages, errors, decoder };
}

const input = (id: string, text: string): InputMessage => ({ v: 0, type: "input", id, text });

test("encodeFrame + decoder round-trip, order preserved", () => {
  const { messages, errors, decoder } = collect();
  const wire = encodeFrame(input("m1", "one")) + encodeFrame(input("m2", "two"));
  decoder.push(wire);
  decoder.end();
  assert.deepEqual(messages, [input("m1", "one"), input("m2", "two")]);
  assert.deepEqual(errors, []);
});

test("frames split across chunks and CRLF / blank lines are tolerated", () => {
  const { messages, decoder } = collect();
  const wire = `${encodeFrame(input("m1", "hello"))}\r\n\n${encodeFrame(input("m2", "world"))}`;
  for (let i = 0; i < wire.length; i += 7) decoder.push(wire.slice(i, i + 7));
  decoder.end();
  assert.deepEqual(messages, [input("m1", "hello"), input("m2", "world")]);
});

test("a final frame without trailing newline is delivered by end()", () => {
  const { messages, decoder } = collect();
  decoder.push(JSON.stringify(input("m1", "tail")));
  assert.equal(messages.length, 0);
  decoder.end();
  assert.deepEqual(messages, [input("m1", "tail")]);
});

test("multi-byte UTF-8 split across byte chunks decodes correctly", () => {
  const { messages, decoder } = collect();
  const bytes = new TextEncoder().encode(encodeFrame(input("m1", "taammul تأمّل 🕌")));
  const mid = bytes.indexOf(0xd8) + 1; // inside the first Arabic character
  decoder.push(bytes.slice(0, mid));
  decoder.push(bytes.slice(mid));
  decoder.end();
  assert.deepEqual(messages, [input("m1", "taammul تأمّل 🕌")]);
});

test("invalid JSON reports invalid_json and the next frame still parses", () => {
  const { messages, errors, decoder } = collect();
  decoder.push("{not json}\n" + encodeFrame(input("m1", "ok")));
  decoder.end();
  assert.equal(errors.length, 1);
  assert.equal(errors[0]?.code, "invalid_json");
  assert.deepEqual(messages, [input("m1", "ok")]);
});

test("without onError, protocol errors throw", () => {
  const decoder = createNdjsonDecoder({ onMessage: () => {} });
  assert.throws(() => decoder.push("{bad}\n"), (err: unknown) => err instanceof ProtocolError && err.code === "invalid_json");
});

test("encodeFrame rejects unserializable and oversized messages", () => {
  assert.throws(() => encodeFrame(undefined), (err: unknown) => err instanceof ProtocolError && err.code === "invalid_message");
  const huge = input("m1", "x".repeat(MAX_FRAME_BYTES));
  assert.throws(() => encodeFrame(huge), (err: unknown) => err instanceof ProtocolError && err.code === "frame_too_large");
});

test("oversized complete frame reports frame_too_large and following frames parse", () => {
  const { messages, errors, decoder } = collect();
  const huge = JSON.stringify(input("m1", "x".repeat(MAX_FRAME_BYTES + 10)));
  decoder.push(huge + "\n" + encodeFrame(input("m2", "after")));
  decoder.end();
  assert.equal(errors.length, 1);
  assert.equal(errors[0]?.code, "frame_too_large");
  assert.deepEqual(messages, [input("m2", "after")]);
});

test("oversized partial frame is dropped immediately; rest of frame is discarded", () => {
  const { messages, errors, decoder } = collect();
  const huge = JSON.stringify(input("m1", "x".repeat(MAX_FRAME_BYTES + 10)));
  decoder.push(huge.slice(0, MAX_FRAME_BYTES + 100));
  assert.equal(errors.length, 1);
  assert.equal(errors[0]?.code, "frame_too_large");
  decoder.push(huge.slice(MAX_FRAME_BYTES + 100) + "\n" + encodeFrame(input("m2", "after")));
  decoder.end();
  assert.equal(errors.length, 1);
  assert.deepEqual(messages, [input("m2", "after")]);
});
