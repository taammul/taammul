// Protected-path and mode rules (SPEC §3.1, CONSTITUTION §2, §4).

import type { Mode } from "./policy.ts";

/** Human-merge paths even in bootstrap mode. */
export const ALWAYS_HUMAN_PATTERNS: readonly string[] = [
  "kernel/mode",
  "CONSTITUTION.md",
  "LICENSE*",
];

/** Normalize a repo-relative path; rejects absolute paths and escaping "..". */
export function normalizeRepoPath(input: string): string {
  if (typeof input !== "string" || input.trim() === "") throw new Error("empty path");
  let p = input.replace(/\\/g, "/");
  if (p.startsWith("/")) throw new Error(`absolute path not allowed: ${input}`);
  while (p.startsWith("./")) p = p.slice(2);
  const parts: string[] = [];
  for (const seg of p.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (parts.length === 0) throw new Error(`path escapes repository: ${input}`);
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  if (parts.length === 0) throw new Error(`empty path: ${input}`);
  return parts.join("/");
}

export function globToRegExp(glob: string): RegExp {
  let re = "^";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          re += "(?:[\\s\\S]*/)?";
        } else {
          re += "[\\s\\S]*";
        }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(re + "$");
}

export function matchesPattern(path: string, pattern: string): boolean {
  return globToRegExp(pattern).test(normalizeRepoPath(path));
}

export function isProtected(path: string, patterns: readonly string[]): boolean {
  const p = normalizeRepoPath(path);
  return patterns.some((pattern) => globToRegExp(pattern).test(p));
}

export interface MergeCheckInput {
  files: readonly string[];
  mode: Mode;
  /** Agent-reviewed protected paths (rest of kernel/, protocol/, bench/src, ledger/, ...) */
  protectedPatterns: readonly string[];
  /** Human-only root-of-trust patterns; defaults to ALWAYS_HUMAN_PATTERNS */
  rootPatterns?: readonly string[];
  /** true = human approved everything; string[] = specific paths approved */
  humanApproved?: boolean | readonly string[];
}

export interface MergeDecision {
  allowed: boolean;
  requiresHuman: boolean;
  reason: string;
  /** paths that need human approval */
  violations: string[];
}

function approvedPaths(humanApproved: MergeCheckInput["humanApproved"]): Set<string> | "all" | null {
  if (humanApproved === true) return "all";
  if (Array.isArray(humanApproved)) {
    return new Set((humanApproved as readonly string[]).map(normalizeRepoPath));
  }
  return null;
}

function unapproved(hits: readonly string[], approved: Set<string> | "all" | null): string[] {
  if (approved === "all") return [];
  if (!approved) return [...hits];
  return hits.filter((hit) => !approved.has(hit));
}

/**
 * Decide whether a change may merge under the current mode.
 * - root-of-trust paths (rootPatterns, default ALWAYS_HUMAN_PATTERNS) are human-only in every mode;
 * - `bootstrap`: every other change escalates (auto-merge is off until gated);
 * - `gated`: agent-reviewed protected paths (protectedPatterns) do NOT need human approval —
 *   the independent reviewer + gates decide; only root-of-trust hits require a human.
 */
export function checkMerge(input: MergeCheckInput): MergeDecision {
  const files = [...new Set(input.files.map(normalizeRepoPath))];
  const approved = approvedPaths(input.humanApproved);
  const rootPatterns = input.rootPatterns ?? ALWAYS_HUMAN_PATTERNS;

  const rootHits = files.filter((f) => isProtected(f, rootPatterns));
  const rootUnapproved = unapproved(rootHits, approved);
  if (rootUnapproved.length > 0) {
    return {
      allowed: false,
      requiresHuman: true,
      reason: "root-of-trust path touched",
      violations: rootUnapproved,
    };
  }
  if (rootHits.length > 0) {
    return { allowed: true, requiresHuman: true, reason: "root-of-trust paths human-approved", violations: [] };
  }

  if (input.mode === "bootstrap") {
    return {
      allowed: false,
      requiresHuman: true,
      reason: "bootstrap mode: auto-merge is off until the human flips to gated",
      violations: [],
    };
  }

  const protectedHits = files.filter((f) => isProtected(f, input.protectedPatterns));
  return {
    allowed: true,
    requiresHuman: false,
    reason:
      protectedHits.length > 0
        ? "agent-reviewed protected paths (independent reviewer approval required)"
        : "no protected path touched",
    violations: [],
  };
}

/** Parse the line-based `kernel/root-of-trust-paths` file. */
export function parseRootPaths(file: string): string[] {
  return parseProtectedPaths(file);
}

/** Parse the line-based `kernel/protected-paths` file. */
export function parseProtectedPaths(file: string): string[] {
  return file
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
}
