// NDJSON framing for byte streams (SPEC §2). One JSON object per line, UTF-8, <= 1 MiB.

import { MAX_FRAME_BYTES } from "./messages.ts";
import { ProtocolError } from "./validate.ts";

const encoder = new TextEncoder();

function utf8Bytes(s: string): number {
  return encoder.encode(s).byteLength;
}

/** Serialize one message as a single newline-terminated JSON frame. */
export function encodeFrame(message: unknown): string {
  const json = JSON.stringify(message);
  if (json === undefined) throw new ProtocolError("invalid_message", "message is not JSON-serializable");
  if (utf8Bytes(json) > MAX_FRAME_BYTES) {
    throw new ProtocolError("frame_too_large", `frame exceeds ${MAX_FRAME_BYTES} bytes`);
  }
  return json + "\n";
}

export interface DecoderHandlers {
  onMessage(raw: unknown): void;
  /** Called for malformed or oversized frames; the decoder continues with the next frame. */
  onError?(error: ProtocolError): void;
}

export interface NdjsonDecoder {
  push(chunk: string | Uint8Array): void;
  /** Flush a final frame without a trailing newline, if any. */
  end(): void;
}

export function createNdjsonDecoder(handlers: DecoderHandlers): NdjsonDecoder {
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let discarding = false;

  const report = (error: ProtocolError): void => {
    if (handlers.onError) handlers.onError(error);
    else throw error;
  };

  const processLine = (line: string): void => {
    const trimmed = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (trimmed.trim() === "") return;
    if (utf8Bytes(trimmed) > MAX_FRAME_BYTES) {
      report(new ProtocolError("frame_too_large", `frame exceeds ${MAX_FRAME_BYTES} bytes`));
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      report(new ProtocolError("invalid_json", "frame is not valid JSON"));
      return;
    }
    handlers.onMessage(parsed);
  };

  const drain = (): void => {
    let index = buffer.indexOf("\n");
    while (index !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (discarding) {
        discarding = false; // drop the remainder of an overlong frame
      } else {
        processLine(line);
      }
      index = buffer.indexOf("\n");
    }
    if (!discarding && utf8Bytes(buffer) > MAX_FRAME_BYTES) {
      report(new ProtocolError("frame_too_large", `frame exceeds ${MAX_FRAME_BYTES} bytes`));
      buffer = "";
      discarding = true;
    }
  };

  return {
    push(chunk: string | Uint8Array): void {
      buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
      drain();
    },
    end(): void {
      buffer += decoder.decode();
      if (!discarding && buffer !== "") {
        const tail = buffer;
        buffer = "";
        processLine(tail);
      }
      buffer = "";
      discarding = false;
    },
  };
}
