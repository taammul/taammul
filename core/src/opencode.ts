// OpenCode CLI model adapter: real implementer + independent read-only reviewer.
// All model access is guarded: Claude/Anthropic ids are rejected (CONSTITUTION §8).

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Candidate, CycleSpec, ReviewVerdict } from "../../kernel/src/loop.ts";
import { isForbiddenProvider } from "../../kernel/src/policy.ts";
import { makeRoleUsage, type RoleUsage } from "../../kernel/src/usage.ts";
import { git } from "./git.ts";

const execFileAsync = promisify(execFile);

export function assertModelAllowed(model: string): void {
  if (model.trim() === "") throw new Error("model id must not be empty");
  if (isForbiddenProvider(model)) throw new Error(`forbidden model (No-Claude rule): ${model}`);
}

export interface OpenCodeUsage {
  /** prompt tokens not served from cache */
  inputTokens: number;
  /** prompt tokens served from the prompt cache */
  cacheReadTokens: number;
  /** prompt tokens written to the prompt cache */
  cacheWriteTokens: number;
  outputTokens: number;
  costUnits: number;
}

export interface OpenCodeResult {
  text: string;
  sessionId: string | null;
  usage: OpenCodeUsage;
  eventCount: number;
}

/** Parse `opencode run --format json` JSONL output. */
export function parseOpenCodeOutput(stdout: string): OpenCodeResult {
  const byMessage = new Map<string, string[]>();
  let sessionId: string | null = null;
  let usage: OpenCodeUsage = {
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    costUnits: 0,
  };
  let eventCount = 0;

  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    let event: unknown;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (typeof event !== "object" || event === null) continue;
    eventCount++;
    const e = event as { type?: unknown; sessionID?: unknown; part?: Record<string, unknown> };
    if (sessionId === null && typeof e.sessionID === "string") sessionId = e.sessionID;
    if (typeof e.type !== "string" || typeof e.part !== "object" || e.part === null) continue;
    const part = e.part;

    if (e.type === "text" && typeof part["text"] === "string") {
      const messageId = typeof part["messageID"] === "string" ? part["messageID"] : "default";
      const list = byMessage.get(messageId) ?? [];
      list.push(part["text"]);
      byMessage.set(messageId, list);
    }
    if (e.type === "step_finish" && typeof part["tokens"] === "object" && part["tokens"] !== null) {
      const tokens = part["tokens"] as { input?: unknown; output?: unknown; cache?: unknown };
      const cache =
        typeof tokens.cache === "object" && tokens.cache !== null
          ? (tokens.cache as { read?: unknown; write?: unknown })
          : {};
      const input = typeof tokens.input === "number" ? tokens.input : 0;
      const output = typeof tokens.output === "number" ? tokens.output : 0;
      const cacheRead = typeof cache.read === "number" ? cache.read : 0;
      const cacheWrite = typeof cache.write === "number" ? cache.write : 0;
      const cost = typeof part["cost"] === "number" ? part["cost"] : 0;
      usage = {
        inputTokens: usage.inputTokens + input,
        cacheReadTokens: usage.cacheReadTokens + cacheRead,
        cacheWriteTokens: usage.cacheWriteTokens + cacheWrite,
        outputTokens: usage.outputTokens + output,
        costUnits: usage.costUnits + cost,
      };
    }
  }

  const texts = [...byMessage.values()];
  const last = texts.length > 0 ? (texts[texts.length - 1] ?? []) : [];
  return { text: last.join("\n").trim(), sessionId, usage, eventCount };
}

export interface RunOpenCodeOptions {
  cwd: string;
  prompt: string;
  model: string;
  agent?: string;
  auto?: boolean;
  title?: string;
  timeoutMs?: number;
  command?: string;
  /** Create the session archived so scripted runs stay out of session lists. Default true. */
  archived?: boolean;
}

export async function runOpenCode(opts: RunOpenCodeOptions): Promise<OpenCodeResult> {
  assertModelAllowed(opts.model);
  const args = ["run", "--format", "json"];
  if (opts.archived !== false) args.push("--archived");
  args.push("--model", opts.model);
  if (opts.title !== undefined) args.push("--title", opts.title);
  if (opts.agent !== undefined) args.push("--agent", opts.agent);
  if (opts.auto === true) args.push("--auto");
  args.push(opts.prompt);

  const timeoutMs = opts.timeoutMs ?? 900_000;
  try {
    const { stdout, stderr } = await execFileAsync(opts.command ?? "opencode", args, {
      cwd: opts.cwd,
      // The opencode CLI resolves its project directory from PWD; execFile changes
      // the real cwd but not PWD, so a worktree run would edit the main checkout.
      env: { ...process.env, PWD: opts.cwd },
      timeout: timeoutMs,
      maxBuffer: 128 * 1024 * 1024,
      killSignal: "SIGKILL",
    });
    const result = parseOpenCodeOutput(String(stdout));
    if (result.eventCount === 0) {
      throw new Error(`opencode produced no events: ${String(stderr).slice(-1000)}`);
    }
    return result;
  } catch (err) {
    const e = err as { stdout?: string | Buffer; stderr?: string | Buffer; killed?: boolean; signal?: string; message?: string };
    // The failed run may still have created a session: clean it up before throwing.
    const parsed = parseOpenCodeOutput(String(e.stdout ?? ""));
    if (parsed.sessionId !== null) await deleteOpenCodeSession(parsed.sessionId, { command: opts.command ?? "opencode" });
    if (err instanceof Error && err.message.startsWith("opencode produced no events")) throw err;
    if (e.killed === true || e.signal === "SIGKILL") {
      throw new Error(`opencode timed out after ${timeoutMs}ms`);
    }
    const detail = String(e.stderr ?? "").trim() || parsed.text || e.message || "unknown error";
    throw new Error(`opencode failed: ${detail.slice(-1500)}`);
  }
}

export interface ParsedReview {
  verdict: "ship" | "findings";
  findings?: string[];
}

/** Parse the reviewer's final text: FINAL_VERDICT: SHIP | FIX | BLOCKED. */
export function parseReviewVerdict(text: string): ParsedReview {
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  let verdict: "ship" | "findings" = "findings";
  let verdictIndex = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    const match = /^FINAL_VERDICT:\s*(SHIP|FIX|BLOCKED)\b/i.exec(lines[i] ?? "");
    if (match) {
      verdict = (match[1] ?? "").toUpperCase() === "SHIP" ? "ship" : "findings";
      verdictIndex = i;
      break;
    }
  }
  const body = lines.slice(0, verdictIndex === -1 ? undefined : verdictIndex).filter((line) => line !== "");
  if (verdict === "ship") return { verdict };
  const findings =
    verdictIndex === -1
      ? [...body.slice(-12), "reviewer did not return a FINAL_VERDICT line"]
      : body.slice(-12);
  return {
    verdict,
    findings: findings.length > 0 ? findings : ["reviewer requested fixes without findings"],
  };
}

export interface OpenCodeImplementerConfig {
  model: string;
  agent?: string;
  timeoutMs?: number;
  log?: (line: string) => void;
}

/** Coding agent running inside an isolated cycle worktree. It never commits. */
export function createOpenCodeImplementer(
  config: OpenCodeImplementerConfig,
): (worktreePath: string, spec: CycleSpec) => Promise<{ usage: RoleUsage }> {
  assertModelAllowed(config.model);
  return async (worktreePath, spec) => {
    const prompt = [
      "You are the implementer for one Taammul improvement cycle, working inside an isolated git worktree (the current directory).",
      "",
      `Cycle: ${spec.id}`,
      `Kind: ${spec.kind}`,
      `Task: ${spec.title}`,
      "",
      "Read CONSTITUTION.md, ARCHITECTURE.md, SPEC.md and PROCESS.md before changing anything.",
      "Do not edit kernel/mode, CONSTITUTION.md, LICENSE* or bench/versions (protected / always-human).",
      "Keep the change minimal and in scope. Add or update tests when behavior changes.",
      "Run `pnpm verify` in this directory and fix failures until it is green.",
      "Do not commit; leave the changes in the working tree. Finish with a short summary of files changed.",
    ].join("\n");

    const result = await runOpenCode({
      cwd: worktreePath,
      prompt,
      model: config.model,
      agent: config.agent ?? "build",
      auto: true,
      title: `taammul cycle ${spec.id}`,
      ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
    });
    let toolCalls = 0;
    if (result.sessionId !== null) {
      const exported = await readOpenCodeSessionUsage(result.sessionId);
      if (exported !== null) toolCalls = exported.toolCalls;
    }
    const usage = makeRoleUsage("implementer", {
      model: config.model,
      sessionId: result.sessionId,
      inputTokens: result.usage.inputTokens,
      cacheReadTokens: result.usage.cacheReadTokens,
      cacheWriteTokens: result.usage.cacheWriteTokens,
      outputTokens: result.usage.outputTokens,
      toolCalls,
      costUnits: result.usage.costUnits,
    });
    config.log?.(
      `[implementer ${config.model}] ${usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens + usage.outputTokens} tokens, cache hit ${(usage.cacheHitRate * 100).toFixed(0)}%, session ${result.sessionId ?? "?"}`,
    );
    return { usage };
  };
}

export interface OpenCodeReviewerConfig {
  model: string;
  agent?: string;
  timeoutMs?: number;
  maxDiffChars?: number;
  log?: (line: string) => void;
}

/** Read-only independent reviewer over the cycle diff. */
export function createOpenCodeReviewer(
  config: OpenCodeReviewerConfig,
): (worktreePath: string, candidate: Candidate) => Promise<ReviewVerdict> {
  assertModelAllowed(config.model);
  return async (worktreePath, candidate) => {
    const baseSha = candidate.baseSha;
    if (baseSha === undefined || baseSha.trim() === "") {
      throw new Error("candidate is missing trusted baseSha; refusing to review only HEAD~1");
    }
    let diff = "";
    try {
      // Review every change since the trusted base, not just the last commit.
      diff = (await git(worktreePath, ["diff", baseSha, "HEAD"])).stdout;
    } catch {
      diff = "(diff unavailable)";
    }
    const maxChars = config.maxDiffChars ?? 60_000;
    const diffText =
      diff.length > maxChars
        ? `${diff.slice(0, maxChars)}\n... (diff truncated, ${diff.length - maxChars} chars omitted)`
        : diff;

    const prompt = [
      "You are the independent read-only reviewer for one Taammul improvement cycle.",
      "The current directory is the candidate's isolated git worktree. You are in plan mode: do not modify files.",
      "Read CONSTITUTION.md, ARCHITECTURE.md, SPEC.md and PROCESS.md as needed.",
      "",
      `Candidate: ${candidate.id} — ${candidate.title} (${candidate.kind})`,
      `Changed files: ${candidate.files.join(", ") || "(none)"}`,
      "",
      "Review this diff for correctness, regressions, spec/constitution violations, security problems, and dishonest tests.",
      "```diff",
      diffText,
      "```",
      "",
      "End with a standalone line `FINAL_VERDICT: SHIP` or `FINAL_VERDICT: FIX`, preceded by numbered findings if any.",
    ].join("\n");

    const result = await runOpenCode({
      cwd: worktreePath,
      prompt,
      model: config.model,
      agent: config.agent ?? "plan",
      auto: false,
      title: `taammul review ${candidate.id}`,
      ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
    });
    let toolCalls = 0;
    if (result.sessionId !== null) {
      const exported = await readOpenCodeSessionUsage(result.sessionId);
      if (exported !== null) toolCalls = exported.toolCalls;
    }
    const usage = makeRoleUsage("reviewer", {
      model: config.model,
      sessionId: result.sessionId,
      inputTokens: result.usage.inputTokens,
      cacheReadTokens: result.usage.cacheReadTokens,
      cacheWriteTokens: result.usage.cacheWriteTokens,
      outputTokens: result.usage.outputTokens,
      toolCalls,
      costUnits: result.usage.costUnits,
    });
    config.log?.(
      `[reviewer ${config.model}] ${usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens + usage.outputTokens} tokens, cache hit ${(usage.cacheHitRate * 100).toFixed(0)}%, session ${result.sessionId ?? "?"}`,
    );
    const parsed = parseReviewVerdict(result.text);
    return {
      verdict: parsed.verdict,
      ...(parsed.findings !== undefined ? { findings: parsed.findings } : {}),
      reviewerFamily: config.model,
      usage,
    };
  };
}

// ---------------------------------------------------------------------------
// Session usage export + cleanup. Cycle sessions are archived at creation and
// deleted by the operator CLI after their usage is recorded in the ledger.
// ---------------------------------------------------------------------------

export interface SessionUsageExport {
  sessionId: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  toolCalls: number;
  costUnits: number;
}

export function parseSessionExport(json: string): SessionUsageExport | null {
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    return null;
  }
  if (typeof data !== "object" || data === null) return null;
  const info = (data as { info?: unknown }).info;
  if (typeof info !== "object" || info === null) return null;
  const rec = info as Record<string, unknown>;
  const tokens =
    typeof rec["tokens"] === "object" && rec["tokens"] !== null
      ? (rec["tokens"] as Record<string, unknown>)
      : {};
  const cache =
    typeof tokens["cache"] === "object" && tokens["cache"] !== null
      ? (tokens["cache"] as Record<string, unknown>)
      : {};
  const modelRec =
    typeof rec["model"] === "object" && rec["model"] !== null
      ? (rec["model"] as Record<string, unknown>)
      : {};
  const provider = typeof modelRec["providerID"] === "string" ? modelRec["providerID"] : "";
  const modelId = typeof modelRec["id"] === "string" ? modelRec["id"] : "";
  const model = provider !== "" && modelId !== "" ? `${provider}/${modelId}` : modelId || provider || "(unknown)";
  const num = (value: unknown): number =>
    typeof value === "number" && Number.isFinite(value) ? value : 0;
  let toolCalls = 0;
  const messages = (data as { messages?: unknown }).messages;
  if (Array.isArray(messages)) {
    for (const message of messages) {
      if (typeof message !== "object" || message === null) continue;
      const content = (message as { content?: unknown }).content;
      if (Array.isArray(content)) {
        for (const part of content) {
          if (typeof part === "object" && part !== null && (part as { type?: unknown }).type === "tool") toolCalls++;
        }
      }
    }
  }
  return {
    sessionId: typeof rec["id"] === "string" ? rec["id"] : "",
    model,
    inputTokens: num(tokens["input"]),
    outputTokens: num(tokens["output"]),
    cacheReadTokens: num(cache["read"]),
    cacheWriteTokens: num(cache["write"]),
    toolCalls,
    costUnits: num(rec["cost"]),
  };
}

/** Read a session's cumulative token usage via `opencode session export`. */
export async function readOpenCodeSessionUsage(
  sessionId: string,
  opts: { command?: string; timeoutMs?: number } = {},
): Promise<SessionUsageExport | null> {
  try {
    const { stdout } = await execFileAsync(opts.command ?? "opencode", ["session", "export", sessionId], {
      timeout: opts.timeoutMs ?? 30_000,
      maxBuffer: 128 * 1024 * 1024,
    });
    return parseSessionExport(String(stdout));
  } catch {
    return null;
  }
}

/** Delete an archived scripted session (best effort). */
export async function deleteOpenCodeSession(
  sessionId: string,
  opts: { command?: string; timeoutMs?: number } = {},
): Promise<boolean> {
  try {
    await execFileAsync(opts.command ?? "opencode", ["session", "delete", sessionId], {
      timeout: opts.timeoutMs ?? 30_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    return true;
  } catch {
    return false;
  }
}
