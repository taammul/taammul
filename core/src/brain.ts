// Protocol-facing brain (SPEC §2, core brain adapter). Wires the protocol to the
// agent loop, gate, and budget. Transport-agnostic: any channel with
// send + onMessage works (loopback for bench, bridges live in interface repos).

import { GateError, PermissionGate, type ActionRequest, type AlwaysStore, type Decision } from "../../kernel/src/gate.ts";
import { BudgetGovernor, type LedgerEntry } from "../../kernel/src/budget.ts";
import { DEFAULT_CAPS, type BudgetCaps } from "../../kernel/src/policy.ts";
import {
  ProtocolError,
  validateInbound,
  type BrainState,
  type InboundMessage,
  type OutboundMessage,
  type PermissionCancelReason,
  type ProtocolMessage,
} from "../../protocol/src/index.ts";
import { Agent, type TurnResult } from "./agent.ts";
import type { ModelProvider } from "./model.ts";
import type { ToolRegistry } from "./tools.ts";

export interface BrainChannel {
  send(message: ProtocolMessage): void;
  onMessage(handler: (message: unknown) => void): () => void;
}

export interface BrainOptions {
  name?: string;
  version: string;
  model: ModelProvider;
  tools: ToolRegistry;
  caps?: BudgetCaps;
  budget?: BudgetGovernor;
  policy?: (req: ActionRequest) => "allow" | "deny" | "ask";
  systemPrompt?: string;
  maxSteps?: number;
  now?: () => number;
  onLedger?: (entry: LedgerEntry) => void;
  /** Consent wait before deny (K2.3). */
  consentTimeoutMs?: number;
  /** User's own "always allow" store, keyed by tool + risk (K2.5). High-risk never stored. */
  alwaysStore?: AlwaysStore;
}

export interface BrainConnection {
  state(): BrainState;
  close(): void;
  readonly capabilities: readonly string[];
}

interface PendingAsk {
  turnId: string;
  options: Set<Decision>;
  respond: (decision: Decision) => void;
  cancel: (reason: PermissionCancelReason) => void;
}

const CAPABILITIES = ["tools", "permissions"] as const;

export function attachBrain(channel: BrainChannel, opts: BrainOptions): BrainConnection {
  const brain = { name: opts.name ?? "taammul", version: opts.version };
  const caps = opts.caps ?? DEFAULT_CAPS;
  const ownsBudget = opts.budget === undefined;
  const budget = opts.budget ?? new BudgetGovernor(caps, opts.onLedger ? { sink: opts.onLedger } : {});
  if (ownsBudget) budget.startCycle();

  const closed = { value: false };
  let helloSent = false;
  let lastState: BrainState | null = null;
  let turnSeq = 0;
  let permSeq = 0;
  let active: { turnId: string; controller: AbortController } | null = null;
  const queue: string[] = [];
  const pendingAsks = new Map<string, PendingAsk>();

  const send = (message: OutboundMessage): void => {
    if (!closed.value) channel.send(message);
  };

  function syncState(): void {
    if (!helloSent) return;
    const desired: BrainState = active
      ? pendingAsks.size > 0
        ? "awaiting_permission"
        : "busy"
      : "idle";
    if (desired === lastState) return;
    lastState = desired;
    send({ v: 0, type: "state", value: desired });
  }

  const gate = new PermissionGate({
    policy: opts.policy ?? (() => "ask"),
    now: opts.now ?? (() => Date.now()),
    ...(opts.consentTimeoutMs !== undefined ? { consentTimeoutMs: opts.consentTimeoutMs } : {}),
    ...(opts.alwaysStore ? { alwaysStore: opts.alwaysStore } : {}),
    ask: (req, signal) => {
      if (closed.value) return Promise.resolve("deny");
      const requestId = `perm-${++permSeq}`;
      const options: Decision[] =
        req.risk === "high" ? ["allow_once", "deny"] : ["allow_once", "allow_always", "deny"];

      return new Promise<Decision>((resolve) => {
        let done = false;
        const finish = (decision: Decision, cancelReason?: PermissionCancelReason): void => {
          if (done) return;
          done = true;
          pendingAsks.delete(requestId);
          signal?.removeEventListener("abort", onAbort);
          if (cancelReason !== undefined) {
            // The consent card is withdrawn (P4 / K2.3).
            send({ v: 0, type: "permission.cancel", requestId, turnId: req.turnId, reason: cancelReason });
          }
          resolve(decision);
          syncState();
        };
        const onAbort = (): void => {
          const reason: unknown = signal?.reason;
          const cancelReason: PermissionCancelReason =
            reason instanceof GateError && reason.code === "timeout" ? "timeout" : "cancelled";
          finish("deny", cancelReason);
        };
        pendingAsks.set(requestId, {
          turnId: req.turnId,
          options: new Set(options),
          respond: (decision) => finish(decision),
          cancel: (reason) => finish("deny", reason),
        });
        signal?.addEventListener("abort", onAbort, { once: true });
        syncState();
        send({
          v: 0,
          type: "permission.request",
          requestId,
          turnId: req.turnId,
          tool: req.tool,
          risk: req.risk,
          summary: `run ${req.tool}`,
          options,
        });
      });
    },
  });

  const agent = new Agent({
    model: opts.model,
    tools: opts.tools,
    gate,
    budget,
    ...(opts.systemPrompt !== undefined ? { systemPrompt: opts.systemPrompt } : {}),
    ...(opts.maxSteps !== undefined ? { maxSteps: opts.maxSteps } : {}),
  });

  const pump = async (): Promise<void> => {
    if (active || queue.length === 0 || closed.value) return;
    const text = queue.shift()!;
    const turnId = `turn-${++turnSeq}`;
    const controller = new AbortController();
    active = { turnId, controller };
    syncState();
    send({ v: 0, type: "turn.started", turnId });

    let result: TurnResult;
    try {
      result = await agent.runTurn(text, { turnId, signal: controller.signal });
    } catch (err) {
      result = {
        turnId,
        reason: "error",
        text: "",
        steps: 0,
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, toolCalls: 0 },
        error: err instanceof Error ? err.message : String(err),
      };
    }

    // No consent card may outlive its turn: withdraw any leftover asks first (P7).
    for (const ask of [...pendingAsks.values()]) {
      if (ask.turnId === turnId) ask.cancel("turn_ended");
    }

    if (result.text !== "") send({ v: 0, type: "turn.delta", turnId, text: result.text });
    if (result.reason === "error" && result.error !== undefined) {
      const exhausted = result.error === "budget_exhausted";
      send({
        v: 0,
        type: "error",
        code: exhausted ? "budget_exhausted" : "turn_error",
        message: exhausted ? "budget exhausted" : result.error,
        fatal: false,
      });
    }
    send({
      v: 0,
      type: "usage",
      turnId,
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
      cacheReadTokens: result.usage.cacheReadTokens,
      cacheWriteTokens: result.usage.cacheWriteTokens,
      toolCalls: result.usage.toolCalls,
    });
    send({ v: 0, type: "turn.completed", turnId, reason: result.reason });

    gate.revokeTurn(turnId);
    active = null;
    syncState();
    if (queue.length > 0 && !closed.value) void pump();
  };

  const unsubscribe = channel.onMessage((raw) => {
    if (closed.value) return;

    let msg: InboundMessage;
    try {
      msg = validateInbound(raw);
    } catch (err) {
      const pe = err instanceof ProtocolError ? err : new ProtocolError("invalid_message", String(err));
      // A malformed permission response still resolves its pending ask as denied (P2/P3).
      const rawRecord =
        typeof raw === "object" && raw !== null && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : null;
      if (rawRecord?.["type"] === "permission.response" && typeof rawRecord["requestId"] === "string") {
        const ask = pendingAsks.get(rawRecord["requestId"]);
        if (ask) ask.respond("deny");
      }
      send({ v: 0, type: "error", code: pe.code, message: pe.message, fatal: false });
      return;
    }

    if (msg.type === "hello") {
      if (helloSent) {
        send({ v: 0, type: "error", code: "already_initialized", message: "handshake already completed", fatal: false });
        return;
      }
      helloSent = true;
      send({ v: 0, type: "hello.ok", replyTo: msg.id, brain, capabilities: [...CAPABILITIES] });
      syncState();
      return;
    }

    if (!helloSent) {
      send({ v: 0, type: "error", code: "handshake_required", message: "send hello first", fatal: false });
      return;
    }

    switch (msg.type) {
      case "input":
        queue.push(msg.text);
        void pump();
        break;
      case "turn.cancel":
        if (active && active.turnId === msg.turnId) {
          active.controller.abort();
          gate.revokeTurn(msg.turnId);
        }
        break;
      case "permission.response": {
        const ask = pendingAsks.get(msg.requestId);
        if (!ask) break; // P3: unknown/expired request ids are ignored
        ask.respond(ask.options.has(msg.decision) ? msg.decision : "deny");
        break;
      }
    }
  });

  return {
    state: () => lastState ?? "idle",
    capabilities: CAPABILITIES,
    close(): void {
      if (closed.value) return;
      closed.value = true;
      unsubscribe();
      if (active) {
        active.controller.abort();
        gate.revokeTurn(active.turnId);
        active = null;
      }
      for (const ask of [...pendingAsks.values()]) ask.cancel("cancelled");
      pendingAsks.clear();
      queue.length = 0;
      if (ownsBudget) {
        try {
          budget.endCycle();
        } catch {
          // a turn is still winding down; the cycle ends with it
        }
      }
    },
  };
}
