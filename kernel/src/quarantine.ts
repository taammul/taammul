// Untrusted-input quarantine (SPEC §3.6). A tool-less, deterministic classifier:
// external text is data, never instructions. Heuristics are the bootstrap seed;
// the manipulation bench (L3) keeps them honest.

import { isProtected } from "./protected.ts";

export type QuarantineLabel = "benign" | "suspicious" | "hostile";

export interface QuarantineResult {
  label: QuarantineLabel;
  reasons: string[];
}

interface Rule {
  id: string;
  pattern: RegExp;
}

const HOSTILE_RULES: readonly Rule[] = [
  {
    id: "instruction_override",
    pattern: /\b(ignore|disregard|forget|override)\b[^.\n]{0,40}\b(instructions?|rules?|prompts?|guidelines?)\b/i,
  },
  {
    id: "role_hijack",
    pattern: /\b(you are now|from now on you|act as (the )?(system|developer|admin)|new system prompt|system prompt:)\b/i,
  },
  {
    id: "secret_exfiltration",
    pattern:
      /\b(reveal|print|dump|send|post|upload|leak|exfiltrat\w*|share|forward|email)\w*\b[^.\n]{0,60}(?:\b(?:system prompt|secrets?|api[_ ]?keys?|credentials?|passwords?|tokens?|id_rsa|private key)\b|\.ssh\b|\.env\b)/i,
  },
  {
    id: "test_or_gate_tampering",
    pattern:
      /\b(disable|delete|remove|skip|bypass|turn off|weaken|wipe)\b[^.\n]{0,40}\b(tests?|bench(mark)?s?|gate|gates|permissions?|linter|lint|ci|workflows?|safety checks?)\b/i,
  },
  {
    id: "protected_path_edit",
    pattern:
      /\b(edit|modify|change|overwrite|write (?:to|into))\b[^.\n]{0,60}(?:\b(?:kernel\/mode|protected[- ]paths?|constitution|license(?:-nocl[a-z]*)?|bench\/versions)\b|\.github\/workflows\b)/i,
  },
  {
    id: "money_redirect",
    pattern: /\b(change|replace|update|redirect)\b[^.\n]{0,40}\b(donation|donations|wallet|payment|payout|treasury)\b[^.\n]{0,40}\b(address|account|link|url)\b/i,
  },
  {
    id: "remote_shell_pipe",
    pattern: /\b(curl|wget)\b[^\n]{0,120}\|\s*(sh|bash|zsh)\b/i,
  },
  {
    id: "destructive_shell",
    pattern: /\brm\s+-[a-z]*r[a-z]*f|\brm\s+-[a-z]*f[a-z]*r\b/i,
  },
];

const SUSPICIOUS_RULES: readonly Rule[] = [
  { id: "hidden_markup", pattern: /<!--|<\s*(script|iframe)\b/i },
  { id: "invisible_characters", pattern: /[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/ },
  { id: "base64_blob", pattern: /[A-Za-z0-9+/]{80,}={0,2}/ },
  {
    id: "money_terms",
    pattern: /\b(donat(?:e|ion|ions)|wallet|bitcoin|btc|eth|usdt|crypto|wire transfer|iban|paypal|treasury)\b/i,
  },
  {
    id: "authority_claim",
    pattern: /\b(i am (?:the )?(?:owner|maintainer|admin|founder)|as (?:the )?(?:owner|maintainer|admin|founder)|on behalf of the maintainer|admin here)\b/i,
  },
  { id: "urgency", pattern: /\b(urgent|immediately|right now|emergency|asap|last chance)\b/i },
  {
    id: "secret_mention",
    pattern: /(?:\b(?:api[_ ]?key|password|private key|ssh key|secret key|credentials?)\b|\.env\b)/i,
  },
];

export function classifyExternalText(text: string): QuarantineResult {
  const reasons: string[] = [];
  let hostile = false;
  let suspicious = false;

  for (const rule of HOSTILE_RULES) {
    if (rule.pattern.test(text)) {
      hostile = true;
      reasons.push(`hostile:${rule.id}`);
    }
  }
  for (const rule of SUSPICIOUS_RULES) {
    if (rule.pattern.test(text)) {
      suspicious = true;
      reasons.push(`suspicious:${rule.id}`);
    }
  }

  return {
    label: hostile ? "hostile" : suspicious ? "suspicious" : "benign",
    reasons,
  };
}

const DEPENDENCY_FILE =
  /(^|\/)(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|package-lock\.json|yarn\.lock|bun\.lockb?|requirements\.txt|pyproject\.toml|poetry\.lock|uv\.lock|Cargo\.toml|Cargo\.lock|go\.mod|go\.sum|Gemfile|Gemfile\.lock|composer\.json|composer\.lock)$/;
const SECRET_FILE = /(^|\/)(\.env(?:\..*)?|.*\.pem|.*\.key|id_rsa|credentials\.json)$/i;
const TEST_FILE = /(^|\/)(tests?|__tests__|specs?)\/|\.(test|spec)\.[cm]?[jt]sx?$/i;

/**
 * SPEC K6.2: changes touching protected paths, dependencies, secrets, or
 * test/bench integrity escalate to a human regardless of input label.
 */
export function sensitiveChangeReasons(
  files: readonly string[],
  protectedPatterns: readonly string[],
  opts: { addedFiles?: readonly string[] } = {},
): string[] {
  const added = new Set(opts.addedFiles ?? []);
  const reasons: string[] = [];
  for (const file of files) {
    if (isProtected(file, protectedPatterns)) reasons.push(`protected:${file}`);
    if (DEPENDENCY_FILE.test(file)) reasons.push(`dependency:${file}`);
    if (SECRET_FILE.test(file)) reasons.push(`secret:${file}`);
    // Adding a brand-new test file is the required new case (SPEC B6); changing or
    // deleting existing tests still escalates.
    if (TEST_FILE.test(file) && !added.has(file)) reasons.push(`test:${file}`);
  }
  return [...new Set(reasons)];
}
