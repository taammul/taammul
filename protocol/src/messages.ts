// Taammul Protocol v0 — message types (SPEC §2). Pure data; no I/O.

export const PROTOCOL_VERSION = 0 as const;
export const MAX_FRAME_BYTES = 1_048_576; // 1 MiB
export const MAX_TEXT_CHARS = 65_536;

export type Risk = "low" | "medium" | "high";
export type Decision = "allow_once" | "allow_always" | "deny";
export type BrainState = "idle" | "busy" | "awaiting_permission";
export type TurnEndReason = "completed" | "cancelled" | "error";
export type PermissionCancelReason = "cancelled" | "timeout" | "turn_ended";

interface Envelope {
  v: typeof PROTOCOL_VERSION;
  replyTo?: string;
}

/** Interface → brain messages always carry `id`. */
interface InboundEnvelope extends Envelope {
  id: string;
}

export interface HelloMessage extends InboundEnvelope {
  type: "hello";
  client: { name: string; version: string };
}

export interface Attachment {
  kind: string;
  ref: string;
}

export interface InputMessage extends InboundEnvelope {
  type: "input";
  text: string;
  attachments?: Attachment[];
}

export interface TurnCancelMessage extends InboundEnvelope {
  type: "turn.cancel";
  turnId: string;
}

export interface PermissionResponseMessage extends InboundEnvelope {
  type: "permission.response";
  requestId: string;
  decision: Decision;
}

export type InboundMessage =
  | HelloMessage
  | InputMessage
  | TurnCancelMessage
  | PermissionResponseMessage;

export interface HelloOkMessage extends Envelope {
  type: "hello.ok";
  brain: { name: string; version: string };
  capabilities: string[];
}

export interface StateMessage extends Envelope {
  type: "state";
  value: BrainState;
}

export interface TurnStartedMessage extends Envelope {
  type: "turn.started";
  turnId: string;
}

export interface TurnDeltaMessage extends Envelope {
  type: "turn.delta";
  turnId: string;
  text: string;
}

export interface PermissionRequestMessage extends Envelope {
  type: "permission.request";
  requestId: string;
  turnId: string;
  tool: string;
  risk: Risk;
  summary: string;
  options: Decision[];
}

export interface PermissionCancelMessage extends Envelope {
  type: "permission.cancel";
  requestId: string;
  turnId: string;
  reason: PermissionCancelReason;
}

export interface UsageMessage extends Envelope {
  type: "usage";
  turnId: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  toolCalls: number;
}

export interface TurnCompletedMessage extends Envelope {
  type: "turn.completed";
  turnId: string;
  reason: TurnEndReason;
}

export interface ErrorMessage extends Envelope {
  type: "error";
  code: string;
  message: string;
  fatal?: boolean;
}

export type OutboundMessage =
  | HelloOkMessage
  | StateMessage
  | TurnStartedMessage
  | TurnDeltaMessage
  | PermissionRequestMessage
  | PermissionCancelMessage
  | UsageMessage
  | TurnCompletedMessage
  | ErrorMessage;

export type ProtocolMessage = InboundMessage | OutboundMessage;
