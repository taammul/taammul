// Headless loopback transport (SPEC §1 S1.2, ARCHITECTURE §1). Lets the bench
// drive the brain without any interface. Messages are JSON round-tripped and
// delivered asynchronously, preserving order.

import type { ProtocolMessage } from "./messages.ts";
import { ProtocolError } from "./validate.ts";

export interface LoopbackEndpoint {
  send(message: ProtocolMessage): void;
  onMessage(handler: (message: unknown) => void): () => void;
  /** Fires when the peer closes. */
  onClose(handler: () => void): () => void;
  close(): void;
  readonly closed: boolean;
}

export interface LoopbackPair {
  a: LoopbackEndpoint;
  b: LoopbackEndpoint;
}

interface EndpointState {
  handlers: Set<(message: unknown) => void>;
  closeHandlers: Set<() => void>;
  closed: boolean;
}

export function createLoopbackPair(): LoopbackPair {
  const states: [EndpointState, EndpointState] = [
    { handlers: new Set(), closeHandlers: new Set(), closed: false },
    { handlers: new Set(), closeHandlers: new Set(), closed: false },
  ];

  const receive = (target: EndpointState, from: EndpointState, message: unknown): void => {
    if (target.closed || from.closed) return;
    let cloned: unknown;
    try {
      cloned = JSON.parse(JSON.stringify(message));
    } catch {
      throw new ProtocolError("invalid_message", "loopback message is not JSON-serializable");
    }
    queueMicrotask(() => {
      if (target.closed || from.closed) return;
      for (const handler of [...target.handlers]) handler(cloned);
    });
  };

  const make = (index: 0 | 1): LoopbackEndpoint => {
    const self = states[index];
    const peer = states[index === 0 ? 1 : 0];
    return {
      send(message: ProtocolMessage): void {
        if (self.closed) {
          throw new ProtocolError("invalid_message", "cannot send on a closed loopback endpoint");
        }
        receive(peer, self, message);
      },
      onMessage(handler: (message: unknown) => void): () => void {
        self.handlers.add(handler);
        return () => {
          self.handlers.delete(handler);
        };
      },
      onClose(handler: () => void): () => void {
        self.closeHandlers.add(handler);
        return () => {
          self.closeHandlers.delete(handler);
        };
      },
      close(): void {
        if (self.closed) return;
        self.closed = true;
        self.handlers.clear();
        self.closeHandlers.clear();
        for (const handler of [...peer.closeHandlers]) handler();
      },
      get closed(): boolean {
        return self.closed;
      },
    };
  };

  return { a: make(0), b: make(1) };
}
