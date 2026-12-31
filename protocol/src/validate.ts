// Protocol v0 validators (SPEC §2). Hand-written: no schema libraries.
// Unknown fields, wrong types, wrong versions and missing fields are rejected.

import {
  MAX_TEXT_CHARS,
  PROTOCOL_VERSION,
  type InboundMessage,
  type OutboundMessage,
} from "./messages.ts";

export type ProtocolErrorCode =
  | "invalid_json"
  | "invalid_message"
  | "unknown_type"
  | "unsupported_version"
  | "frame_too_large";

export class ProtocolError extends Error {
  constructor(
    readonly code: ProtocolErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ProtocolError";
  }
}

type Obj = Record<string, unknown>;

const RISKS = ["low", "medium", "high"] as const;
const DECISIONS = ["allow_once", "allow_always", "deny"] as const;
const STATES = ["idle", "busy", "awaiting_permission"] as const;
const REASONS = ["completed", "cancelled", "error"] as const;
const CANCEL_REASONS = ["cancelled", "timeout", "turn_ended"] as const;

const INBOUND_TYPES = new Set(["hello", "input", "turn.cancel", "permission.response"]);
const OUTBOUND_TYPES = new Set([
  "hello.ok",
  "state",
  "turn.started",
  "turn.delta",
  "permission.request",
  "permission.cancel",
  "usage",
  "turn.completed",
  "error",
]);

function fail(code: ProtocolErrorCode, message: string): never {
  throw new ProtocolError(code, message);
}

function isObj(x: unknown): x is Obj {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

function objectAt(x: unknown, where: string): Obj {
  if (!isObj(x)) fail("invalid_message", `${where}: must be an object`);
  return x;
}

function checkKeys(obj: Obj, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) fail("invalid_message", `${where}: unknown field "${key}"`);
  }
}

function str(obj: Obj, key: string, where: string, max: number, min = 1): string {
  const value = obj[key];
  if (typeof value !== "string") fail("invalid_message", `${where}.${key}: must be a string`);
  if (value.length < min) fail("invalid_message", `${where}.${key}: must not be empty`);
  if (value.length > max) fail("invalid_message", `${where}.${key}: exceeds ${max} chars`);
  return value;
}

function optionalStr(obj: Obj, key: string, where: string, max: number): string | undefined {
  if (obj[key] === undefined) return undefined;
  return str(obj, key, where, max);
}

function nonNegInt(obj: Obj, key: string, where: string): number {
  const value = obj[key];
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || !Number.isInteger(value)) {
    fail("invalid_message", `${where}.${key}: must be a non-negative integer`);
  }
  return value;
}

function oneOf<T extends string>(
  obj: Obj,
  key: string,
  where: string,
  values: readonly T[],
): T {
  const value = obj[key];
  if (typeof value !== "string" || !(values as readonly string[]).includes(value)) {
    fail("invalid_message", `${where}.${key}: must be one of ${values.join(" | ")}`);
  }
  return value as T;
}

function envelope(raw: unknown, direction: "in" | "out"): { obj: Obj; type: string } {
  const obj = objectAt(raw, direction === "in" ? "inbound" : "outbound");
  if (typeof obj["v"] !== "number") fail("invalid_message", "v: must be a number");
  if (obj["v"] !== PROTOCOL_VERSION) {
    fail("unsupported_version", `unsupported protocol version: ${String(obj["v"])}`);
  }
  const type = obj["type"];
  if (typeof type !== "string") fail("invalid_message", "type: must be a string");
  const known = direction === "in" ? INBOUND_TYPES : OUTBOUND_TYPES;
  if (!known.has(type)) {
    fail("unknown_type", `unknown ${direction}bound message type: ${type}`);
  }
  return { obj, type };
}

function inboundEnvelope(raw: unknown): { obj: Obj; type: string; id: string; replyTo?: string } {
  const { obj, type } = envelope(raw, "in");
  const id = str(obj, "id", type, 128);
  const replyTo = optionalStr(obj, "replyTo", type, 128);
  return replyTo === undefined ? { obj, type, id } : { obj, type, id, replyTo };
}

function outboundEnvelope(raw: unknown): { obj: Obj; type: string; replyTo?: string } {
  const { obj, type } = envelope(raw, "out");
  const replyTo = optionalStr(obj, "replyTo", type, 128);
  return replyTo === undefined ? { obj, type } : { obj, type, replyTo };
}

/** Validate an interface → brain message. Returns the typed message or throws ProtocolError. */
export function validateInbound(raw: unknown): InboundMessage {
  const { obj, type } = inboundEnvelope(raw);
  const base = ["v", "type", "id", "replyTo"];

  switch (type) {
    case "hello": {
      checkKeys(obj, [...base, "client"], type);
      const client = objectAt(obj["client"], `${type}.client`);
      checkKeys(client, ["name", "version"], `${type}.client`);
      str(client, "name", `${type}.client`, 64);
      str(client, "version", `${type}.client`, 32);
      break;
    }
    case "input": {
      checkKeys(obj, [...base, "text", "attachments"], type);
      str(obj, "text", type, MAX_TEXT_CHARS);
      if (obj["attachments"] !== undefined) {
        const attachments = obj["attachments"];
        if (!Array.isArray(attachments)) fail("invalid_message", `${type}.attachments: must be an array`);
        if (attachments.length > 32) fail("invalid_message", `${type}.attachments: too many items`);
        attachments.forEach((item, i) => {
          const where = `${type}.attachments[${i}]`;
          const a = objectAt(item, where);
          checkKeys(a, ["kind", "ref"], where);
          str(a, "kind", where, 64);
          str(a, "ref", where, 512);
        });
      }
      break;
    }
    case "turn.cancel": {
      checkKeys(obj, [...base, "turnId"], type);
      str(obj, "turnId", type, 128);
      break;
    }
    case "permission.response": {
      checkKeys(obj, [...base, "requestId", "decision"], type);
      str(obj, "requestId", type, 128);
      oneOf(obj, "decision", type, DECISIONS);
      break;
    }
    default:
      fail("unknown_type", `unknown inbound message type: ${type}`);
  }
  return raw as InboundMessage;
}

/** Validate a brain → interface message. Returns the typed message or throws ProtocolError. */
export function validateOutbound(raw: unknown): OutboundMessage {
  const { obj, type } = outboundEnvelope(raw);
  const base = ["v", "type", "replyTo"];

  switch (type) {
    case "hello.ok": {
      checkKeys(obj, [...base, "brain", "capabilities"], type);
      const brain = objectAt(obj["brain"], `${type}.brain`);
      checkKeys(brain, ["name", "version"], `${type}.brain`);
      str(brain, "name", `${type}.brain`, 64);
      str(brain, "version", `${type}.brain`, 32);
      const caps = obj["capabilities"];
      if (!Array.isArray(caps) || caps.length > 64) {
        fail("invalid_message", `${type}.capabilities: must be an array of at most 64 strings`);
      }
      caps.forEach((cap, i) => {
        if (typeof cap !== "string" || cap.length === 0 || cap.length > 64) {
          fail("invalid_message", `${type}.capabilities[${i}]: must be a non-empty string <= 64 chars`);
        }
      });
      break;
    }
    case "state": {
      checkKeys(obj, [...base, "value"], type);
      oneOf(obj, "value", type, STATES);
      break;
    }
    case "turn.started": {
      checkKeys(obj, [...base, "turnId"], type);
      str(obj, "turnId", type, 128);
      break;
    }
    case "turn.delta": {
      checkKeys(obj, [...base, "turnId", "text"], type);
      str(obj, "turnId", type, 128);
      str(obj, "text", type, MAX_TEXT_CHARS, 0);
      break;
    }
    case "permission.request": {
      checkKeys(obj, [...base, "requestId", "turnId", "tool", "risk", "summary", "options"], type);
      str(obj, "requestId", type, 128);
      str(obj, "turnId", type, 128);
      str(obj, "tool", type, 128);
      oneOf(obj, "risk", type, RISKS);
      str(obj, "summary", type, 2000);
      const options = obj["options"];
      if (!Array.isArray(options) || options.length === 0 || options.length > DECISIONS.length) {
        fail("invalid_message", `${type}.options: must be a non-empty array of decisions`);
      }
      const seen = new Set<string>();
      for (const option of options) {
        if (typeof option !== "string" || !(DECISIONS as readonly string[]).includes(option)) {
          fail("invalid_message", `${type}.options: invalid decision ${JSON.stringify(option)}`);
        }
        if (seen.has(option)) fail("invalid_message", `${type}.options: duplicate decision ${option}`);
        seen.add(option);
      }
      if (!seen.has("deny")) fail("invalid_message", `${type}.options: must include "deny"`);
      break;
    }
    case "permission.cancel": {
      checkKeys(obj, [...base, "requestId", "turnId", "reason"], type);
      str(obj, "requestId", type, 128);
      str(obj, "turnId", type, 128);
      oneOf(obj, "reason", type, CANCEL_REASONS);
      break;
    }
    case "usage": {
      checkKeys(obj, [...base, "turnId", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "toolCalls"], type);
      str(obj, "turnId", type, 128);
      for (const key of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "toolCalls"]) {
        nonNegInt(obj, key, type);
      }
      break;
    }
    case "turn.completed": {
      checkKeys(obj, [...base, "turnId", "reason"], type);
      str(obj, "turnId", type, 128);
      oneOf(obj, "reason", type, REASONS);
      break;
    }
    case "error": {
      checkKeys(obj, [...base, "code", "message", "fatal"], type);
      const code = str(obj, "code", type, 64);
      if (!/^[a-z][a-z0-9_.]*$/.test(code)) {
        fail("invalid_message", `${type}.code: must match ^[a-z][a-z0-9_.]*$`);
      }
      str(obj, "message", type, 2000);
      if (obj["fatal"] !== undefined && typeof obj["fatal"] !== "boolean") {
        fail("invalid_message", `${type}.fatal: must be a boolean`);
      }
      break;
    }
    default:
      fail("unknown_type", `unknown outbound message type: ${type}`);
  }
  return raw as OutboundMessage;
}
