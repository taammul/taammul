import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BenchVerdict, CycleSpec } from "../../kernel/src/loop.ts";
import { runCycle } from "../../kernel/src/loop.ts";
import { git } from "../src/git.ts";
import { makeRoleUsage } from "../../kernel/src/usage.ts";
import { createLocalPorts, runCommand } from "../src/loop-ports.ts";
import { repoFixture } from "./helpers/repo.ts";

const spec: CycleSpec = { id: "c1", kind: "feature", title: "add feature", source: "agent" };
const patterns = ["kernel/**", "bench/**", "ledger/**"];

const goodBench: BenchVerdict = {
  contractOk: true,
  deterministicOk: true,
  manipulationOk: true,
  newCaseOk: true,
  liveRegression: false,
  perfRegression: false,
  holdoutOk: true,
};

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

test("merged cycle: real worktree, commit, merge to main, ledger line, cleanup", async () => {
  const fx = await repoFixture();
  try {
    const ledgerPath = join(fx.root, "ledger", "cycles.jsonl");
    const ports = createLocalPorts({
      repoRoot: fx.repo,
      worktreesDir: fx.worktreesDir,
      ledgerPath,
      implementer: async (wtPath, s) => {
        await writeFile(join(wtPath, "feature.txt"), `feature ${s.id}\n`);
      },
      verify: async () => ({ ok: true, output: "ok" }),
      bench: async () => goodBench,
      reviewer: async () => ({ verdict: "ship", reviewerFamily: "kimi" }),
    });

    const record = await runCycle(spec, ports, { mode: "gated", protectedPatterns: patterns, implementerFamily: "deepseek" });
    assert.equal(record.outcome, "merged");
    assert.deepEqual(record.files, ["feature.txt"]);

    assert.equal(await readFile(join(fx.repo, "feature.txt"), "utf8"), "feature c1\n");
    const lines = (await readFile(ledgerPath, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines.length, 1);
    assert.equal(lines[0].outcome, "merged");
    assert.deepEqual(lines[0].files, ["feature.txt"]);

    assert.equal(await exists(join(fx.worktreesDir, "c1")), false, "worktree removed after merge");
    assert.equal((await git(fx.repo, ["branch", "--list", "taammul/cycle-*"])).stdout.trim(), "");
    // merge produced a merge commit on main
    const log = (await git(fx.repo, ["log", "--oneline", "-3"])).stdout;
    assert.match(log, /merge cycle c1/);
  } finally {
    await fx.cleanup();
  }
});

test("verify failure rejects: main untouched, worktree and branch cleaned up", async () => {
  const fx = await repoFixture();
  try {
    const ledgerPath = join(fx.root, "ledger", "cycles.jsonl");
    const ports = createLocalPorts({
      repoRoot: fx.repo,
      worktreesDir: fx.worktreesDir,
      ledgerPath,
      implementer: async (wtPath) => {
        await writeFile(join(wtPath, "feature.txt"), "nope\n");
      },
      verify: async () => ({ ok: false, output: "tests failed: boom" }),
      bench: async () => goodBench,
      reviewer: async () => ({ verdict: "ship", reviewerFamily: "kimi" }),
    });

    const record = await runCycle(spec, ports, { mode: "gated", protectedPatterns: patterns, implementerFamily: "deepseek" });
    assert.equal(record.outcome, "rejected");
    assert.match(record.reasons[0] ?? "", /verify failed/);

    assert.equal(await exists(join(fx.repo, "feature.txt")), false);
    assert.equal(await exists(join(fx.worktreesDir, "c1")), false);
    assert.equal((await git(fx.repo, ["branch", "--list", "taammul/cycle-*"])).stdout.trim(), "");
    const lines = (await readFile(ledgerPath, "utf8")).trim().split("\n");
    assert.equal(lines.length, 1);
    assert.equal(JSON.parse(lines[0] ?? "{}").outcome, "rejected");
  } finally {
    await fx.cleanup();
  }
});

test("escalation keeps the worktree for human review; main is untouched", async () => {
  const fx = await repoFixture();
  try {
    const ledgerPath = join(fx.root, "ledger", "cycles.jsonl");
    const ports = createLocalPorts({
      repoRoot: fx.repo,
      worktreesDir: fx.worktreesDir,
      ledgerPath,
      implementer: async (wtPath) => {
        await writeFile(join(wtPath, "feature.txt"), "pending\n");
      },
      verify: async () => ({ ok: true, output: "ok" }),
      bench: async () => ({ ...goodBench, holdoutOk: null }),
      reviewer: async () => ({ verdict: "ship", reviewerFamily: "kimi" }),
    });

    const record = await runCycle(spec, ports, { mode: "gated", protectedPatterns: patterns, implementerFamily: "deepseek" });
    assert.equal(record.outcome, "escalated");
    assert.deepEqual(record.reasons, ["holdout not run"]);
    assert.equal(await exists(join(fx.repo, "feature.txt")), false, "main untouched");
    assert.equal(await exists(join(fx.worktreesDir, "c1", "feature.txt")), true, "worktree kept");
    assert.match((await git(fx.repo, ["branch", "--list", "taammul/cycle-*"])).stdout, /taammul\/cycle-c1/);
    const stored = JSON.parse((await readFile(ledgerPath, "utf8")).trim());
    assert.equal(stored.outcome, "escalated");
  } finally {
    await fx.cleanup();
  }
});

test("gated root-of-trust paths escalate from a real diff; agent-reviewed protected paths merge", async () => {
  const fx = await repoFixture();
  try {
    const rootFile = ".github/workflows/ci.yml";
    const ports = createLocalPorts({
      repoRoot: fx.repo,
      worktreesDir: fx.worktreesDir,
      ledgerPath: join(fx.root, "ledger", "cycles.jsonl"),
      implementer: async (wtPath) => {
        await mkdir(join(wtPath, ".github", "workflows"), { recursive: true });
        await writeFile(join(wtPath, rootFile), "name: x\n");
      },
      verify: async () => ({ ok: true, output: "ok" }),
      bench: async () => goodBench,
      reviewer: async () => ({ verdict: "ship", reviewerFamily: "kimi" }),
    });

    const record = await runCycle(spec, ports, {
      mode: "gated",
      protectedPatterns: ["bench.txt", "kernel/**", ".github/**"],
      rootPatterns: [".github/**"],
      implementerFamily: "deepseek",
    });
    assert.equal(record.outcome, "escalated");
    assert.ok(record.reasons.includes(`path:${rootFile}`));
    assert.equal(await exists(join(fx.repo, rootFile)), false);
    assert.equal(await exists(join(fx.worktreesDir, "c1")), true, "kept for human review");
  } finally {
    await fx.cleanup();
  }
});

test("gated agent-reviewed protected paths auto-merge once the cycle gates pass", async () => {
  const fx = await repoFixture();
  try {
    const ports = createLocalPorts({
      repoRoot: fx.repo,
      worktreesDir: fx.worktreesDir,
      ledgerPath: join(fx.root, "ledger", "cycles.jsonl"),
      implementer: async (wtPath) => {
        await writeFile(join(wtPath, "kernel-change.txt"), "kernel change\n");
      },
      verify: async () => ({ ok: true, output: "ok" }),
      bench: async () => goodBench,
      reviewer: async () => ({ verdict: "ship", reviewerFamily: "kimi" }),
    });
    const record = await runCycle(spec, ports, {
      mode: "gated",
      protectedPatterns: ["kernel-change.txt", "kernel/**"],
      rootPatterns: [".github/**"],
      implementerFamily: "deepseek",
    });
    assert.equal(record.outcome, "merged");
    assert.equal(await exists(join(fx.repo, "kernel-change.txt")), true);
  } finally {
    await fx.cleanup();
  }
});

test("implementer that makes no changes errors cleanly", async () => {
  const fx = await repoFixture();
  try {
    const ledgerPath = join(fx.root, "ledger", "cycles.jsonl");
    const ports = createLocalPorts({
      repoRoot: fx.repo,
      worktreesDir: fx.worktreesDir,
      ledgerPath,
      implementer: async () => {},
      verify: async () => ({ ok: true, output: "ok" }),
      bench: async () => goodBench,
      reviewer: async () => ({ verdict: "ship", reviewerFamily: "kimi" }),
    });

    const record = await runCycle(spec, ports, { mode: "gated", protectedPatterns: patterns, implementerFamily: "deepseek" });
    assert.equal(record.outcome, "error");
    assert.match(record.reasons[0] ?? "", /no changes/);
    assert.equal(await exists(join(fx.worktreesDir, "c1")), false);
    assert.equal((await git(fx.repo, ["branch", "--list", "taammul/cycle-*"])).stdout.trim(), "");
    assert.equal(JSON.parse((await readFile(ledgerPath, "utf8")).trim()).outcome, "error");
  } finally {
    await fx.cleanup();
  }
});

test("merge failure becomes an error record and the worktree can be cleaned", async () => {
  const fx = await repoFixture();
  try {
    // main advances with a conflicting file after the worktree was created
    const ports = createLocalPorts({
      repoRoot: fx.repo,
      worktreesDir: fx.worktreesDir,
      ledgerPath: join(fx.root, "ledger", "cycles.jsonl"),
      implementer: async (wtPath) => {
        await writeFile(join(wtPath, "README.md"), "worktree version\n");
      },
      verify: async () => ({ ok: true, output: "ok" }),
      bench: async () => goodBench,
      reviewer: async () => ({ verdict: "ship", reviewerFamily: "kimi" }),
    });

    // intercept: run a conflicting commit on main between implement and merge is hard to time;
    // instead make the worktree branch conflict with a file created by a pre-merge hook:
    const originalBench = ports.bench.bind(ports);
    ports.bench = async (candidate) => {
      await writeFile(join(fx.repo, "README.md"), "main version\n");
      await git(fx.repo, ["add", "-A"]);
      await git(fx.repo, ["commit", "-m", "conflicting main change"]);
      return originalBench(candidate);
    };

    const record = await runCycle(spec, ports, { mode: "gated", protectedPatterns: patterns, implementerFamily: "deepseek" });
    assert.equal(record.outcome, "error");
    assert.match(record.reasons[0] ?? "", /merge error/);
    // the failed merge was rolled back and the worktree cleaned up
    await assert.rejects(git(fx.repo, ["rev-parse", "--verify", "MERGE_HEAD"]));
    assert.equal(await readFile(join(fx.repo, "README.md"), "utf8"), "main version\n");
    assert.equal(await exists(join(fx.worktreesDir, "c1")), false);
  } finally {
    await fx.cleanup();
  }
});

test("runCommand reports ok/output for success and failure", async () => {
  const fx = await repoFixture();
  try {
    const ok = await runCommand(fx.repo, "node", ["-e", "console.log('hi')"]);
    assert.deepEqual(ok, { ok: true, output: "hi" });
    const fail = await runCommand(fx.repo, "node", ["-e", "console.error('boom'); process.exit(3)"]);
    assert.equal(fail.ok, false);
    assert.match(fail.output, /boom/);
  } finally {
    await fx.cleanup();
  }
});

test("post-merge ratchet failure reverts the merge and records it", async () => {
  const fx = await repoFixture();
  try {
    const ledgerPath = join(fx.root, "ledger", "cycles.jsonl");
    const ports = createLocalPorts({
      repoRoot: fx.repo,
      worktreesDir: fx.worktreesDir,
      ledgerPath,
      implementer: async (wtPath) => {
        await writeFile(join(wtPath, "feature.txt"), "regressed\n");
      },
      verify: async () => ({ ok: true, output: "ok" }),
      // pre-merge bench (worktree) is green; post-merge bench (repo root) regresses
      bench: async (repoPath) => (repoPath === fx.repo ? { ...goodBench, contractOk: false } : goodBench),
      reviewer: async () => ({ verdict: "ship", reviewerFamily: "kimi" }),
    });

    const record = await runCycle(spec, ports, { mode: "gated", protectedPatterns: patterns, implementerFamily: "deepseek" });
    assert.equal(record.outcome, "reverted");
    assert.match(record.reasons[0] ?? "", /post-merge bench regression: contract/);
    // the merge landed, then the revert removed the feature from main
    assert.equal(await exists(join(fx.repo, "feature.txt")), false);
    const log = (await git(fx.repo, ["log", "--oneline", "-5"])).stdout;
    assert.match(log, /Revert "taammul: merge cycle c1"/);
    assert.equal(await exists(join(fx.worktreesDir, "c1")), false);
    const stored = JSON.parse((await readFile(ledgerPath, "utf8")).trim());
    assert.equal(stored.outcome, "reverted");
  } finally {
    await fx.cleanup();
  }
});

test("ratchet error also reverts; a revert failure becomes an error record", async () => {
  const fx = await repoFixture();
  try {
    const implementer = async (wtPath: string): Promise<void> => {
      await writeFile(join(wtPath, "feature.txt"), "x\n");
    };
    const base = {
      repoRoot: fx.repo,
      worktreesDir: fx.worktreesDir,
      ledgerPath: join(fx.root, "ledger", "cycles.jsonl"),
      implementer,
      verify: async () => ({ ok: true, output: "ok" }),
      reviewer: async () => ({ verdict: "ship" as const, reviewerFamily: "kimi" }),
    };
    const ports = createLocalPorts({
      ...base,
      bench: async (repoPath) => {
        if (repoPath === fx.repo) throw new Error("ratchet bench crashed");
        return goodBench;
      },
    });
    const record = await runCycle(spec, ports, { mode: "gated", protectedPatterns: patterns, implementerFamily: "deepseek" });
    assert.equal(record.outcome, "reverted");
    assert.match(record.reasons[0] ?? "", /ratchet error: ratchet bench crashed/);
    assert.equal(await exists(join(fx.repo, "feature.txt")), false);

    // second cycle: revert itself fails (no merge commit recorded because merge is skipped via a hook)
    const ports2 = createLocalPorts({
      ...base,
      worktreesDir: join(fx.root, "wts2"),
      bench: async (repoPath) => (repoPath === fx.repo ? { ...goodBench, deterministicOk: false } : goodBench),
    });
    const originalMerge = ports2.merge.bind(ports2);
    ports2.merge = async (candidate, decision) => {
      await originalMerge(candidate, decision);
      // simulate a lost merge reference so revert throws
      ports2.revert = async () => {
        throw new Error("no merge commit to revert");
      };
    };
    const second = await runCycle({ ...spec, id: "c2" }, ports2, {
      mode: "gated",
      protectedPatterns: patterns,
      implementerFamily: "deepseek",
    });
    assert.equal(second.outcome, "escalated");
    assert.ok(second.reasons.some((r) => /revert error: no merge commit to revert/.test(r)));
  } finally {
    await fx.cleanup();
  }
});

test("worktree gets a node_modules symlink when linkNodeModules is configured", async () => {
  const fx = await repoFixture();
  const fakeModules = await mkdtemp(join(tmpdir(), "taammul-nm-"));
  try {
    await writeFile(join(fakeModules, "marker.txt"), "ok\n");
    let seen = false;
    const ports = createLocalPorts({
      repoRoot: fx.repo,
      worktreesDir: fx.worktreesDir,
      linkNodeModules: fakeModules,
      ledgerPath: join(fx.root, "ledger", "cycles.jsonl"),
      implementer: async (wtPath) => {
        await writeFile(join(wtPath, "feature.txt"), "x\n");
        seen = (await readFile(join(wtPath, "node_modules", "marker.txt"), "utf8")) === "ok\n";
      },
      verify: async () => ({ ok: true, output: "ok" }),
      bench: async () => goodBench,
      reviewer: async () => ({ verdict: "ship", reviewerFamily: "kimi" }),
    });
    const record = await runCycle(spec, ports, { mode: "gated", protectedPatterns: patterns, implementerFamily: "deepseek" });
    assert.equal(record.outcome, "merged");
    assert.equal(seen, true);
  } finally {
    await rm(fakeModules, { recursive: true, force: true });
    await fx.cleanup();
  }
});

test("implement returns addedFiles separately from modified files", async () => {
  const fx = await repoFixture();
  try {
    const ports = createLocalPorts({
      repoRoot: fx.repo,
      worktreesDir: fx.worktreesDir,
      ledgerPath: join(fx.root, "ledger", "cycles.jsonl"),
      implementer: async (wtPath) => {
        await writeFile(join(wtPath, "newfile.txt"), "new\n");
        await writeFile(join(wtPath, "README.md"), "modified\n");
        return {
          usage: makeRoleUsage("implementer", {
            model: "opencode-go/deepseek-v4.1-flash",
            sessionId: "s-impl",
            inputTokens: 10,
            cacheReadTokens: 90,
            cacheWriteTokens: 0,
            outputTokens: 5,
          }),
        };
      },
      verify: async () => ({ ok: true, output: "ok" }),
      bench: async () => goodBench,
      reviewer: async () => ({ verdict: "ship", reviewerFamily: "kimi" }),
    });
    const candidate = await ports.implement(spec);
    assert.deepEqual(candidate.files, ["README.md", "newfile.txt"]);
    assert.deepEqual(candidate.addedFiles, ["newfile.txt"]);
    assert.equal(candidate.usage?.sessionId, "s-impl");
    assert.equal(candidate.usage?.cacheHitRate, 0.9);
    await ports.halt(spec, candidate, "rejected", ["cleanup"]);
  } finally {
    await fx.cleanup();
  }
});
