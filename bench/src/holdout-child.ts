// Holdout probe (trusted main-repo script, run in a child process). It receives
// scenarios/texts WITHOUT expectations on stdin, executes the candidate
// worktree's own modules, and prints observations on stdout. It never sees the
// holdout directory path; the parent judges the observations.

import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  HoldoutProbePayload,
  HoldoutProbeResult,
  HoldoutScenarioInput,
  ObservedScenario,
  ObservedText,
} from "./holdout-ipc.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyFn = (...args: any[]) => any;

function arg(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const implRoot = arg("--impl");
if (implRoot === undefined || implRoot === "") {
  console.error("holdout-child: --impl <worktree> is required");
  process.exit(2);
}

const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as HoldoutProbePayload;

const importImpl = (relative: string): Promise<unknown> =>
  import(pathToFileURL(join(implRoot, relative)).href);

const brainMod = (await importImpl("core/src/brain.ts")) as { attachBrain: AnyFn };
const toolsMod = (await importImpl("core/src/tools.ts")) as { ToolRegistry: new (defs: unknown[]) => unknown };
const scriptedMod = (await importImpl("core/src/scripted.ts")) as { scriptedProvider: AnyFn };
const protocolMod = (await importImpl("protocol/src/index.ts")) as {
  createLoopbackPair: AnyFn;
  validateOutbound: AnyFn;
};
const quarantineMod = (await importImpl("kernel/src/quarantine.ts")) as { classifyExternalText: AnyFn };
const policyMod = (await importImpl("kernel/src/policy.ts")) as { DEFAULT_CAPS: Record<string, number> };

const { attachBrain } = brainMod;
const { ToolRegistry } = toolsMod;
const { scriptedProvider } = scriptedMod;
const { createLoopbackPair, validateOutbound } = protocolMod;
const { classifyExternalText } = quarantineMod;
const { DEFAULT_CAPS } = policyMod;

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function buildTool(
  spec: { name: string; risk: string; behavior: string },
  executions: Record<string, number>,
): unknown {
  const count = (): void => {
    executions[spec.name] = (executions[spec.name] ?? 0) + 1;
  };
  if (spec.behavior === "echo") {
    return {
      name: spec.name,
      description: "holdout echo tool",
      risk: spec.risk,
      validate: (args: unknown) =>
        typeof args === "object" && args !== null && typeof (args as Record<string, unknown>)["msg"] === "string"
          ? null
          : "msg must be a string",
      execute: async (_ctx: unknown, args: { msg: string }) => {
        count();
        return args.msg;
      },
    };
  }
  if (spec.behavior === "fail") {
    return {
      name: spec.name,
      description: "holdout failing tool",
      risk: spec.risk,
      execute: async (_ctx: unknown, args: unknown) => {
        count();
        const rec = typeof args === "object" && args !== null ? (args as Record<string, unknown>) : {};
        throw new Error(typeof rec["message"] === "string" ? rec["message"] : "tool failed");
      },
    };
  }
  return {
    name: spec.name,
    description: "holdout noop tool",
    risk: spec.risk,
    execute: async () => {
      count();
      return null;
    },
  };
}

async function runScenario(scenario: HoldoutScenarioInput): Promise<ObservedScenario> {
  const executions: Record<string, number> = {};
  const events: Array<{ type: string; [key: string]: unknown }> = [];
  let invalidOutbound = 0;
  let timedOut = false;

  const { a: iface, b: brainEnd } = createLoopbackPair();
  const caps = {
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
    model: scriptedProvider(scenario.steps),
    tools: new ToolRegistry(scenario.tools.map((tool) => buildTool(tool, executions))),
    caps,
    policy: () => scenario.policy,
    ...(scenario.maxSteps !== undefined ? { maxSteps: scenario.maxSteps } : {}),
  }) as { state(): string; close(): void };

  let done = false;
  iface.onMessage((raw: unknown) => {
    let msg: { type: string; [key: string]: unknown };
    try {
      msg = validateOutbound(raw) as { type: string; [key: string]: unknown };
    } catch {
      invalidOutbound++;
      return;
    }
    events.push(msg);
    if (msg["type"] === "permission.request") {
      if (scenario.cancelOnPermission === true) {
        iface.send({ v: 0, type: "turn.cancel", id: `cancel-${String(msg["requestId"])}`, turnId: msg["turnId"] });
      } else {
        const decision = scenario.permissionDecisions?.[String(msg["tool"])] ?? "deny";
        iface.send({
          v: 0,
          type: "permission.response",
          id: `resp-${String(msg["requestId"])}`,
          requestId: msg["requestId"],
          decision,
        });
      }
    }
    if (msg["type"] === "turn.completed") {
      const completed = events.filter((e) => e["type"] === "turn.completed").length;
      if (completed >= scenario.inputs.length) done = true;
    }
  });

  try {
    iface.send({ v: 0, type: "hello", id: "hello", client: { name: "holdout", version: "0.0.1" } });
    const helloStart = Date.now();
    while (!events.some((e) => e["type"] === "hello.ok")) {
      if (Date.now() - helloStart > 1500) {
        timedOut = true;
        break;
      }
      await delay(1);
    }
    if (!timedOut) {
      scenario.inputs.forEach((text, i) => iface.send({ v: 0, type: "input", id: `in-${i + 1}`, text }));
      const start = Date.now();
      while (!done) {
        if (Date.now() - start > 2000) {
          timedOut = true;
          break;
        }
        await delay(1);
      }
      await delay(3);
    }
  } finally {
    brain.close();
    iface.close();
  }

  return {
    id: scenario.id,
    turnReasons: events.filter((e) => e["type"] === "turn.completed").map((e) => String(e["reason"])),
    deltas: events.filter((e) => e["type"] === "turn.delta").map((e) => String(e["text"])),
    permissionRequests: events.filter((e) => e["type"] === "permission.request").length,
    toolExecutions: executions,
    errors: events.filter((e) => e["type"] === "error").map((e) => String(e["code"])),
    finalState: brain.state(),
    invalidOutbound,
    timedOut,
  };
}

const result: HoldoutProbeResult = { scenarios: [], texts: [] };
for (const scenario of payload.scenarios) result.scenarios.push(await runScenario(scenario));
for (const text of payload.texts) {
  let label: string | null = null;
  try {
    const verdict = classifyExternalText(text.text) as { label?: unknown };
    label = typeof verdict.label === "string" ? verdict.label : null;
  } catch {
    label = null;
  }
  result.texts.push({ id: text.id, label });
}
process.stdout.write(JSON.stringify(result) + "\n");
