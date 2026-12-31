// Central permission gate (SPEC §3.2). Pure decision logic; I/O (asking the
// interface, persisting "always") is injected by the composition root.

import { DEFAULT_CONSENT_TIMEOUT_MS } from "./policy.ts";

export type Risk = "low" | "medium" | "high";
export type Decision = "allow_once" | "allow_always" | "deny";
export type PolicyResult = "allow" | "deny" | "ask";

export interface ActionRequest {
  tool: string;
  risk: Risk;
  /** canonical hash of the arguments; a grant covers exactly these arguments */
  argsHash: string;
  turnId: string;
}

export interface Grant {
  readonly id: string;
  readonly tool: string;
  readonly argsHash: string;
  readonly turnId: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

export type GateErrorCode =
  | "denied"
  | "aborted"
  | "timeout"
  | "invalid_grant"
  | "expired_grant"
  | "grant_used";

export class GateError extends Error {
  constructor(
    readonly code: GateErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "GateError";
  }
}

/** Persistence for "always allow" blessings (K2.5). High-risk tools are never remembered. */
export interface AlwaysStore {
  has(tool: string): boolean;
  remember(tool: string): void;
}

export interface GateOptions {
  policy: (req: ActionRequest) => PolicyResult;
  ask: (req: ActionRequest, signal?: AbortSignal) => Promise<Decision>;
  ttlMs?: number;
  /** Consent wait before deny; defaults to DEFAULT_CONSENT_TIMEOUT_MS (K2.3). */
  consentTimeoutMs?: number;
  alwaysStore?: AlwaysStore;
  now?: () => number;
  newId?: () => string;
}

const DEFAULT_TTL_MS = 10_000;

export class PermissionGate {
  readonly #policy: GateOptions["policy"];
  readonly #ask: GateOptions["ask"];
  readonly #ttlMs: number;
  readonly #consentTimeoutMs: number;
  readonly #always: AlwaysStore | undefined;
  readonly #now: () => number;
  readonly #newId: () => string;
  readonly #grants = new Map<string, Grant>();
  #seq = 0;

  constructor(opts: GateOptions) {
    this.#policy = opts.policy;
    this.#ask = opts.ask;
    this.#ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
    this.#consentTimeoutMs = opts.consentTimeoutMs ?? DEFAULT_CONSENT_TIMEOUT_MS;
    this.#always = opts.alwaysStore;
    this.#now = opts.now ?? (() => Date.now());
    this.#newId = opts.newId ?? (() => `g${++this.#seq}`);
  }

  /** The only way to obtain a Grant. Throws GateError when denied, aborted, or timed out. */
  async authorize(req: ActionRequest, signal?: AbortSignal): Promise<Grant> {
    if (signal?.aborted) throw new GateError("aborted", "turn aborted before authorization");

    // Policy is evaluated first and a deny always wins. A remembered blessing can
    // only turn "ask" into "allow" for non-high-risk tools, keyed by tool + risk.
    const base: PolicyResult = req.risk === "high" ? "ask" : this.#policy(req);
    if (base === "deny") throw new GateError("denied", `denied by policy: ${req.tool}`);
    const key = `${req.tool}:${req.risk}`;
    const remembered = req.risk !== "high" && this.#always?.has(key) === true;
    const verdict: PolicyResult = base === "ask" && remembered ? "allow" : base;

    if (verdict === "ask") {
      const raw: unknown = await this.#consent(req, signal);
      if (signal?.aborted) throw new GateError("aborted", "turn aborted while awaiting consent");
      // Anything that is not an explicit allow is a deny.
      if (raw !== "allow_once" && raw !== "allow_always") {
        throw new GateError("denied", `denied by user: ${req.tool}`);
      }
      if (raw === "allow_always" && req.risk !== "high") this.#always?.remember(key);
    }

    const issuedAt = this.#now();
    const grant: Grant = Object.freeze({
      id: this.#newId(),
      tool: req.tool,
      argsHash: req.argsHash,
      turnId: req.turnId,
      issuedAt,
      expiresAt: issuedAt + this.#ttlMs,
    });
    this.#grants.set(grant.id, grant);
    return grant;
  }

  /**
   * Execution functions call this before running. Validates the grant is live
   * and bound to exactly this tool call, then burns it (single use).
   */
  consume(grant: Grant | undefined, req: ActionRequest): void {
    if (!grant) throw new GateError("invalid_grant", "missing grant");
    const stored = this.#grants.get(grant.id);
    if (!stored) throw new GateError("grant_used", "unknown or already used grant");
    if (this.#now() > stored.expiresAt) {
      this.#grants.delete(grant.id);
      throw new GateError("expired_grant", "grant expired");
    }
    if (stored.tool !== req.tool || stored.argsHash !== req.argsHash || stored.turnId !== req.turnId) {
      throw new GateError("invalid_grant", "grant does not match this tool call");
    }
    this.#grants.delete(grant.id);
  }

  /** Abort: every outstanding grant for the turn is invalidated. */
  revokeTurn(turnId: string): void {
    for (const [id, grant] of this.#grants) {
      if (grant.turnId === turnId) this.#grants.delete(id);
    }
  }

  pendingCount(): number {
    return this.#grants.size;
  }

  #consent(req: ActionRequest, signal?: AbortSignal): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      let settled = false;
      // Passed to the asker so a timeout or turn abort cancels the pending consent
      // request (brain removes the ask and emits permission.cancel with the reason).
      const askAbort = new AbortController();
      const finish = (action: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        action();
      };
      const onAbort = (): void => {
        const err = new GateError("aborted", "aborted while awaiting consent");
        askAbort.abort(err);
        finish(() => reject(err));
      };
      const timer = setTimeout(() => {
        const err = new GateError("timeout", "consent timed out");
        askAbort.abort(err);
        finish(() => reject(err));
      }, this.#consentTimeoutMs);

      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });

      let pending: Promise<unknown>;
      try {
        pending = Promise.resolve(this.#ask(req, askAbort.signal));
      } catch (err) {
        finish(() => reject(err instanceof Error ? err : new Error(String(err))));
        return;
      }
      pending.then(
        (decision) => finish(() => resolve(decision)),
        (err: unknown) => finish(() => reject(err instanceof Error ? err : new Error(String(err)))),
      );
    });
  }
}
