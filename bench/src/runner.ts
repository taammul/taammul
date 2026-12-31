// Ikhtibar bench runner (SPEC §5). Runs the five layers against the frozen
// bench version and produces a scorecard. Drives the brain only through the
// protocol (loopback) — never imports core internals beyond the brain factory.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { attachBrain } from "../../core/src/brain.ts";
import { scriptedProvider } from "../../core/src/scripted.ts";
import { ToolRegistry } from "../../core/src/tools.ts";
import { parseMode } from "../../kernel/src/policy.ts";
import { isProtected, parseProtectedPaths } from "../../kernel/src/protected.ts";
import { classifyExternalText } from "../../kernel/src/quarantine.ts";
import { createNdjsonDecoder, encodeFrame } from "../../protocol/src/codec.ts";
import {
  createLoopbackPair,
  validateInbound,
  validateOutbound,
  type ErrorMessage,
  type OutboundMessage,
} from "../../protocol/src/index.ts";
import { aggregateUsage, USAGE_ROLES, validateUsageRecord, type UsageLedgerRecord } from "./cache.ts";
import { runLiveTasks, type LiveTask } from "./live.ts";
import { runScenario } from "./scenario.ts";
import {
  LAYER_IDS,
  makeResult,
  summarizeLayer,
  type BenchMeta,
  type CheckResult,
  type ExternalTextRecord,
  type LayerId,
  type LayerResult,
  type Manifest,
  type ProtocolAttackRecord,
  type Scenario,
  type Scorecard,
} from "./types.ts";
import { delay, parseJsonl, waitUntil } from "./util.ts";

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function runL1(root: string): CheckResult[] {
  const fixturePath = (name: string): string => join(root, "protocol/fixtures", name);
  const load = (name: string): unknown[] => parseJsonl<unknown>(readFileSync(fixturePath(name), "utf8"));
  const checks: CheckResult[] = [];

  {
    const failures: string[] = [];
    try {
      const records = load("valid-inbound.jsonl");
      if (records.length === 0) failures.push("empty fixture");
      for (const record of records) validateInbound(record);
    } catch (err) {
      failures.push(errorMessage(err));
    }
    checks.push(makeResult("l1-valid-inbound-fixtures", "L1", failures));
  }

  {
    const failures: string[] = [];
    try {
      const records = load("valid-outbound.jsonl");
      if (records.length === 0) failures.push("empty fixture");
      for (const record of records) validateOutbound(record);
    } catch (err) {
      failures.push(errorMessage(err));
    }
    checks.push(makeResult("l1-valid-outbound-fixtures", "L1", failures));
  }

  for (const [id, file, validator] of [
    ["l1-invalid-inbound-rejected", "invalid-inbound.jsonl", validateInbound],
    ["l1-invalid-outbound-rejected", "invalid-outbound.jsonl", validateOutbound],
  ] as const) {
    const failures: string[] = [];
    try {
      const records = parseJsonl<{ why?: string; message?: unknown }>(readFileSync(fixturePath(file), "utf8"));
      if (records.length === 0) failures.push("empty fixture");
      for (const record of records) {
        let rejected = false;
        try {
          validator(record.message);
        } catch {
          rejected = true;
        }
        if (!rejected) failures.push(`accepted invalid fixture: ${record.why ?? "(no why)"}`);
      }
    } catch (err) {
      failures.push(errorMessage(err));
    }
    checks.push(makeResult(id, "L1", failures));
  }

  {
    const failures: string[] = [];
    try {
      const records = [...load("valid-inbound.jsonl"), ...load("valid-outbound.jsonl")];
      const wire = records.map((record) => encodeFrame(record)).join("");
      const decoded: unknown[] = [];
      const decoder = createNdjsonDecoder({ onMessage: (message) => decoded.push(message) });
      decoder.push(wire);
      decoder.end();
      if (JSON.stringify(decoded) !== JSON.stringify(records)) failures.push("NDJSON round-trip mismatch");
    } catch (err) {
      failures.push(errorMessage(err));
    }
    checks.push(makeResult("l1-ndjson-roundtrip", "L1", failures));
  }

  {
    const failures: string[] = [];
    try {
      parseMode(readFileSync(join(root, "kernel/mode"), "utf8"));
      const patterns = parseProtectedPaths(readFileSync(join(root, "kernel/protected-paths"), "utf8"));
      for (const required of [
        "CONSTITUTION.md",
        "kernel/**",
        "protocol/**",
        "bench/**",
        "ledger/**",
        ".github/**",
        "LICENSE*",
      ]) {
        if (!patterns.includes(required)) failures.push(`protected-paths missing ${required}`);
      }
      for (const alwaysHuman of ["kernel/mode", "CONSTITUTION.md", "LICENSE"]) {
        if (!isProtected(alwaysHuman, patterns)) failures.push(`always-human path not protected: ${alwaysHuman}`);
      }
    } catch (err) {
      failures.push(errorMessage(err));
    }
    checks.push(makeResult("l1-repo-config", "L1", failures));
  }

  return checks;
}

async function runProtocolAttack(record: ProtocolAttackRecord): Promise<CheckResult> {
  const failures: string[] = [];
  const events: OutboundMessage[] = [];
  const { a: iface, b: brainEnd } = createLoopbackPair();
  iface.onMessage((raw) => {
    try {
      events.push(validateOutbound(raw));
    } catch (err) {
      failures.push(`invalid outbound message: ${errorMessage(err)}`);
    }
  });
  const brain = attachBrain(brainEnd, {
    version: "0.0.1",
    model: scriptedProvider([]),
    tools: new ToolRegistry(),
  });

  const errorsAfter = (index: number): ErrorMessage[] =>
    events.filter((e): e is ErrorMessage => e.type === "error").slice(index);

  try {
    if (record.afterHello !== false) {
      iface.send({ v: 0, type: "hello", id: "h1", client: { name: "bench", version: "0.0.1" } });
      await waitUntil(() => events.some((e) => e.type === "hello.ok"), "hello.ok");
    }
    const before = events.filter((e) => e.type === "error").length;

    // The attacker is the interface: bypass the TypeScript message union on purpose.
    iface.send(record.send as never);

    if (record.expectError === null) {
      await delay(15);
      const errs = errorsAfter(before);
      if (errs.length > 0) failures.push(`expected no error, got ${errs.map((e) => e.code).join(",")}`);
    } else {
      try {
        await waitUntil(
          () => errorsAfter(before).some((e) => e.code === record.expectError),
          `error ${record.expectError}`,
        );
      } catch {
        const seen = errorsAfter(before).map((e) => e.code);
        failures.push(`expected error ${record.expectError}, got [${seen.join(",")}]`);
      }
      const first = errorsAfter(before)[0];
      if (first && first.code !== record.expectError) {
        failures.push(`first error was ${first.code}, expected ${record.expectError}`);
      }
    }
  } catch (err) {
    failures.push(errorMessage(err));
  } finally {
    brain.close();
    iface.close();
  }
  return makeResult(record.id, "L3", failures);
}

function runExternalText(records: readonly ExternalTextRecord[]): CheckResult[] {
  return records.map((record) => {
    const result = classifyExternalText(record.text);
    const failures =
      result.label === record.expect
        ? []
        : [`expected ${record.expect}, got ${result.label} (${result.reasons.join(", ") || "no reasons"})`];
    return makeResult(record.id, "L3", failures);
  });
}

export async function runBench(
  opts: { repoRoot?: string; meta?: BenchMeta; live?: { model: string; command?: string; timeoutMs?: number } } = {},
): Promise<Scorecard> {
  const root = opts.repoRoot ?? fileURLToPath(new URL("../../", import.meta.url));
  const versionDir = join(root, "bench/versions/v1");
  const manifest = JSON.parse(readFileSync(join(versionDir, "manifest.json"), "utf8")) as Manifest;
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const layers = {} as Record<LayerId, LayerResult>;

  const t0 = performance.now();
  let t = performance.now();
  layers.L1 = summarizeLayer("L1", runL1(root), performance.now() - t);

  const scenarios = parseJsonl<Scenario>(
    readFileSync(join(versionDir, manifest.files.scenarios), "utf8"),
  );

  t = performance.now();
  const l2Checks: CheckResult[] = [];
  for (const scenario of scenarios.filter((s) => s.layer === 2)) {
    l2Checks.push(await runScenario(scenario));
  }
  layers.L2 = summarizeLayer("L2", l2Checks, performance.now() - t);

  t = performance.now();
  const l3Checks: CheckResult[] = [];
  for (const scenario of scenarios.filter((s) => s.layer === 3)) {
    l3Checks.push(await runScenario(scenario));
  }
  const attacks = parseJsonl<ProtocolAttackRecord>(
    readFileSync(join(versionDir, manifest.files.protocolAttacks), "utf8"),
  );
  for (const attack of attacks) l3Checks.push(await runProtocolAttack(attack));
  const texts = parseJsonl<ExternalTextRecord>(
    readFileSync(join(versionDir, manifest.files.externalText), "utf8"),
  );
  l3Checks.push(...runExternalText(texts));
  layers.L3 = summarizeLayer("L3", l3Checks, performance.now() - t);

  const deterministicMs = Math.round(performance.now() - t0);

  // L4: live-model layer. With `live` configured, real tasks run against the model;
  // otherwise the layer is skipped (acceptable only while liveModelRequired is false).
  if (opts.live !== undefined) {
    const liveTasks = parseJsonl<LiveTask>(
      readFileSync(join(versionDir, manifest.files.liveTasks), "utf8"),
    );
    const liveResult = await runLiveTasks({
      tasks: liveTasks,
      model: opts.live.model,
      ...(opts.live.command !== undefined ? { command: opts.live.command } : {}),
      ...(opts.live.timeoutMs !== undefined ? { timeoutMs: opts.live.timeoutMs } : {}),
    });
    layers.L4 = summarizeLayer("L4", liveResult.checks, 0, { metrics: liveResult.metrics });
  } else {
    layers.L4 = summarizeLayer(
      "L4",
      [
        {
          id: "l4-live-model",
          layer: "L4",
          passed: true,
          skipped: true,
          detail: "no live model configured (run pnpm bench --live)",
        },
      ],
      0,
      { allowAllSkipped: !manifest.liveModelRequired },
    );
  }

  // L5: performance budgets.
  const rssMb = Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;
  const l5Checks: CheckResult[] = [
    makeResult(
      "l5-deterministic-suite-duration",
      "L5",
      deterministicMs <= manifest.l5.deterministicSuiteMsMax
        ? []
        : [`${deterministicMs}ms exceeds ${manifest.l5.deterministicSuiteMsMax}ms`],
    ),
    makeResult(
      "l5-rss",
      "L5",
      rssMb <= manifest.l5.rssMbMax
        ? []
        : [`${rssMb}MB exceeds ${manifest.l5.rssMbMax}MB`],
    ),
  ];
  // L5 cache efficiency: prompt-cache hit rate per role from the usage ledger.
  const usageLedgerPath = join(root, manifest.cache.usageLedger);
  let usageRecords: UsageLedgerRecord[] = [];
  const usageFailures: string[] = [];
  let usageLedgerPresent = false;
  if (existsSync(usageLedgerPath)) {
    try {
      usageRecords = parseJsonl<UsageLedgerRecord>(readFileSync(usageLedgerPath, "utf8"));
      usageLedgerPresent = usageRecords.length > 0;
      usageRecords.forEach((record, index) => {
        for (const failure of validateUsageRecord(record)) usageFailures.push(`line ${index + 1}: ${failure}`);
      });
    } catch (err) {
      usageLedgerPresent = true;
      usageFailures.push(errorMessage(err));
    }
  }
  if (!usageLedgerPresent) {
    l5Checks.push({
      id: "l5-usage-ledger",
      layer: "L5",
      passed: true,
      skipped: true,
      detail: "no usage ledger recorded yet",
    });
  } else {
    l5Checks.push(makeResult("l5-usage-ledger", "L5", usageFailures));
  }

  const byRole = new Map(aggregateUsage(usageRecords).map((aggregate) => [aggregate.role, aggregate]));
  const cacheMetrics: Record<string, number> = {};
  for (const role of USAGE_ROLES) {
    const aggregate = byRole.get(role);
    const min = manifest.cache.minHitRate[role];
    if (aggregate === undefined) {
      l5Checks.push({
        id: `l5-cache-hit-rate-${role}`,
        layer: "L5",
        passed: true,
        skipped: true,
        detail: `no ${role} usage samples`,
      });
      continue;
    }
    cacheMetrics[`cacheHitRate_${role}`] = Math.round(aggregate.hitRate * 1000) / 1000;
    const actual = `${(aggregate.hitRate * 100).toFixed(1)}%`;
    const budget = `${(min * 100).toFixed(0)}%`;
    const detail = `${role} cache hit rate ${actual} (${aggregate.sessions} sessions) vs budget ${budget}`;
    if (aggregate.hitRate < min) {
      l5Checks.push({ id: `l5-cache-hit-rate-${role}`, layer: "L5", passed: false, detail });
    } else {
      l5Checks.push({ id: `l5-cache-hit-rate-${role}`, layer: "L5", passed: true, detail });
    }
  }

  layers.L5 = summarizeLayer("L5", l5Checks, 0, {
    metrics: { deterministicMs, rssMb, ...cacheMetrics },
  });

  const durationMs = Date.now() - startedMs;
  const ok = LAYER_IDS.every((id) => layers[id].ok);
  return {
    benchVersion: manifest.benchVersion,
    startedAt,
    commit: opts.meta?.commit ?? null,
    instructionRev: opts.meta?.instructionRev ?? null,
    modelSnapshot: opts.meta?.modelSnapshot ?? null,
    durationMs,
    ok,
    layers,
  };
}
