// Deterministic scripted model provider for tests and the deterministic bench (L2).

import type { ModelProvider, ModelRequest, ModelResponse } from "./model.ts";

export type ScriptedStep = Omit<ModelResponse, "text" | "toolCalls"> & {
  text?: string;
  toolCalls?: ModelResponse["toolCalls"];
};

export interface ScriptedProvider extends ModelProvider {
  /** Requests received so far (for assertions). */
  readonly calls: ModelRequest[];
  /** How many steps remain unconsumed. */
  remaining(): number;
}

export function scriptedProvider(
  steps: readonly ScriptedStep[],
  options: { id?: string; family?: string } = {},
): ScriptedProvider {
  const queue = [...steps];
  const calls: ModelRequest[] = [];
  return {
    id: options.id ?? "scripted/model",
    family: options.family ?? "scripted",
    calls,
    remaining: () => queue.length,
    async generate(request: ModelRequest): Promise<ModelResponse> {
      calls.push(request);
      if (request.signal.aborted) throw new Error("aborted");
      const step = queue.shift();
      if (!step) throw new Error("scripted provider: script exhausted");
      const response: ModelResponse = {};
      if (step.text !== undefined) response.text = step.text;
      if (step.toolCalls !== undefined) response.toolCalls = step.toolCalls;
      if (step.usage !== undefined) response.usage = step.usage;
      return response;
    },
  };
}
