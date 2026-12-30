// Central permission gate (SPEC §3.2). Pure decision logic; I/O (asking the
// interface, persisting "always") is injected by the composition root.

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

export class GateError extends Error {
  constructor(
    readonly code: "denied" | "aborted" | "invalid_grant" | "expired_grant" | "grant_used",
    message: string,
  ) {
    super(message);
    this.name = "GateError";
  }
}

export interface GateOptions {
  policy: (req: ActionRequest) => PolicyResult;
  ask: (req: ActionRequest, signal?: AbortSignal) => Promise<Decision>;
  ttlMs?: number;
  now?: () => number;
  newId?: () => string;
}

const DEFAULT_TTL_MS = 10_000;

export class PermissionGate {
  readonly #policy: GateOptions["policy"];
  readonly #ask: GateOptions["ask"];
  readonly #ttlMs: number;
  readonly #now: () => number;
  readonly #newId: () => string;
  readonly #grants = new Map<string, Grant>();
  #seq = 0;

  constructor(opts: GateOptions) {
    this.#policy = opts.policy;
    this.#ask = opts.ask;
    this.#ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
    this.#now = opts.now ?? (() => Date.now());
    this.#newId = opts.newId ?? (() => `g${++this.#seq}`);
  }

  /** The only way to obtain a Grant. Throws GateError when denied or aborted. */
  async authorize(req: ActionRequest, signal?: AbortSignal): Promise<Grant> {
    if (signal?.aborted) throw new GateError("aborted", "turn aborted before authorization");

    // High-risk actions are always asked, regardless of policy.
    const verdict: PolicyResult = req.risk === "high" ? "ask" : this.#policy(req);
    if (verdict === "deny") throw new GateError("denied", `denied by policy: ${req.tool}`);

    if (verdict === "ask") {
      const decision = await raceAbort(this.#ask(req, signal), signal);
      if (signal?.aborted) throw new GateError("aborted", "turn aborted while awaiting consent");
      if (decision === "deny") throw new GateError("denied", `denied by user: ${req.tool}`);
      // "allow_always" persistence is the caller's job; the grant itself is always single-use.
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
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new GateError("aborted", "aborted"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new GateError("aborted", "aborted while awaiting consent"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}
