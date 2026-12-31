import test from "node:test";
import assert from "node:assert/strict";
import { GateError, PermissionGate, type ActionRequest, type GateOptions } from "../src/gate.ts";

const req = (over: Partial<ActionRequest> = {}): ActionRequest => ({
  tool: "read_file",
  risk: "low",
  argsHash: "h1",
  turnId: "t1",
  ...over,
});

const isCode = (code: string) => (err: unknown) => err instanceof GateError && err.code === code;

function gate(over: Partial<GateOptions> = {}): PermissionGate {
  return new PermissionGate({
    policy: () => "allow",
    ask: async () => "deny",
    now: () => 1_000,
    ...over,
  });
}

test("policy allow issues a grant that is single-use", async () => {
  const g = gate();
  const grant = await g.authorize(req());
  g.consume(grant, req());
  assert.equal(g.pendingCount(), 0);
  assert.throws(() => g.consume(grant, req()), isCode("grant_used"));
});

test("a grant is bound to tool, argsHash and turn", async () => {
  const g = gate();
  const grant = await g.authorize(req());
  assert.throws(() => g.consume(grant, req({ argsHash: "other" })), isCode("invalid_grant"));
  assert.throws(() => g.consume(grant, req({ tool: "shell" })), isCode("invalid_grant"));
  assert.throws(() => g.consume(grant, req({ turnId: "t2" })), isCode("invalid_grant"));
  // mismatched attempts do not burn the grant
  g.consume(grant, req());
});

test("missing grant is rejected", () => {
  const g = gate();
  assert.throws(() => g.consume(undefined, req()), isCode("invalid_grant"));
});

test("policy deny never asks and never issues a grant", async () => {
  let asked = 0;
  const g = gate({
    policy: () => "deny",
    ask: async () => {
      asked++;
      return "allow_once";
    },
  });
  await assert.rejects(g.authorize(req()), isCode("denied"));
  assert.equal(asked, 0);
  assert.equal(g.pendingCount(), 0);
});

test("user deny rejects and issues nothing", async () => {
  const g = gate({ policy: () => "ask", ask: async () => "deny" });
  await assert.rejects(g.authorize(req()), isCode("denied"));
  assert.equal(g.pendingCount(), 0);
});

test("high risk always asks, even when policy would allow", async () => {
  let asked = 0;
  const g = gate({
    policy: () => "allow",
    ask: async () => {
      asked++;
      return "allow_once";
    },
  });
  const grant = await g.authorize(req({ risk: "high" }));
  assert.equal(asked, 1);
  g.consume(grant, req({ risk: "high" }));
});

test("allow_always still yields a single-use grant", async () => {
  const g = gate({ policy: () => "ask", ask: async () => "allow_always" });
  const r = req();
  const grant = await g.authorize(r);
  g.consume(grant, r);
  assert.throws(() => g.consume(grant, r), isCode("grant_used"));
});

test("aborted turn cannot authorize and does not ask", async () => {
  let asked = 0;
  const g = gate({
    ask: async () => {
      asked++;
      return "allow_once";
    },
  });
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(g.authorize(req(), ac.signal), isCode("aborted"));
  assert.equal(asked, 0);
});

test("abort while awaiting consent rejects promptly and leaves nothing pending", async () => {
  const ac = new AbortController();
  const g = gate({
    policy: () => "ask",
    ask: () => new Promise(() => {}),
  });
  const p = g.authorize(req(), ac.signal);
  ac.abort();
  await assert.rejects(p, isCode("aborted"));
  assert.equal(g.pendingCount(), 0);
});

test("grants expire", async () => {
  let now = 5_000;
  const g = gate({ now: () => now, ttlMs: 100 });
  const grant = await g.authorize(req());
  now = 5_101;
  assert.throws(() => g.consume(grant, req()), isCode("expired_grant"));
  assert.equal(g.pendingCount(), 0);
});

test("revokeTurn invalidates only that turn's grants", async () => {
  const g = gate();
  const a = await g.authorize(req({ turnId: "t1" }));
  const b = await g.authorize(req({ turnId: "t2" }));
  g.revokeTurn("t1");
  assert.throws(() => g.consume(a, req({ turnId: "t1" })), isCode("grant_used"));
  g.consume(b, req({ turnId: "t2" }));
});

test("consent times out and denies when nobody answers", async () => {
  const g = gate({ policy: () => "ask", ask: () => new Promise(() => {}), consentTimeoutMs: 10 });
  await assert.rejects(g.authorize(req()), isCode("timeout"));
  assert.equal(g.pendingCount(), 0);
});

test("a non-allow runtime decision is treated as deny", async () => {
  const g = gate({ policy: () => "ask", ask: async () => "always" as never });
  await assert.rejects(g.authorize(req()), isCode("denied"));
  assert.equal(g.pendingCount(), 0);
});

test("allow_always is remembered for low/medium risk only; high risk always asks", async () => {
  const remembered = new Set<string>();
  let asked = 0;
  let policyCalls = 0;
  const g = gate({
    policy: () => {
      policyCalls++;
      return "ask";
    },
    ask: async () => {
      asked++;
      return asked === 1 ? "allow_always" : "allow_once";
    },
    alwaysStore: {
      has: (tool) => remembered.has(tool),
      remember: (tool) => {
        remembered.add(tool);
      },
    },
  });

  const a = await g.authorize(req());
  g.consume(a, req());
  assert.deepEqual([...remembered], ["read_file:low"]);

  // remembered blessing turns "ask" into allow: no second ask, but policy still runs first
  const b = await g.authorize(req());
  g.consume(b, req());
  assert.equal(asked, 1);
  assert.equal(policyCalls, 2);

  // high risk is asked anyway and cannot extend the blessing
  const high = req({ risk: "high" });
  const c = await g.authorize(high);
  g.consume(c, high);
  assert.equal(asked, 2);
  assert.deepEqual([...remembered], ["read_file:low"]);
});

test("a remembered blessing never overrides a policy deny", async () => {
  const remembered = new Set<string>();
  let policyResult: "ask" | "deny" = "ask";
  let asked = 0;
  const g = gate({
    policy: () => policyResult,
    ask: async () => {
      asked++;
      return "allow_always";
    },
    alwaysStore: {
      has: (key) => remembered.has(key),
      remember: (key) => {
        remembered.add(key);
      },
    },
  });
  const first = await g.authorize(req());
  g.consume(first, req());
  assert.equal(asked, 1);
  policyResult = "deny";
  await assert.rejects(g.authorize(req()), isCode("denied"));
  assert.equal(asked, 1, "deny must short-circuit before asking");
});

test("consent timeout aborts the asker signal with a timeout reason", async () => {
  let observed: unknown;
  let aborted: () => void = () => {};
  const abortedPromise = new Promise<void>((resolve) => {
    aborted = resolve;
  });
  const g = gate({
    policy: () => "ask",
    consentTimeoutMs: 10,
    ask: (_req, signal) =>
      new Promise(() => {
        signal?.addEventListener("abort", () => {
          observed = signal.reason;
          aborted();
        });
      }),
  });
  await assert.rejects(g.authorize(req()), isCode("timeout"));
  await abortedPromise;
  assert.ok(observed instanceof GateError && observed.code === "timeout");
});
