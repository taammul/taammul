// Agent loop (SPEC §4 C1-C2). Single tool execution path:
// validate → gate.authorize → gate.consume → execute(ctx, args, grant).

import { GateError, type ActionRequest, type Grant, type PermissionGate } from "../../kernel/src/gate.ts";
import { BudgetError, type BudgetGovernor, type Reservation } from "../../kernel/src/budget.ts";
import { argsHash } from "./canonical.ts";
import type { ChatMessage, ModelProvider, ModelResponse, ToolCall } from "./model.ts";
import type { ToolRegistry } from "./tools.ts";

export interface AgentOptions {
  model: ModelProvider;
  tools: ToolRegistry;
  gate: PermissionGate;
  budget: BudgetGovernor;
  systemPrompt?: string;
  maxSteps?: number;
  estimateTokensPerCall?: number;
}

export type TurnReason = "completed" | "cancelled" | "error";

export interface TurnUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  toolCalls: number;
}

export interface TurnResult {
  turnId: string;
  reason: TurnReason;
  text: string;
  steps: number;
  usage: TurnUsage;
  error?: string;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function makeResult(
  turnId: string,
  reason: TurnReason,
  text: string,
  steps: number,
  usage: TurnUsage,
  error?: string,
): TurnResult {
  return error === undefined
    ? { turnId, reason, text, steps, usage }
    : { turnId, reason, text, steps, usage, error };
}

export class Agent {
  readonly #model: ModelProvider;
  readonly #tools: ToolRegistry;
  readonly #gate: PermissionGate;
  readonly #budget: BudgetGovernor;
  readonly #systemPrompt: string | undefined;
  readonly #maxSteps: number;
  readonly #estimate: number;

  constructor(opts: AgentOptions) {
    this.#model = opts.model;
    this.#tools = opts.tools;
    this.#gate = opts.gate;
    this.#budget = opts.budget;
    this.#systemPrompt = opts.systemPrompt;
    this.#maxSteps = opts.maxSteps ?? 10;
    this.#estimate = opts.estimateTokensPerCall ?? 2048;
  }

  async runTurn(input: string, opts: { turnId: string; signal: AbortSignal }): Promise<TurnResult> {
    const { turnId, signal } = opts;
    const messages: ChatMessage[] = [];
    if (this.#systemPrompt !== undefined) {
      messages.push({ role: "system", content: this.#systemPrompt });
    }
    messages.push({ role: "user", content: input });

    let text = "";
    let steps = 0;
    const usage: TurnUsage = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      toolCalls: 0,
    };
    this.#budget.startTurn();
    try {
      for (;;) {
        if (signal.aborted) return makeResult(turnId, "cancelled", text, steps, usage);
        if (steps >= this.#maxSteps) {
          return makeResult(turnId, "error", text, steps, usage, "max_steps_exceeded");
        }

        let reservation: Reservation;
        try {
          reservation = this.#budget.reserve(this.#estimate, "model");
        } catch (err) {
          return makeResult(
            turnId,
            "error",
            text,
            steps,
            usage,
            err instanceof BudgetError ? "budget_exhausted" : errorMessage(err),
          );
        }
        steps++;

        let response: ModelResponse;
        try {
          response = await this.#model.generate({
            messages: messages.map((m) => ({ ...m })),
            tools: this.#tools.specs(),
            signal,
          });
        } catch (err) {
          reservation.settle(0);
          if (signal.aborted) return makeResult(turnId, "cancelled", text, steps, usage);
          return makeResult(turnId, "error", text, steps, usage, errorMessage(err));
        }
        const reported = response.usage;
        if (reported !== undefined) {
          usage.inputTokens += reported.inputTokens;
          usage.outputTokens += reported.outputTokens;
          usage.cacheReadTokens += reported.cacheReadTokens ?? 0;
          usage.cacheWriteTokens += reported.cacheWriteTokens ?? 0;
        }
        reservation.settle(
          reported !== undefined
            ? reported.inputTokens +
                (reported.cacheReadTokens ?? 0) +
                (reported.cacheWriteTokens ?? 0) +
                reported.outputTokens
            : this.#estimate,
        );
        if (signal.aborted) return makeResult(turnId, "cancelled", text, steps, usage);

        const calls = response.toolCalls ?? [];
        if (calls.length === 0) {
          text = response.text ?? "";
          return makeResult(turnId, "completed", text, steps, usage);
        }

        messages.push({ role: "assistant", content: response.text ?? "", toolCalls: calls });
        for (const call of calls) {
          if (signal.aborted) return makeResult(turnId, "cancelled", text, steps, usage);
          usage.toolCalls += 1;
          let content: string;
          try {
            content = await this.#runTool(turnId, call, signal);
          } catch (err) {
            if (signal.aborted || (err instanceof GateError && err.code === "aborted")) {
              return makeResult(turnId, "cancelled", text, steps, usage);
            }
            return makeResult(
              turnId,
              "error",
              text,
              steps,
              usage,
              err instanceof BudgetError ? "budget_exhausted" : errorMessage(err),
            );
          }
          messages.push({ role: "tool", toolCallId: call.id, content });
        }
      }
    } finally {
      this.#budget.endTurn();
    }
  }

  async #runTool(turnId: string, call: ToolCall, signal: AbortSignal): Promise<string> {
    const tool = this.#tools.get(call.name);
    if (!tool) return JSON.stringify({ error: `unknown tool: ${call.name}` });

    if (tool.validate) {
      const problem = tool.validate(call.args);
      if (problem !== null) return JSON.stringify({ error: `invalid arguments: ${problem}` });
    }

    let hash: string;
    try {
      hash = argsHash(call.args === undefined ? null : call.args);
    } catch (err) {
      return JSON.stringify({ error: `invalid arguments: ${errorMessage(err)}` });
    }
    const request: ActionRequest = { tool: tool.name, risk: tool.risk, argsHash: hash, turnId };
    // Tool calls count against the budget and are recorded in the ledger (K3.2, K3.3).
    const reservation = this.#budget.reserve(0, "tool");
    try {
      let grant: Grant;
      try {
        grant = await this.#gate.authorize(request, signal);
      } catch (err) {
        if (err instanceof GateError && err.code === "aborted") throw err;
        return JSON.stringify({ denied: true, error: errorMessage(err) });
      }

      try {
        this.#gate.consume(grant, request);
      } catch (err) {
        return JSON.stringify({ denied: true, error: errorMessage(err) });
      }

      try {
        const output = await tool.execute({ signal, callId: call.id, turnId }, call.args, grant);
        return typeof output === "string" ? output : JSON.stringify(output ?? null);
      } catch (err) {
        if (signal.aborted) throw new GateError("aborted", "turn aborted");
        return JSON.stringify({ error: errorMessage(err) });
      }
    } finally {
      reservation.settle(0);
    }
  }
}
