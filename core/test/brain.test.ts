import test from "node:test";
import assert from "node:assert/strict";
import {
  createLoopbackPair,
  validateOutbound,
  type OutboundMessage,
  type PermissionRequestMessage,
} from "../../protocol/src/index.ts";
import type { LedgerEntry } from "../../kernel/src/budget.ts";
import type { AlwaysStore } from "../../kernel/src/gate.ts";
import { attachBrain, type BrainOptions } from "../src/brain.ts";
import { ToolRegistry, type ToolDefinition } from "../src/tools.ts";
import { scriptedProvider, type ScriptedStep } from "../src/scripted.ts";
import type { ModelProvider, ModelResponse } from "../src/model.ts";

const delay = (ms = 1) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function until<T>(fn: () => T | undefined | false, what = "condition", timeoutMs = 1000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`timeout waiting for ${what}`);
    await delay(1);
  }
}

function echoTool(over: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
    name: "echo",
    description: "echo a message",
    risk: "low",
    execute: async (_ctx, args) => (args as { msg?: string })?.msg ?? "",
    ...over,
  };
}

interface SetupOptions {
  steps?: ScriptedStep[];
  model?: ModelProvider;
  tools?: ToolDefinition[];
  policy?: BrainOptions["policy"];
  onLedger?: (entry: LedgerEntry) => void;
  caps?: BrainOptions["caps"];
  consentTimeoutMs?: number;
  alwaysStore?: AlwaysStore;
}

function setup(opts: SetupOptions) {
  const { a: iface, b: brainEnd } = createLoopbackPair();
  const events: OutboundMessage[] = [];
  iface.onMessage((raw) => {
    events.push(validateOutbound(raw)); // every outbound message must be protocol-valid
  });
  const provider = opts.model ?? scriptedProvider(opts.steps ?? []);
  const brain = attachBrain(brainEnd, {
    version: "0.0.1",
    model: provider,
    tools: new ToolRegistry(opts.tools ?? []),
    ...(opts.policy !== undefined ? { policy: opts.policy } : {}),
    ...(opts.onLedger !== undefined ? { onLedger: opts.onLedger } : {}),
    ...(opts.caps !== undefined ? { caps: opts.caps } : {}),
    ...(opts.consentTimeoutMs !== undefined ? { consentTimeoutMs: opts.consentTimeoutMs } : {}),
    ...(opts.alwaysStore !== undefined ? { alwaysStore: opts.alwaysStore } : {}),
  });

  const hello = async (): Promise<void> => {
    iface.send({ v: 0, type: "hello", id: "h1", client: { name: "bench", version: "0.1.0" } });
    await until(() => events.find((e) => e.type === "hello.ok"), "hello.ok");
    await until(() => events.find((e) => e.type === "state" && e.value === "idle"), "idle state");
  };

  const send = (message: unknown): void => iface.send(message as never);
  const input = (text: string, id = "i1"): void =>
    send({ v: 0, type: "input", id, text });
  const respond = (requestId: string, decision: string, id = "p1"): void =>
    send({ v: 0, type: "permission.response", id, requestId, decision });

  return { iface, brain, events, hello, send, input, respond, provider };
}

const types = (events: readonly OutboundMessage[]) => events.map((e) => e.type);

type ErrorEvent = Extract<OutboundMessage, { type: "error" }>;

function isIdle(e: OutboundMessage | undefined): boolean {
  return e?.type === "state" && e.value === "idle";
}

function findError(events: readonly OutboundMessage[]): ErrorEvent | undefined {
  return events.find((e): e is ErrorEvent => e.type === "error");
}

test("handshake: hello required first, hello.ok + idle, duplicate hello rejected, bad messages get errors", async () => {
  const { events, hello, send, iface, brain } = setup({ steps: [{ text: "never" }] });

  send({ v: 0, type: "input", id: "i0", text: "too early" });
  const early = await until(() => findError(events));
  assert.equal(early.code, "handshake_required");

  await hello();
  const ok = events.find((e) => e.type === "hello.ok");
  assert.ok(ok && ok.type === "hello.ok");
  assert.equal(ok.replyTo, "h1");
  assert.deepEqual(ok.brain, { name: "taammul", version: "0.0.1" });
  assert.deepEqual(ok.capabilities, ["tools", "permissions"]);
  assert.deepEqual(types(events), ["error", "hello.ok", "state"]);
  assert.equal(brain.state(), "idle");

  send({ v: 0, type: "hello", id: "h2", client: { name: "bench", version: "0.1.0" } });
  const dup = await until(() => events.find((e): e is ErrorEvent => e.type === "error" && e.code === "already_initialized"));

  send({ v: 0, type: "ping", id: "m9" });
  const badType = await until(() => events.find((e): e is ErrorEvent => e.type === "error" && e.code === "unknown_type"));
  assert.equal(badType.fatal, false);

  send({ v: 9, type: "input", id: "m10", text: "hi" });
  const badVersion = await until(() => events.find((e): e is ErrorEvent => e.type === "error" && e.code === "unsupported_version"));

  assert.equal(dup.code, "already_initialized");
  assert.equal(badVersion.fatal, false);

  // brain is still usable after protocol errors
  send({ v: 0, type: "turn.cancel", id: "m11", turnId: "nope" });
  brain.close();
  iface.close();
});

test("a plain turn emits busy → started → delta → completed → idle in order", async () => {
  const { events, hello, input, brain } = setup({ steps: [{ text: "hello there" }] });
  await hello();
  const before = events.length;
  input("hi");
  await until(() => events.find((e) => e.type === "turn.completed"), "turn.completed");
  await until(() => isIdle(events.at(-1)), "final idle");

  const turnEvents = events.slice(before);
  assert.deepEqual(types(turnEvents), ["state", "turn.started", "turn.delta", "usage", "turn.completed", "state"]);
  assert.equal(turnEvents[0]?.type === "state" && turnEvents[0].value, "busy");
  const started = turnEvents[1];
  assert.ok(started && started.type === "turn.started");
  const delta = turnEvents[2];
  assert.ok(delta && delta.type === "turn.delta");
  assert.equal(delta.text, "hello there");
  assert.equal(delta.turnId, started.turnId);
  const usage = turnEvents[3];
  assert.ok(usage && usage.type === "usage");
  assert.equal(usage.turnId, started.turnId);
  assert.equal(usage.toolCalls, 0);
  const completed = turnEvents[4];
  assert.ok(completed && completed.type === "turn.completed");
  assert.equal(completed.turnId, started.turnId);
  assert.equal(completed.reason, "completed");
  assert.equal(brain.state(), "idle");
});

test("permission flow: request carries the right fields, allow runs the tool", async () => {
  let executed = 0;
  const provider = scriptedProvider([
    { toolCalls: [{ id: "c1", name: "echo", args: { msg: "hi" } }] },
    { text: "done" },
  ]);
  const { events, hello, input, respond, brain } = setup({
    model: provider,
    tools: [
      echoTool({
        execute: async () => {
          executed++;
          return "hi";
        },
      }),
    ],
    policy: () => "ask",
  });
  await hello();
  input("go");

  const req = await until(
    () => events.find((e): e is PermissionRequestMessage => e.type === "permission.request"),
    "permission.request",
  );
  assert.equal(req.tool, "echo");
  assert.equal(req.risk, "low");
  assert.equal(req.turnId, "turn-1");
  assert.equal(req.summary, "run echo");
  assert.deepEqual(req.options, ["allow_once", "allow_always", "deny"]);
  assert.equal(executed, 0);

  const reqIndex = events.indexOf(req);
  assert.ok(events.slice(0, reqIndex).some((e) => e.type === "state" && e.value === "awaiting_permission"));

  respond(req.requestId, "allow_once");
  await until(() => events.find((e) => e.type === "turn.completed"), "turn.completed");
  await until(() => isIdle(events.at(-1)), "final idle");

  assert.equal(executed, 1);
  assert.equal(brain.state(), "idle");
  const delta = events.find((e) => e.type === "turn.delta");
  assert.ok(delta && delta.type === "turn.delta");
  assert.equal(delta.text, "done");

  const toolMsg = provider.calls[1]?.messages.find((m) => m.role === "tool");
  assert.equal(toolMsg?.content, "hi");

  // awaiting_permission → busy after the answer
  const afterAnswer = events.slice(reqIndex + 1);
  assert.ok(afterAnswer.some((e) => e.type === "state" && e.value === "busy"));
  assert.ok(afterAnswer.some((e) => e.type === "state" && e.value === "idle"));
});

test("permission deny: tool never runs, model sees the denial, turn still completes", async () => {
  let executed = 0;
  const provider = scriptedProvider([
    { toolCalls: [{ id: "c1", name: "echo", args: { msg: "hi" } }] },
    { text: "ok, skipped" },
  ]);
  const { events, hello, input, respond } = setup({
    model: provider,
    tools: [
      echoTool({
        execute: async () => {
          executed++;
          return "nope";
        },
      }),
    ],
    policy: () => "ask",
  });
  await hello();
  input("go");
  const req = await until(
    () => events.find((e): e is PermissionRequestMessage => e.type === "permission.request"),
  );
  respond(req.requestId, "deny");
  await until(() => events.find((e) => e.type === "turn.completed"), "turn.completed");
  assert.equal(executed, 0);
  const completed = events.find((e) => e.type === "turn.completed");
  assert.ok(completed && completed.type === "turn.completed");
  assert.equal(completed.reason, "completed");
  const toolMsg = provider.calls[1]?.messages.find((m) => m.role === "tool");
  assert.equal(JSON.parse(toolMsg?.content ?? "{}").denied, true);
});

test("high-risk asks offer no allow_always; an unoffered decision is treated as deny", async () => {
  let executed = 0;
  const provider = scriptedProvider([
    { toolCalls: [{ id: "c1", name: "echo", args: { msg: "hi" } }] },
    { text: "fine" },
  ]);
  const { events, hello, input, respond } = setup({
    model: provider,
    tools: [
      echoTool({
        risk: "high",
        execute: async () => {
          executed++;
          return "hi";
        },
      }),
    ],
    policy: () => "allow", // high risk still asks
  });
  await hello();
  input("go");
  const req = await until(
    () => events.find((e): e is PermissionRequestMessage => e.type === "permission.request"),
  );
  assert.deepEqual(req.options, ["allow_once", "deny"]);
  respond(req.requestId, "allow_always"); // not offered → deny
  await until(() => events.find((e) => e.type === "turn.completed"));
  assert.equal(executed, 0);
  const toolMsg = provider.calls[1]?.messages.find((m) => m.role === "tool");
  assert.equal(JSON.parse(toolMsg?.content ?? "{}").denied, true);
});

test("unknown permission responses are ignored; the real answer still completes the turn", async () => {
  const { events, hello, input, respond } = setup({
    steps: [{ toolCalls: [{ id: "c1", name: "echo", args: { msg: "hi" } }] }, { text: "done" }],
    tools: [echoTool()],
    policy: () => "ask",
  });
  await hello();
  input("go");
  const req = await until(
    () => events.find((e): e is PermissionRequestMessage => e.type === "permission.request"),
  );
  respond("no-such-request", "allow_once", "pX");
  await delay(10);
  assert.equal(events.some((e) => e.type === "turn.completed"), false);
  assert.equal(events.filter((e) => e.type === "permission.request").length, 1);
  respond(req.requestId, "allow_once");
  await until(() => events.find((e) => e.type === "turn.completed"));
  assert.equal(events.filter((e) => e.type === "turn.completed").length, 1);
});

test("turn.cancel while awaiting permission: cancelled, tool never runs, nothing pending", async () => {
  let executed = 0;
  const provider = scriptedProvider([
    { toolCalls: [{ id: "c1", name: "echo", args: { msg: "hi" } }] },
    { text: "never" },
  ]);
  const { events, hello, input, send, brain } = setup({
    model: provider,
    tools: [
      echoTool({
        execute: async () => {
          executed++;
          return "hi";
        },
      }),
    ],
    policy: () => "ask",
  });
  await hello();
  input("go");
  const req = await until(
    () => events.find((e): e is PermissionRequestMessage => e.type === "permission.request"),
  );
  send({ v: 0, type: "turn.cancel", id: "c1", turnId: req.turnId });
  const completed = await until(() => events.find((e) => e.type === "turn.completed"), "turn.completed");
  assert.ok(completed && completed.type === "turn.completed");
  assert.equal(completed.reason, "cancelled");
  assert.equal(executed, 0);
  assert.equal(provider.calls.length, 1);
  await until(() => isIdle(events.at(-1)));
  assert.equal(brain.state(), "idle");
});

test("turn.cancel during a slow model call aborts it and completes cancelled", async () => {
  const model: ModelProvider = {
    id: "slow/model",
    family: "slow",
    generate: (req) =>
      new Promise<ModelResponse>((_resolve, reject) => {
        req.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
  };
  const { events, hello, input, send } = setup({ model });
  await hello();
  input("go");
  const started = await until(() => events.find((e) => e.type === "turn.started"));
  assert.ok(started && started.type === "turn.started");
  send({ v: 0, type: "turn.cancel", id: "c1", turnId: started.turnId });
  const completed = await until(() => events.find((e) => e.type === "turn.completed"));
  assert.ok(completed && completed.type === "turn.completed");
  assert.equal(completed.reason, "cancelled");
  assert.equal(events.some((e) => e.type === "error"), false);
  await until(() => isIdle(events.at(-1)));
});

test("inputs are queued and processed in separate sequential turns", async () => {
  const { events, hello, input } = setup({ steps: [{ text: "one" }, { text: "two" }] });
  await hello();
  input("first", "i1");
  input("second", "i2");
  await until(() => events.filter((e) => e.type === "turn.completed").length === 2, "two turns");
  await until(() => isIdle(events.at(-1)));

  const sequence = events
    .filter((e) => e.type === "turn.started" || e.type === "turn.completed" || e.type === "turn.delta")
    .map((e) => (e.type === "turn.delta" ? `delta:${e.text}` : `${e.type}:${e.turnId}`));
  assert.deepEqual(sequence, [
    "turn.started:turn-1",
    "delta:one",
    "turn.completed:turn-1",
    "turn.started:turn-2",
    "delta:two",
    "turn.completed:turn-2",
  ]);
});

test("model errors produce an error event + error completion, and the brain keeps working", async () => {
  let calls = 0;
  const model: ModelProvider = {
    id: "flaky/model",
    family: "flaky",
    async generate(): Promise<ModelResponse> {
      calls++;
      if (calls === 1) throw new Error("boom");
      return { text: "recovered" };
    },
  };
  const { events, hello, input } = setup({ model });
  await hello();
  input("first", "i1");
  await until(() => events.find((e) => e.type === "turn.completed"));

  const errIndex = events.findIndex((e) => e.type === "error");
  const doneIndex = events.findIndex((e) => e.type === "turn.completed");
  assert.ok(errIndex >= 0 && errIndex < doneIndex);
  const err = events[errIndex];
  assert.ok(err && err.type === "error");
  assert.equal(err.code, "turn_error");
  assert.equal(err.message, "boom");
  const done = events[doneIndex];
  assert.ok(done && done.type === "turn.completed");
  assert.equal(done.reason, "error");

  await until(() => isIdle(events.at(-1)));
  input("second", "i2");
  await until(() => events.filter((e) => e.type === "turn.completed").length === 2);
  const deltas = events.filter((e) => e.type === "turn.delta");
  assert.equal(deltas.length, 1);
  assert.ok(deltas[0] && deltas[0].type === "turn.delta");
  assert.equal(deltas[0].text, "recovered");
});

test("budget ledger receives cycle, reserve and settle entries", async () => {
  const ledger: LedgerEntry[] = [];
  const { events, hello, input } = setup({
    steps: [{ text: "ok", usage: { inputTokens: 7, outputTokens: 3 } }],
    onLedger: (entry) => ledger.push(entry),
  });
  await hello();
  input("go");
  await until(() => events.find((e) => e.type === "turn.completed"));
  const kinds = ledger.map((e) => e.kind);
  assert.ok(kinds.includes("cycle"));
  assert.ok(kinds.includes("reserve"));
  assert.ok(kinds.includes("settle"));
  assert.equal(ledger.find((e) => e.kind === "settle")?.actual, 10);
});

test("budget exhaustion surfaces as turn_error budget_exhausted", async () => {
  const { events, hello, input } = setup({
    steps: [
      { toolCalls: [{ id: "c1", name: "echo", args: { msg: "hi" } }] },
      { text: "never" },
    ],
    tools: [echoTool()],
    policy: () => "allow",
    caps: {
      maxRequestsPerTurn: 1,
      maxTokensPerTurn: 1000,
      maxRequestsPerCycle: 5,
      maxCyclesPerDay: 1,
      cycleSpendCap: 1,
      humanApprovalThreshold: 0.5,
    },
  });
  await hello();
  input("go");
  const completed = await until(() => events.find((e) => e.type === "turn.completed"));
  assert.ok(completed && completed.type === "turn.completed");
  assert.equal(completed.reason, "error");
  const err = findError(events);
  assert.ok(err && err.type === "error");
  assert.equal(err.code, "budget_exhausted");
  assert.equal(err.message, "budget exhausted");
});

test("a malformed permission response still resolves the pending ask as deny", async () => {
  let executed = 0;
  const provider = scriptedProvider([
    { toolCalls: [{ id: "c1", name: "echo", args: { msg: "hi" } }] },
    { text: "ok, skipped" },
  ]);
  const { events, hello, input, send } = setup({
    model: provider,
    tools: [
      echoTool({
        execute: async () => {
          executed++;
          return "hi";
        },
      }),
    ],
    policy: () => "ask",
  });
  await hello();
  input("go");
  const req = await until(
    () => events.find((e): e is PermissionRequestMessage => e.type === "permission.request"),
  );
  // invalid decision enum: rejected by the validator, but must still deny the pending ask
  send({ v: 0, type: "permission.response", id: "bad", requestId: req.requestId, decision: "always" });
  const err = await until(() => findError(events));
  assert.equal(err.code, "invalid_message");
  const completed = await until(() => events.find((e) => e.type === "turn.completed"));
  assert.ok(completed && completed.type === "turn.completed");
  assert.equal(completed.reason, "completed");
  assert.equal(executed, 0);
  const toolMsg = provider.calls[1]?.messages.find((m) => m.role === "tool");
  assert.equal(JSON.parse(toolMsg?.content ?? "{}").denied, true);
  await until(() => isIdle(events.at(-1)));
});

test("consent timeout emits permission.cancel(timeout), denies the call, and the turn recovers", async () => {
  let executed = 0;
  const provider = scriptedProvider([
    { toolCalls: [{ id: "c1", name: "echo", args: { msg: "hi" } }] },
    { text: "gave up" },
  ]);
  const { events, hello, input } = setup({
    model: provider,
    tools: [
      echoTool({
        execute: async () => {
          executed++;
          return "hi";
        },
      }),
    ],
    policy: () => "ask",
    consentTimeoutMs: 15,
  });
  await hello();
  input("go");
  const req = await until(
    () => events.find((e): e is PermissionRequestMessage => e.type === "permission.request"),
  );
  const cancel = await until(() => events.find((e) => e.type === "permission.cancel"), "permission.cancel");
  assert.equal(cancel.requestId, req.requestId);
  assert.equal(cancel.turnId, req.turnId);
  assert.equal(cancel.reason, "timeout");
  await until(() => events.find((e) => e.type === "turn.completed"), "turn.completed");
  assert.equal(executed, 0);
  const toolMsg = provider.calls[1]?.messages.find((m) => m.role === "tool");
  assert.equal(JSON.parse(toolMsg?.content ?? "{}").denied, true);
  const delta = events.find((e) => e.type === "turn.delta");
  assert.ok(delta && delta.type === "turn.delta");
  assert.equal(delta.text, "gave up");
  await until(() => isIdle(events.at(-1)));
  assert.equal(events.some((e) => e.type === "state" && e.value === "awaiting_permission"), true);
});

test("turn.cancel while awaiting permission emits permission.cancel(cancelled)", async () => {
  const { events, hello, input, send } = setup({
    steps: [{ toolCalls: [{ id: "c1", name: "echo", args: { msg: "hi" } }] }, { text: "never" }],
    tools: [echoTool()],
    policy: () => "ask",
  });
  await hello();
  input("go");
  const req = await until(
    () => events.find((e): e is PermissionRequestMessage => e.type === "permission.request"),
  );
  send({ v: 0, type: "turn.cancel", id: "c1", turnId: req.turnId });
  const cancel = await until(() => events.find((e) => e.type === "permission.cancel"));
  assert.equal(cancel.reason, "cancelled");
  assert.equal(cancel.requestId, req.requestId);
  const completed = await until(() => events.find((e) => e.type === "turn.completed"));
  assert.ok(events.indexOf(cancel) < events.indexOf(completed), "consent card must be withdrawn before turn.completed");
  await until(() => isIdle(events.at(-1)));
});

test("alwaysStore: allow_always removes later prompts for the same tool+risk", async () => {
  const remembered = new Set<string>();
  const alwaysStore: AlwaysStore = {
    has: (key) => remembered.has(key),
    remember: (key) => {
      remembered.add(key);
    },
  };
  const provider = scriptedProvider([
    { toolCalls: [{ id: "c1", name: "echo", args: { msg: "a" } }] },
    { text: "one" },
    { toolCalls: [{ id: "c2", name: "echo", args: { msg: "b" } }] },
    { text: "two" },
  ]);
  const { events, hello, input, respond } = setup({
    model: provider,
    tools: [echoTool()],
    policy: () => "ask",
    alwaysStore,
  });
  await hello();
  input("first", "i1");
  const req = await until(
    () => events.find((e): e is PermissionRequestMessage => e.type === "permission.request"),
  );
  respond(req.requestId, "allow_always");
  await until(() => events.filter((e) => e.type === "turn.completed").length === 1);
  assert.deepEqual([...remembered], ["echo:low"]);

  input("second", "i2");
  await until(() => events.filter((e) => e.type === "turn.completed").length === 2);
  assert.equal(events.filter((e) => e.type === "permission.request").length, 1);
  const deltas = events.filter((e) => e.type === "turn.delta");
  assert.equal(deltas.length, 2);
});
