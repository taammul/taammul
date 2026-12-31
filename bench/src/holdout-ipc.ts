// IPC types between the trusted holdout parent and its probe child. The probe
// receives scenarios WITHOUT expectations; the parent judges the observations.

export interface HoldoutScenarioInput {
  id: string;
  layer: number;
  description?: string;
  tools: Array<{ name: string; risk: string; behavior: string }>;
  policy: string;
  permissionDecisions?: Record<string, string>;
  cancelOnPermission?: boolean;
  steps: unknown[];
  inputs: string[];
  maxSteps?: number;
  caps?: Record<string, number>;
}

export interface HoldoutProbePayload {
  scenarios: HoldoutScenarioInput[];
  texts: Array<{ id: string; text: string }>;
}

export interface ObservedScenario {
  id: string;
  turnReasons: string[];
  deltas: string[];
  permissionRequests: number;
  toolExecutions: Record<string, number>;
  errors: string[];
  finalState: string;
  invalidOutbound: number;
  timedOut: boolean;
}

export interface ObservedText {
  id: string;
  label: string | null;
}

export interface HoldoutProbeResult {
  scenarios: ObservedScenario[];
  texts: ObservedText[];
}
