import test from "node:test";
import assert from "node:assert/strict";
import { GateError, PermissionGate, type GateOptions, type Grant } from "../../kernel/src/gate.ts";
import { BudgetGovernor, type LedgerEntry } from "../../kernel/src/budget.ts";
import type { BudgetCaps } from "../../kernel/src/policy.ts";
import { Agent } from "../src/agent.ts";
import { ToolRegistry, type ToolContext, type ToolDefinition } from "../src/tools.ts";
import { scriptedProvider, type ScriptedStep } from "../src/scripted.ts";
import { argsHash, canonicalJson } from "../src/canonical.ts";

const caps = (over: Partial<BudgetCaps> = {}): BudgetCaps => ({
  maxRequestsPerTurn: 10,
  maxTokensPerTurn: 100_000,
  maxRequestsPerCycle: 20,
  maxCyclesPerDay: 5,
  cycleSpendCap: 10,
  humanApprovalThreshold: 5,
  ...over,
});

function echoTool(over: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
    name: "echo",
    description: "echo a message",
    risk: "low",
    validate: (args) =>
      typeof args === "object" && args !== null && typeof (args as Record<string, unknown>)["msg"] === "string"
        ? null
        : "msg must be a string",
    execute: async (_ctx, args) => (args as { msg: string }).msg,
    ...over,
  };
}

interface Harness {
  steps: ScriptedStep[];
  tools?: ToolDefinition[];
  policy?: GateOptions["policy"];
  ask?: GateOptions["ask"];
  caps?: Partial<BudgetCaps>;
  maxSteps?: number;
  systemPrompt?: string;
}

function makeAgent(opts: Harness) {
  const ledger: LedgerEntry[] = [];
  const provider = scriptedProvider(opts.steps);
  const gate = new PermissionGate({
    policy: opts.policy ?? (() => "allow"),
    ask: opts.ask ?? (async () => "allow_once"),
  });
  const budget = new BudgetGovernor(caps(opts.caps), { sink: (entry) => ledger.push(entry) });
  budget.startCycle();
  const tools = new ToolRegistry(opts.tools ?? []);
  const agent = new Agent({
    model: provider,
    tools,
    gate,
    budget,
    ...(opts.maxSteps !== undefined ? { maxSteps: opts.maxSteps } : {}),
    ...(opts.systemPrompt !== undefined ? { systemPrompt: opts.systemPrompt } : {}),
  });
  return { agent, provider, gate, budget, ledger, tools };
}

const freshSignal = () => new AbortController().signal;

test("plain text response completes and settles usage", async () => {
  const { agent, provider, ledger } = makeAgent({
    steps: [{ text: "hi back", usage: { inputTokens: 10, outputTokens: 5 } }],
    systemPrompt: "you are taammul",
  });
  const result = await agent.runTurn("hello", { turnId: "t1", signal: freshSignal() });
  assert.deepEqual(result, {
    turnId: "t1",
    reason: "completed",
    text: "hi back",
    steps: 1,
    usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, toolCalls: 0 },
  });
  assert.equal(provider.calls.length, 1);
  assert.deepEqual(
    provider.calls[0]?.messages.map((m) => m.role),
    ["system", "user"],
  );
  assert.equal(provider.calls[0]?.messages[1]?.content, "hello");
  assert.equal(ledger.find((e) => e.kind === "settle")?.actual, 15);
});

test("tool call: validate → authorize → consume → execute → result fed back", async () => {
  let executed = 0;
  let seenGrant: Grant | undefined;
  let seenCtx: ToolContext | undefined;
  const { agent, provider, gate } = makeAgent({
    steps: [{ toolCalls: [{ id: "c1", name: "echo", args: { msg: "hi" } }] }, { text: "done" }],
    tools: [
      echoTool({
        execute: async (ctx, args, grant) => {
          executed++;
          seenGrant = grant;
          seenCtx = ctx;
          return (args as { msg: string }).msg;
        },
      }),
    ],
  });
  const result = await agent.runTurn("go", { turnId: "t1", signal: freshSignal() });
  assert.deepEqual(result, {
    turnId: "t1",
    reason: "completed",
    text: "done",
    steps: 2,
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, toolCalls: 1 },
  });
  assert.equal(executed, 1);
  assert.equal(seenCtx?.turnId, "t1");
  assert.equal(seenCtx?.callId, "c1");
  assert.ok(seenGrant);

  const toolMsg = provider.calls[1]?.messages.find((m) => m.role === "tool");
  assert.equal(toolMsg?.content, "hi");
  assert.equal(toolMsg?.toolCallId, "c1");

  // the grant is single-use: it was consumed by the execution path
  assert.throws(
    () => gate.consume(seenGrant, { tool: "echo", risk: "low", argsHash: argsHash({ msg: "hi" }), turnId: "t1" }),
    (err: unknown) => err instanceof GateError && err.code === "grant_used",
  );
});

test("user denial skips execution and reports the denial to the model", async () => {
  let executed = 0;
  let asked = 0;
  const { agent, provider } = makeAgent({
    steps: [{ toolCalls: [{ id: "c1", name: "echo", args: { msg: "hi" } }] }, { text: "ok, skipped" }],
    tools: [
      echoTool({
        execute: async () => {
          executed++;
          return "should not run";
        },
      }),
    ],
    policy: () => "ask",
    ask: async () => {
      asked++;
      return "deny";
    },
  });
  const result = await agent.runTurn("go", { turnId: "t1", signal: freshSignal() });
  assert.equal(result.reason, "completed");
  assert.equal(result.text, "ok, skipped");
  assert.equal(asked, 1);
  assert.equal(executed, 0);
  const toolMsg = provider.calls[1]?.messages.find((m) => m.role === "tool");
  const parsed = JSON.parse(toolMsg?.content ?? "{}") as { denied?: boolean };
  assert.equal(parsed.denied, true);
});

test("malformed arguments fail validation before the gate or the tool", async () => {
  let executed = 0;
  let asked = 0;
  const { agent, provider } = makeAgent({
    steps: [{ toolCalls: [{ id: "c1", name: "echo", args: { wrong: true } }] }, { text: "done" }],
    tools: [
      echoTool({
        execute: async () => {
          executed++;
          return "x";
        },
      }),
    ],
    policy: () => "ask",
    ask: async () => {
      asked++;
      return "allow_once";
    },
  });
  const result = await agent.runTurn("go", { turnId: "t1", signal: freshSignal() });
  assert.equal(result.reason, "completed");
  assert.equal(asked, 0);
  assert.equal(executed, 0);
  const content = provider.calls[1]?.messages.find((m) => m.role === "tool")?.content ?? "";
  assert.match(content, /invalid arguments/);
});

test("unknown tool is reported back to the model, not executed", async () => {
  const { agent, provider } = makeAgent({
    steps: [{ toolCalls: [{ id: "c1", name: "nope", args: {} }] }, { text: "recovered" }],
  });
  const result = await agent.runTurn("go", { turnId: "t1", signal: freshSignal() });
  assert.equal(result.reason, "completed");
  assert.equal(result.text, "recovered");
  const content = provider.calls[1]?.messages.find((m) => m.role === "tool")?.content ?? "";
  assert.match(content, /unknown tool/);
});

test("high-risk tool always asks, even when policy would allow", async () => {
  let asked = 0;
  let executed = 0;
  const { agent } = makeAgent({
    steps: [{ toolCalls: [{ id: "c1", name: "echo", args: { msg: "hi" } }] }, { text: "done" }],
    tools: [
      echoTool({
        risk: "high",
        execute: async () => {
          executed++;
          return "hi";
        },
      }),
    ],
    policy: () => "allow",
    ask: async () => {
      asked++;
      return "allow_once";
    },
  });
  const result = await agent.runTurn("go", { turnId: "t1", signal: freshSignal() });
  assert.equal(result.reason, "completed");
  assert.equal(asked, 1);
  assert.equal(executed, 1);
});

test("tool exceptions are fed back to the model and the turn recovers", async () => {
  const { agent, provider } = makeAgent({
    steps: [{ toolCalls: [{ id: "c1", name: "echo", args: { msg: "hi" } }] }, { text: "recovered" }],
    tools: [
      echoTool({
        execute: async () => {
          throw new Error("boom");
        },
      }),
    ],
  });
  const result = await agent.runTurn("go", { turnId: "t1", signal: freshSignal() });
  assert.equal(result.reason, "completed");
  assert.equal(result.text, "recovered");
  const content = provider.calls[1]?.messages.find((m) => m.role === "tool")?.content ?? "";
  assert.match(content, /boom/);
});

test("budget cap stops the turn with budget_exhausted and releases the turn", async () => {
  let executed = 0;
  const { agent, budget } = makeAgent({
    steps: [{ toolCalls: [{ id: "c1", name: "echo", args: { msg: "hi" } }] }, { text: "never" }],
    tools: [
      echoTool({
        execute: async () => {
          executed++;
          return "hi";
        },
      }),
    ],
    caps: { maxRequestsPerTurn: 1 },
  });
  const result = await agent.runTurn("go", { turnId: "t1", signal: freshSignal() });
  assert.equal(result.reason, "error");
  assert.equal(result.error, "budget_exhausted");
  assert.equal(result.steps, 1);
  // the model call used the only slot; the tool call was refused before executing
  assert.equal(executed, 0);
  // the turn was closed in finally: a new turn can start
  assert.doesNotThrow(() => {
    budget.startTurn();
    budget.endTurn();
  });
});

test("max steps bounds the loop", async () => {
  const { agent } = makeAgent({
    steps: [
      { toolCalls: [{ id: "c1", name: "echo", args: { msg: "a" } }] },
      { toolCalls: [{ id: "c2", name: "echo", args: { msg: "b" } }] },
      { text: "never" },
    ],
    tools: [echoTool()],
    maxSteps: 2,
  });
  const result = await agent.runTurn("go", { turnId: "t1", signal: freshSignal() });
  assert.equal(result.reason, "error");
  assert.equal(result.error, "max_steps_exceeded");
  assert.equal(result.steps, 2);
});

test("abort while awaiting consent cancels the turn and never executes", async () => {
  let asked = false;
  let executed = 0;
  const { agent } = makeAgent({
    steps: [{ toolCalls: [{ id: "c1", name: "echo", args: { msg: "hi" } }] }, { text: "never" }],
    tools: [
      echoTool({
        execute: async () => {
          executed++;
          return "hi";
        },
      }),
    ],
    policy: () => "ask",
    ask: () => {
      asked = true;
      return new Promise(() => {});
    },
  });
  const controller = new AbortController();
  const pending = agent.runTurn("go", { turnId: "t1", signal: controller.signal });
  while (!asked) await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  const result = await pending;
  assert.equal(result.reason, "cancelled");
  assert.equal(executed, 0);
});

test("pre-aborted signal cancels immediately without calling the model", async () => {
  const { agent, provider } = makeAgent({ steps: [{ text: "never" }] });
  const controller = new AbortController();
  controller.abort();
  const result = await agent.runTurn("go", { turnId: "t1", signal: controller.signal });
  assert.equal(result.reason, "cancelled");
  assert.equal(provider.calls.length, 0);
});

test("canonical JSON and argument hashing are order-independent", () => {
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 4, c: 3 }] }), '{"a":[2,{"c":3,"d":4}],"b":1}');
  assert.equal(canonicalJson({ a: 1, b: undefined }), '{"a":1}');
  assert.equal(argsHash({ a: 1, b: 2 }), argsHash({ b: 2, a: 1 }));
  assert.notEqual(argsHash({ a: 1 }), argsHash({ a: 2 }));
  assert.throws(() => canonicalJson({ x: Number.NaN }), /non-finite/);
  assert.throws(() => canonicalJson({ x: 1n }), /unsupported/);
});
