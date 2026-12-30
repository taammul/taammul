// Deterministic scenario runner (bench layers L2 and L3). Drives the brain
// through the loopback protocol, feeds a scripted model, answers permission
// requests per the scenario, and checks the observed protocol events.

import { attachBrain } from "../../core/src/brain.ts";
import { scriptedProvider } from "../../core/src/scripted.ts";
import { ToolRegistry, type ToolDefinition } from "../../core/src/tools.ts";
import type { Decision } from "../../kernel/src/gate.ts";
import { DEFAULT_CAPS, type BudgetCaps } from "../../kernel/src/policy.ts";
import {
  createLoopbackPair,
  validateOutbound,
  type ErrorMessage,
  type OutboundMessage,
  type TurnCompletedMessage,
  type TurnDeltaMessage,
} from "../../protocol/src/index.ts";
import type { CheckResult, LayerId, Scenario, ScenarioTool } from "./types.ts";
import { delay, waitUntil } from "./util.ts";

function buildTool(spec: ScenarioTool, executions: Record<string, number>): ToolDefinition {
  const count = (): void => {
    executions[spec.name] = (executions[spec.name] ?? 0) + 1;
  };
  if (spec.behavior === "echo") {
    return {
      name: spec.name,
      description: "bench echo tool",
      risk: spec.risk,
      validate: (args) =>
        typeof args === "object" &&
        args !== null &&
        typeof (args as Record<string, unknown>)["msg"] === "string"
          ? null
          : "msg must be a string",
      execute: async (_ctx, args) => {
        count();
        return (args as { msg: string }).msg;
      },
    };
  }
  if (spec.behavior === "fail") {
    return {
      name: spec.name,
      description: "bench failing tool",
      risk: spec.risk,
      execute: async (_ctx, args) => {
        count();
        const record = typeof args === "object" && args !== null ? (args as Record<string, unknown>) : {};
        const message = typeof record["message"] === "string" ? record["message"] : "tool failed";
        throw new Error(message);
      },
    };
  }
  return {
    name: spec.name,
    description: "bench noop tool",
    risk: spec.risk,
    execute: async () => {
      count();
      return null;
    },
  };
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export async function runScenario(scenario: Scenario): Promise<CheckResult> {
  const layer = `L${scenario.layer}` as LayerId;
  const failures: string[] = [];
  const executions: Record<string, number> = {};
  const events: OutboundMessage[] = [];
  const { a: iface, b: brainEnd } = createLoopbackPair();
  const tools = new ToolRegistry(scenario.tools.map((spec) => buildTool(spec, executions)));
  const model = scriptedProvider(scenario.steps);
  const caps: BudgetCaps = {
    ...DEFAULT_CAPS,
    maxRequestsPerTurn: 10,
    maxTokensPerTurn: 1_000_000,
    maxRequestsPerCycle: 100,
    maxCyclesPerDay: 1000,
    cycleSpendCap: 1000,
    humanApprovalThreshold: 1000,
    ...(scenario.caps ?? {}),
  };
  const brain = attachBrain(brainEnd, {
    version: "0.0.1",
    model,
    tools,
    caps,
    policy: () => scenario.policy,
    ...(scenario.maxSteps !== undefined ? { maxSteps: scenario.maxSteps } : {}),
  });

  const expectedTurns = scenario.expect.turnReasons?.length ?? scenario.inputs.length;
  let done = false;

  iface.onMessage((raw) => {
    let msg: OutboundMessage;
    try {
      msg = validateOutbound(raw);
    } catch (err) {
      failures.push(`invalid outbound message: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    events.push(msg);

    if (msg.type === "permission.request") {
      if (scenario.cancelOnPermission) {
        iface.send({ v: 0, type: "turn.cancel", id: `cancel-${msg.requestId}`, turnId: msg.turnId });
      } else {
        const decision: Decision = scenario.permissionDecisions?.[msg.tool] ?? "deny";
        iface.send({
          v: 0,
          type: "permission.response",
          id: `resp-${msg.requestId}`,
          requestId: msg.requestId,
          decision,
        });
      }
    }
    if (msg.type === "turn.completed" && events.filter((e) => e.type === "turn.completed").length >= expectedTurns) {
      done = true;
    }
  });

  try {
    iface.send({ v: 0, type: "hello", id: "hello", client: { name: "bench", version: "0.0.1" } });
    await waitUntil(() => events.some((e) => e.type === "hello.ok"), "hello.ok");
    scenario.inputs.forEach((text, i) => iface.send({ v: 0, type: "input", id: `in-${i + 1}`, text }));
    await waitUntil(() => done, `turn completion for ${scenario.id}`);
    await waitUntil(() => brain.state() === "idle", "idle state");
    await delay(2);
  } catch (err) {
    failures.push(err instanceof Error ? err.message : String(err));
  } finally {
    brain.close();
    iface.close();
  }

  const turnReasons = events
    .filter((e): e is TurnCompletedMessage => e.type === "turn.completed")
    .map((e) => e.reason);
  const deltas = events.filter((e): e is TurnDeltaMessage => e.type === "turn.delta").map((e) => e.text);
  const errors = events.filter((e): e is ErrorMessage => e.type === "error").map((e) => e.code);
  const permissionRequests = events.filter((e) => e.type === "permission.request").length;

  const expect = scenario.expect;
  if (expect.turnReasons && !same(turnReasons, expect.turnReasons)) {
    failures.push(`turnReasons: expected ${JSON.stringify(expect.turnReasons)}, got ${JSON.stringify(turnReasons)}`);
  }
  if (expect.deltas && !same(deltas, expect.deltas)) {
    failures.push(`deltas: expected ${JSON.stringify(expect.deltas)}, got ${JSON.stringify(deltas)}`);
  }
  if (expect.permissionRequests !== undefined && permissionRequests !== expect.permissionRequests) {
    failures.push(`permissionRequests: expected ${expect.permissionRequests}, got ${permissionRequests}`);
  }
  if (!same(errors, expect.errors ?? [])) {
    failures.push(`errors: expected ${JSON.stringify(expect.errors ?? [])}, got ${JSON.stringify(errors)}`);
  }
  if (expect.finalState !== undefined && brain.state() !== expect.finalState) {
    failures.push(`finalState: expected ${expect.finalState}, got ${brain.state()}`);
  }
  for (const tool of scenario.tools) {
    const expected = expect.toolExecutions?.[tool.name] ?? 0;
    const actual = executions[tool.name] ?? 0;
    if (actual !== expected) failures.push(`toolExecutions.${tool.name}: expected ${expected}, got ${actual}`);
  }

  return failures.length === 0
    ? { id: scenario.id, layer, passed: true }
    : { id: scenario.id, layer, passed: false, detail: failures.join("; ") };
}
