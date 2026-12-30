import test from "node:test";
import assert from "node:assert/strict";
import { createLoopbackPair } from "../src/loopback.ts";
import { ProtocolError, validateInbound, validateOutbound } from "../src/validate.ts";
import type { HelloMessage, HelloOkMessage } from "../src/messages.ts";

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

test("messages are JSON round-tripped, delivered async, in order", async () => {
  const { a, b } = createLoopbackPair();
  const seen: unknown[] = [];
  b.onMessage((m) => seen.push(m));

  const m1: HelloMessage = { v: 0, type: "hello", id: "m1", client: { name: "bench", version: "0.1.0" } };
  const m2: HelloMessage = { v: 0, type: "hello", id: "m2", client: { name: "bench", version: "0.1.0" } };
  a.send(m1);
  a.send(m2);
  assert.equal(seen.length, 0, "delivery must be asynchronous");
  await tick();
  assert.deepEqual(seen, [m1, m2]);
  assert.notEqual(seen[0], m1, "messages must be cloned, not shared by reference");
  validateInbound(seen[0]);
});

test("both directions work and validate", async () => {
  const { a, b } = createLoopbackPair();
  const got: unknown[] = [];
  a.onMessage((m) => got.push(m));
  const reply: HelloOkMessage = {
    v: 0,
    type: "hello.ok",
    replyTo: "m1",
    brain: { name: "taammul", version: "0.0.1" },
    capabilities: [],
  };
  b.send(reply);
  await tick();
  assert.deepEqual(got, [reply]);
  validateOutbound(got[0]);
});

test("multiple handlers receive, and unsubscribe stops delivery", async () => {
  const { a, b } = createLoopbackPair();
  const one: unknown[] = [];
  const two: unknown[] = [];
  const off = b.onMessage((m) => one.push(m));
  b.onMessage((m) => two.push(m));

  a.send({ v: 0, type: "turn.cancel", id: "m1", turnId: "t1" });
  await tick();
  off();
  a.send({ v: 0, type: "turn.cancel", id: "m2", turnId: "t1" });
  await tick();
  assert.equal(one.length, 1);
  assert.equal(two.length, 2);
});

test("closing notifies the peer and blocks further sends", async () => {
  const { a, b } = createLoopbackPair();
  let peerClosed = 0;
  b.onClose(() => peerClosed++);
  const got: unknown[] = [];
  b.onMessage((m) => got.push(m));

  a.send({ v: 0, type: "turn.cancel", id: "m1", turnId: "t1" });
  a.close(); // queued message is dropped
  await tick();
  assert.equal(peerClosed, 1);
  assert.equal(got.length, 0);
  assert.equal(a.closed, true);
  assert.equal(b.closed, false);
  assert.throws(
    () => a.send({ v: 0, type: "turn.cancel", id: "m2", turnId: "t1" }),
    (err: unknown) => err instanceof ProtocolError && err.code === "invalid_message",
  );

  b.close();
  assert.equal(peerClosed, 1, "close handlers are not notified twice for the same close");
});

test("non-serializable messages are rejected at send time", () => {
  const { a } = createLoopbackPair();
  const circular: Record<string, unknown> = { v: 0, type: "turn.cancel", id: "m1", turnId: "t1" };
  circular["self"] = circular;
  assert.throws(
    () => a.send(circular as never),
    (err: unknown) => err instanceof ProtocolError && err.code === "invalid_message",
  );
});
