// Instruction revision hash (SPEC §6.5): identifies the developer-instruction
// state that a scorecard was produced under.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

function listFiles(dir: string, base: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir).sort()) {
    const abs = join(dir, entry);
    const rel = `${base}/${entry}`;
    if (statSync(abs).isDirectory()) out.push(...listFiles(abs, rel));
    else out.push(rel);
  }
  return out;
}

/** Hash of PROCESS.md + playbooks/ + agents/ (the developer organism). */
export function instructionRevision(repoRoot: string): string {
  const files = [
    "PROCESS.md",
    ...listFiles(join(repoRoot, "playbooks"), "playbooks"),
    ...listFiles(join(repoRoot, "agents"), "agents"),
  ].sort();
  const hash = createHash("sha256");
  for (const rel of files) {
    hash.update(rel);
    hash.update("\0");
    const abs = join(repoRoot, rel);
    if (existsSync(abs)) hash.update(readFileSync(abs));
    hash.update("\0");
  }
  return `instr-${hash.digest("hex").slice(0, 12)}`;
}
