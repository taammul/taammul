// Tool registry (SPEC §4 C2). Tools declare risk + optional validator and
// require a Grant to execute; they never call the gate themselves.

import type { Grant, Risk } from "../../kernel/src/gate.ts";
import type { ToolSpec } from "./model.ts";

export interface ToolContext {
  readonly signal: AbortSignal;
  readonly callId: string;
  readonly turnId: string;
}

export interface ToolDefinition {
  name: string;
  description: string;
  risk: Risk;
  parameters?: Record<string, unknown>;
  /** Return an error message for malformed args, or null when valid. Runs before the gate. */
  validate?(args: unknown): string | null;
  execute(ctx: ToolContext, args: unknown, grant: Grant): Promise<unknown>;
}

export class ToolRegistry {
  readonly #tools = new Map<string, ToolDefinition>();

  constructor(definitions: readonly ToolDefinition[] = []) {
    for (const definition of definitions) this.register(definition);
  }

  register(definition: ToolDefinition): void {
    const name = definition.name.trim();
    if (name === "") throw new Error("tool name must not be empty");
    if (this.#tools.has(name)) throw new Error(`duplicate tool: ${name}`);
    this.#tools.set(name, definition);
  }

  get(name: string): ToolDefinition | undefined {
    return this.#tools.get(name);
  }

  has(name: string): boolean {
    return this.#tools.has(name);
  }

  names(): string[] {
    return [...this.#tools.keys()];
  }

  specs(): ToolSpec[] {
    return [...this.#tools.values()].map((tool) =>
      tool.parameters === undefined
        ? { name: tool.name, description: tool.description }
        : { name: tool.name, description: tool.description, parameters: tool.parameters },
    );
  }
}
