#!/usr/bin/env node
// Headless brain over stdio (Taammul Protocol v0, NDJSON). An interface (CLI,
// TUI, IDE adapter) spawns this process and speaks framed JSON on stdin/stdout.
//
//   brain-cli --cwd <workspace> --model <provider/model[#variant]> [--auto]
//             [--max-steps N] [--timeout-ms N]

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createNdjsonDecoder, encodeFrame } from "../../protocol/src/codec.ts";
import type { ProtocolMessage } from "../../protocol/src/index.ts";
import { DEFAULT_CAPS } from "../../kernel/src/policy.ts";
import type { ActionRequest } from "../../kernel/src/gate.ts";
import { attachBrain, type BrainChannel } from "./brain.ts";
import { OpenCodeGatewayProvider } from "./opencode-gateway.ts";
import { createCodingTools } from "./tools-builtin.ts";
import { ToolRegistry } from "./tools.ts";

function arg(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const cwd = arg("--cwd");
const model = arg("--model");
if (cwd === undefined || cwd === "" || model === undefined || model === "") {
  console.error("usage: brain-cli --cwd <workspace> --model <provider/model[#variant]> [--auto] [--max-steps N]");
  process.exit(2);
}
const auto = process.argv.includes("--auto");
const maxStepsArg = arg("--max-steps");
const maxSteps = maxStepsArg !== undefined ? Number.parseInt(maxStepsArg, 10) : 12;
if (!Number.isFinite(maxSteps) || maxSteps <= 0) {
  console.error(`invalid --max-steps: ${String(maxStepsArg)}`);
  process.exit(2);
}

function createStdioChannel(): BrainChannel {
  const handlers = new Set<(message: unknown) => void>();
  let closed = false;
  const decoder = createNdjsonDecoder({
    onMessage: (raw) => {
      for (const handler of [...handlers]) handler(raw);
    },
    onError: (error) => {
      process.stderr.write(`[brain-cli] protocol error: ${error.code}: ${error.message}\n`);
    },
  });
  process.stdin.on("data", (chunk: Buffer) => decoder.push(chunk));
  process.stdin.on("end", () => {
    decoder.end();
    void shutdown();
  });
  process.stdin.on("error", () => {});
  return {
    send(message: ProtocolMessage): void {
      if (closed) return;
      try {
        process.stdout.write(encodeFrame(message));
      } catch {
        closed = true;
      }
    },
    onMessage(handler: (message: unknown) => void): () => void {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
  };
}

const provider = new OpenCodeGatewayProvider({ model, title: `taammul brain ${cwd}` });
const tools = new ToolRegistry(createCodingTools(cwd));
const channel = createStdioChannel();
const caps = {
  ...DEFAULT_CAPS,
  maxRequestsPerTurn: 24,
  maxTokensPerTurn: 250_000,
  maxRequestsPerCycle: 300,
  maxCyclesPerDay: 1000,
};

// In `--auto`, low/medium tools are allowed by policy; high-risk tools still go to
// the interface as a permission request (which decides allow_once or deny).
const policy = (req: ActionRequest): "allow" | "deny" | "ask" =>
  auto && (req.risk === "low" || req.risk === "medium") ? "allow" : "ask";

let projectInstructions = "";
try {
  const agentsFile = join(cwd, "AGENTS.md");
  if (existsSync(agentsFile)) projectInstructions = readFileSync(agentsFile, "utf8").trim();
} catch {
  projectInstructions = "";
}
const systemPrompt = [
  `You are Taammul, a careful coding agent working in the workspace at ${cwd}.`,
  "Use the provided tools to inspect the workspace and make changes. Prefer edit_file for targeted edits and write_file for new files.",
  "When the task is complete, give a short summary as your final answer.",
  ...(projectInstructions !== "" ? ["", "Project instructions (AGENTS.md):", projectInstructions] : []),
].join("\n");

const brain = attachBrain(channel, {
  version: "0.0.1",
  model: provider,
  tools,
  caps,
  policy,
  systemPrompt,
  maxSteps,
});

let shuttingDown = false;
async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  brain.close();
  await provider.close();
}

process.on("SIGTERM", () => {
  void shutdown().finally(() => process.exit(0));
});
process.on("SIGINT", () => {
  void shutdown().finally(() => process.exit(0));
});
