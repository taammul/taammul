// Model provider interface (SPEC §4 C5). Provider-agnostic; the default adapter
// targets opencode-go. Claude/Anthropic ids are rejected by kernel policy.

export interface ToolSpec {
  name: string;
  description: string;
  parameters?: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  args: unknown;
}

export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string; toolCalls?: ToolCall[] }
  | { role: "tool"; toolCallId: string; content: string };

export interface ModelRequest {
  messages: ChatMessage[];
  tools: ToolSpec[];
  signal: AbortSignal;
}

export interface ModelUsage {
  /** non-cached prompt tokens */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface ModelResponse {
  text?: string;
  toolCalls?: ToolCall[];
  usage?: ModelUsage;
}

export interface ModelProvider {
  readonly id: string;
  /** model family; the reviewer policy requires the reviewer's family to differ from the implementer's */
  readonly family: string;
  generate(request: ModelRequest): Promise<ModelResponse>;
}
