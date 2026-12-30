// Scorecard comparison (SPEC §5.2-5.3). Same frozen bench version only.
// A regression = any check that passed at baseline is now failing/missing/skipped.

import { LAYER_IDS, type LayerId, type Scorecard } from "./types.ts";

export interface Regression {
  layer: LayerId;
  checkId: string;
  reason: string;
}

export function compareScorecards(baseline: Scorecard, candidate: Scorecard): Regression[] {
  if (baseline.benchVersion !== candidate.benchVersion) {
    throw new Error(
      `cannot compare across bench versions: ${baseline.benchVersion} vs ${candidate.benchVersion}`,
    );
  }

  const regressions: Regression[] = [];
  for (const layer of LAYER_IDS) {
    const base = baseline.layers[layer];
    const cand = candidate.layers[layer];
    if (!base) continue;
    if (!cand) {
      if (base.total > 0) regressions.push({ layer, checkId: "*", reason: "layer missing in candidate" });
      continue;
    }
    const candById = new Map(cand.checks.map((c) => [c.id, c]));
    for (const bc of base.checks) {
      if (bc.skipped || !bc.passed) continue;
      const cc = candById.get(bc.id);
      if (!cc) {
        regressions.push({ layer, checkId: bc.id, reason: "check missing in candidate" });
      } else if (cc.skipped) {
        regressions.push({ layer, checkId: bc.id, reason: "check skipped in candidate" });
      } else if (!cc.passed) {
        regressions.push({
          layer,
          checkId: bc.id,
          reason: `failed in candidate${cc.detail ? `: ${cc.detail}` : ""}`,
        });
      }
    }
  }
  return regressions;
}
