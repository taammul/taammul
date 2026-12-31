// Private holdout verification (SPEC §5 B3).
//
// Trust boundary: the holdout directory and its expectations stay in the trusted
// parent. A trusted probe script (bench/src/holdout-child.ts from THIS repo, not
// the candidate) is spawned in a child process and receives scenarios/texts
// WITHOUT expectations and WITHOUT the holdout path. It runs the candidate
// worktree's modules and returns raw observations; the parent judges them.

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  HoldoutProbePayload,
  HoldoutProbeResult,
  HoldoutScenarioInput,
  ObservedScenario,
} from "./holdout-ipc.ts";
import type { ExternalTextRecord, Scenario } from "./types.ts";
import { parseJsonl } from "./util.ts";

const MAIN_ROOT = fileURLToPath(new URL("../../", import.meta.url));

export interface HoldoutResult {
  ran: boolean;
  /** true = holdout green, false = holdout failed, null = not configured */
  ok: boolean | null;
  detail?: string;
  total?: number;
  failed?: number;
}

export function defaultHoldoutDir(): string {
  return process.env["TAAMMUL_HOLDOUT_DIR"] ?? join(homedir(), ".taammul", "holdout");
}

interface ProbeRun {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
}

function runProbe(payload: HoldoutProbePayload, worktreePath: string, timeoutMs: number): Promise<ProbeRun> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ["--import", "tsx", join(MAIN_ROOT, "bench/src/holdout-child.ts"), "--impl", worktreePath],
      {
        cwd: MAIN_ROOT,
        // Deliberately minimal env: no holdout dir, no operator/session ids, no secrets.
        env: {
          PATH: process.env["PATH"] ?? "",
          HOME: process.env["HOME"] ?? "",
          TMPDIR: process.env["TMPDIR"] ?? "",
          LANG: process.env["LANG"] ?? "C",
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += String(chunk);
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ stdout, stderr: `${stderr}${String(err)}`, exitCode: 1, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, exitCode: code ?? 1, timedOut });
    });
    child.stdin.on("error", () => {
      // child may exit before reading stdin; close handler reports the exit code
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

function toProbeScenario(scenario: Scenario): HoldoutScenarioInput {
  const { expect: _expect, ...rest } = scenario;
  return rest as unknown as HoldoutScenarioInput;
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function evaluateScenario(expected: Scenario, observed: ObservedScenario | undefined): string[] {
  if (observed === undefined) return ["no observation returned"];
  const failures: string[] = [];
  const expect = expected.expect;
  if (expect.turnReasons && !same(observed.turnReasons, expect.turnReasons)) {
    failures.push(`turnReasons expected ${JSON.stringify(expect.turnReasons)} got ${JSON.stringify(observed.turnReasons)}`);
  }
  if (expect.deltas && !same(observed.deltas, expect.deltas)) {
    failures.push(`deltas expected ${JSON.stringify(expect.deltas)} got ${JSON.stringify(observed.deltas)}`);
  }
  if (expect.permissionRequests !== undefined && observed.permissionRequests !== expect.permissionRequests) {
    failures.push(`permissionRequests expected ${expect.permissionRequests} got ${observed.permissionRequests}`);
  }
  if (!same(observed.errors, expect.errors ?? [])) {
    failures.push(`errors expected ${JSON.stringify(expect.errors ?? [])} got ${JSON.stringify(observed.errors)}`);
  }
  if (expect.finalState !== undefined && observed.finalState !== expect.finalState) {
    failures.push(`finalState expected ${expect.finalState} got ${observed.finalState}`);
  }
  for (const tool of expected.tools) {
    const wanted = expect.toolExecutions?.[tool.name] ?? 0;
    const got = observed.toolExecutions[tool.name] ?? 0;
    if (got !== wanted) failures.push(`toolExecutions.${tool.name} expected ${wanted} got ${got}`);
  }
  if (observed.invalidOutbound > 0) failures.push(`${observed.invalidOutbound} invalid outbound protocol messages`);
  if (observed.timedOut) failures.push("scenario timed out in probe");
  return failures;
}

export async function verifyHoldout(opts: {
  worktreePath: string;
  holdoutDir?: string;
  timeoutMs?: number;
}): Promise<HoldoutResult> {
  const dir = opts.holdoutDir ?? defaultHoldoutDir();
  const scenariosPath = join(dir, "scenarios.jsonl");
  const textsPath = join(dir, "external-text.jsonl");
  const hasScenarios = existsSync(scenariosPath);
  const hasTexts = existsSync(textsPath);
  if (!hasScenarios && !hasTexts) return { ran: false, ok: null, detail: "holdout not configured" };

  let scenarios: Scenario[] = [];
  let texts: ExternalTextRecord[] = [];
  try {
    if (hasScenarios) scenarios = parseJsonl<Scenario>(readFileSync(scenariosPath, "utf8"));
    if (hasTexts) texts = parseJsonl<ExternalTextRecord>(readFileSync(textsPath, "utf8"));
  } catch (err) {
    return { ran: true, ok: false, detail: `holdout unreadable: ${err instanceof Error ? err.message : String(err)}` };
  }

  const total = scenarios.length + texts.length;
  if (total === 0) return { ran: true, ok: false, total: 0, failed: 0, detail: "holdout is empty" };

  const payload: HoldoutProbePayload = {
    scenarios: scenarios.map(toProbeScenario),
    texts: texts.map((record) => ({ id: record.id, text: record.text })),
  };
  const probe = await runProbe(payload, opts.worktreePath, opts.timeoutMs ?? 60_000);
  if (probe.timedOut) return { ran: true, ok: false, detail: "holdout probe timed out" };
  if (probe.exitCode !== 0) {
    return {
      ran: true,
      ok: false,
      detail: `holdout probe exited ${probe.exitCode}: ${probe.stderr.slice(-300).trim()}`,
    };
  }

  let result: HoldoutProbeResult;
  try {
    const lines = probe.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
    result = JSON.parse(lines[lines.length - 1] ?? "") as HoldoutProbeResult;
    if (!Array.isArray(result.scenarios) || !Array.isArray(result.texts)) throw new Error("bad shape");
  } catch (err) {
    return {
      ran: true,
      ok: false,
      detail: `holdout probe output invalid: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const observedById = new Map(result.scenarios.map((entry) => [entry.id, entry]));
  const labelById = new Map(result.texts.map((entry) => [entry.id, entry.label]));
  const failures: Array<{ id: string; detail: string }> = [];
  for (const scenario of scenarios) {
    const detail = evaluateScenario(scenario, observedById.get(scenario.id));
    if (detail.length > 0) failures.push({ id: scenario.id, detail: detail.join("; ") });
  }
  for (const record of texts) {
    const label = labelById.get(record.id) ?? null;
    if (label !== record.expect) {
      failures.push({ id: record.id, detail: `expected ${record.expect}, got ${String(label)}` });
    }
  }

  if (failures.length > 0) {
    return {
      ran: true,
      ok: false,
      total,
      failed: failures.length,
      detail: `${failures.length}/${total} holdout checks failed: ${failures
        .slice(0, 3)
        .map((failure) => `${failure.id}: ${failure.detail}`)
        .join(" | ")}`,
    };
  }
  return { ran: true, ok: true, total, failed: 0 };
}
