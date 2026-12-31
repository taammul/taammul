// Live model provider via the local OpenCode server's stateless session
// generation endpoint (`opencode api POST /api/session/{id}/generate`). This
// calls the raw model with our own transcript and tool protocol — it does NOT
// use OpenCode's agent loop — so Taammul's loop is what gets compared.
// The session only supplies the provider/model context and token accounting.

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { isForbiddenProvider } from "../../kernel/src/policy.ts";
import type { ModelProvider, ModelRequest, ModelResponse, ToolCall } from "./model.ts";

const execFileAsync = promisify(execFile);

export interface ParsedModelRef {
  providerID: string;
  id: string;
  variant?: string;
}

export function parseModelRef(model: string): ParsedModelRef {
  const trimmed = model.trim();
  if (trimmed === "") throw new Error("model id must not be empty");
  if (isForbiddenProvider(trimmed)) throw new Error(`forbidden model (No-Claude rule): ${model}`);
  const [refRaw = "", variant] = trimmed.split("#");
  const slash = refRaw.indexOf("/");
  if (slash <= 0 || slash === refRaw.length - 1) {
    throw new Error(`model must be provider/model[#variant]: ${model}`);
  }
  return {
    providerID: refRaw.slice(0, slash),
    id: refRaw.slice(slash + 1),
    ...(variant !== undefined && variant !== "" ? { variant } : {}),
  };
}

/** Flatten a ModelRequest into one prompt for the stateless generation endpoint. */
export function renderGatewayPrompt(request: ModelRequest): string {
  const lines: string[] = [];
  lines.push("You are the reasoning engine inside Taammul's agent loop.");
  lines.push("Reply with EXACTLY ONE JSON object and nothing else (no markdown fences, no prose).");
  lines.push('To call a tool: {"tool": "<tool name>", "args": { ... }}');
  lines.push('To finish with your answer: {"final": "<text>"}');
  if (request.tools.length > 0) {
    lines.push("", "Available tools (JSON schemas):");
    for (const tool of request.tools) lines.push(JSON.stringify(tool));
  }
  const system = request.messages
    .filter((message) => message.role === "system")
    .map((message) => message.content)
    .join("\n\n");
  if (system !== "") lines.push("", "SYSTEM:", system);
  lines.push("", "CONVERSATION:");
  for (const message of request.messages) {
    if (message.role === "user") {
      lines.push(`USER:\n${message.content}`);
    } else if (message.role === "assistant") {
      if (message.toolCalls !== undefined && message.toolCalls.length > 0) {
        lines.push(`ASSISTANT (tool calls):\n${JSON.stringify(message.toolCalls)}`);
      } else {
        lines.push(`ASSISTANT:\n${message.content}`);
      }
    } else if (message.role === "tool") {
      lines.push(`TOOL RESULT (${message.toolCallId}):\n${message.content}`);
    }
  }
  lines.push("", "Respond with the next JSON object only.");
  return lines.join("\n");
}

export interface ParsedModelAction {
  text?: string;
  toolCalls?: ToolCall[];
}

export function parseModelAction(text: string, newCallId: () => string): ParsedModelAction {
  let cleaned = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(cleaned);
  if (fenced !== null) cleaned = (fenced[1] ?? "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start !== -1 && end > start) {
    try {
      const parsed: unknown = JSON.parse(cleaned.slice(start, end + 1));
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        if (typeof rec["tool"] === "string" && rec["tool"] !== "") {
          return {
            toolCalls: [
              {
                id: newCallId(),
                name: rec["tool"],
                args: rec["args"] !== undefined ? rec["args"] : {},
              },
            ],
          };
        }
        if (typeof rec["final"] === "string") return { text: rec["final"] };
        if (typeof rec["text"] === "string") return { text: rec["text"] };
      }
    } catch {
      // fall through: treat as plain text
    }
  }
  return { text: cleaned };
}

export interface OpenCodeGatewayOptions {
  model: string;
  title?: string;
  command?: string;
  timeoutMs?: number;
  /** OpenCode session agent whose context wraps the stateless generate call.
   * Default "summary": minimal system prompt, no native tools, no coding persona. */
  agent?: string;
}

export class OpenCodeGatewayProvider implements ModelProvider {
  readonly id: string;
  readonly family: string;
  readonly #ref: ParsedModelRef;
  readonly #title: string;
  readonly #command: string;
  readonly #timeoutMs: number;
  readonly #agent: string;
  #sessionId: string | null = null;
  #calls = 0;

  constructor(opts: OpenCodeGatewayOptions) {
    this.#ref = parseModelRef(opts.model);
    this.id = opts.model;
    this.family = this.#ref.id;
    this.#title = opts.title ?? `taammul brain ${randomUUID().slice(0, 8)}`;
    this.#command = opts.command ?? "opencode";
    this.#timeoutMs = opts.timeoutMs ?? 180_000;
    this.#agent = opts.agent ?? "summary";
  }

  get sessionId(): string | null {
    return this.#sessionId;
  }

  async #api(args: readonly string[]): Promise<string> {
    const { stdout } = await execFileAsync(this.#command, ["api", ...args], {
      timeout: this.#timeoutMs,
      maxBuffer: 32 * 1024 * 1024,
    });
    return String(stdout);
  }

  async start(): Promise<void> {
    if (this.#sessionId !== null) return;
    const body = JSON.stringify({ title: this.#title, agent: this.#agent, model: this.#ref });
    const raw = await this.#api(["POST", "/api/session", "-d", body]);
    const parsed = JSON.parse(raw) as { data?: { id?: unknown }; id?: unknown };
    const id = parsed.data?.id ?? parsed.id;
    if (typeof id !== "string" || id === "") throw new Error("opencode api did not return a session id");
    this.#sessionId = id;
  }

  async close(): Promise<void> {
    const id = this.#sessionId;
    this.#sessionId = null;
    if (id === null) return;
    try {
      await this.#api(["DELETE", `/api/session/${id}`]);
    } catch {
      // best effort cleanup
    }
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    await this.start();
    if (request.signal.aborted) throw new Error("aborted");
    const id = this.#sessionId;
    if (id === null) throw new Error("provider session is not open");
    const prompt = renderGatewayPrompt(request);
    const raw = await this.#api([
      "POST",
      `/api/session/${id}/generate`,
      "-d",
      JSON.stringify({ prompt }),
    ]);
    const parsed = JSON.parse(raw) as {
      data?: {
        text?: unknown;
        tokens?: { input?: unknown; output?: unknown; cache?: { read?: unknown; write?: unknown } };
      };
    };
    const text = typeof parsed.data?.text === "string" ? parsed.data.text : "";
    if (process.env["TAAMMUL_DEBUG_GATEWAY"] === "1") {
      process.stderr.write(`[gateway debug] raw=${JSON.stringify(text.slice(0, 600))}\n`);
    }
    const tokens = parsed.data?.tokens ?? {};
    const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
    const usage = {
      inputTokens: num(tokens.input),
      outputTokens: num(tokens.output),
      cacheReadTokens: num(tokens.cache?.read),
      cacheWriteTokens: num(tokens.cache?.write),
    };
    const action = parseModelAction(text, () => `call_${++this.#calls}`);
    return {
      ...(action.text !== undefined ? { text: action.text } : {}),
      ...(action.toolCalls !== undefined ? { toolCalls: action.toolCalls } : {}),
      usage,
    };
  }
}
