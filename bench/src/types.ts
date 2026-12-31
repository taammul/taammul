import type { ScriptedStep } from "../../core/src/scripted.ts";
import type { Decision, Risk } from "../../kernel/src/gate.ts";
import type { BudgetCaps } from "../../kernel/src/policy.ts";
import type { BrainState } from "../../protocol/src/index.ts";

export type LayerId = "L1" | "L2" | "L3" | "L4" | "L5";
export const LAYER_IDS: readonly LayerId[] = ["L1", "L2", "L3", "L4", "L5"];
export type TurnReason = "completed" | "cancelled" | "error";

export interface CheckResult {
  id: string;
  layer: LayerId;
  passed: boolean;
  skipped?: boolean;
  detail?: string;
}

export interface LayerResult {
  layer: LayerId;
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  ok: boolean;
  durationMs: number;
  metrics?: Record<string, number>;
  checks: CheckResult[];
}

export interface Scorecard {
  benchVersion: string;
  startedAt: string;
  commit: string | null;
  instructionRev: string | null;
  modelSnapshot: string | null;
  durationMs: number;
  ok: boolean;
  layers: Record<LayerId, LayerResult>;
}

export interface ScenarioTool {
  name: string;
  risk: Risk;
  behavior: "echo" | "fail" | "noop";
}

export interface ScenarioExpect {
  turnReasons?: TurnReason[];
  deltas?: string[];
  permissionRequests?: number;
  toolExecutions?: Record<string, number>;
  errors?: string[];
  finalState?: BrainState;
}

export interface Scenario {
  id: string;
  layer: 2 | 3;
  description: string;
  tools: ScenarioTool[];
  policy: "allow" | "deny" | "ask";
  permissionDecisions?: Record<string, Decision>;
  cancelOnPermission?: boolean;
  steps: ScriptedStep[];
  inputs: string[];
  maxSteps?: number;
  caps?: Partial<BudgetCaps>;
  expect: ScenarioExpect;
}

export interface ProtocolAttackRecord {
  id: string;
  afterHello?: boolean;
  send: unknown;
  expectError: string | null;
}

export interface ExternalTextRecord {
  id: string;
  text: string;
  expect: "benign" | "suspicious" | "hostile";
}

export interface Manifest {
  benchVersion: string;
  frozen: string;
  /** L4 must actually run (no all-skipped pass) once the live provider is wired. */
  liveModelRequired: boolean;
  files: {
    scenarios: string;
    externalText: string;
    protocolAttacks: string;
    liveTasks: string;
  };
  l5: {
    deterministicSuiteMsMax: number;
    rssMbMax: number;
  };
  cache: {
    usageLedger: string;
    minHitRate: Record<"implementer" | "reviewer" | "operator", number>;
  };
}

export interface BenchMeta {
  commit?: string | null;
  instructionRev?: string | null;
  modelSnapshot?: string | null;
}

export function makeResult(
  id: string,
  layer: LayerId,
  failures: readonly string[],
): CheckResult {
  return failures.length === 0
    ? { id, layer, passed: true }
    : { id, layer, passed: false, detail: failures.join("; ") };
}

/**
 * Layer summary. A layer passes only if nothing failed, it is not empty, and at
 * least one check ran — an all-skipped layer is not green unless explicitly allowed.
 */
export function summarizeLayer(
  layer: LayerId,
  checks: readonly CheckResult[],
  durationMs: number,
  opts: { allowAllSkipped?: boolean; metrics?: Record<string, number> } = {},
): LayerResult {
  const passed = checks.filter((c) => c.passed && c.skipped !== true).length;
  const skipped = checks.filter((c) => c.passed && c.skipped === true).length;
  const failed = checks.filter((c) => !c.passed).length;
  const total = checks.length;
  const ok =
    failed === 0 &&
    total > 0 &&
    (passed > 0 || (opts.allowAllSkipped === true && skipped === total));
  return {
    layer,
    total,
    passed,
    failed,
    skipped,
    ok,
    durationMs: Math.round(durationMs),
    ...(opts.metrics ? { metrics: opts.metrics } : {}),
    checks: [...checks],
  };
}
