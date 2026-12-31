// Instruction linter (SPEC §6.3-6.4, ARCHITECTURE §7). Pure: callers pass the
// instruction files, the rule registry and the budget config.
//
// Checks: token budgets (with waivers), duplicate IDs, duplicate rule text,
// provenance (every rule registered with a source and home), orphan registry
// entries, explicit conflicts, and stale rules past their verifyBy date.

export interface RuleRef {
  id: string;
  file: string;
  text: string;
}

export interface RuleRegistryEntry {
  id: string;
  home: string;
  created: string;
  source: string;
  lastAblated: string | null;
  effect?: string;
  verifyBy?: string;
  conflictsWith?: string[];
}

export interface BudgetWaiver {
  file: string;
  id?: string | null;
  reason: string;
  evidence: string;
}

export interface InstructionBudgets {
  totalTokens: number;
  perFile: Record<string, number>;
  waivers: BudgetWaiver[];
}

export type LintFindingCode =
  | "duplicate_rule_id"
  | "duplicate_text"
  | "missing_provenance"
  | "missing_source"
  | "orphan_registry"
  | "home_mismatch"
  | "conflict"
  | "budget_exceeded"
  | "stale_rule";

export interface LintFinding {
  code: LintFindingCode;
  ruleId?: string;
  file?: string;
  message: string;
}

export interface LintResult {
  rules: RuleRef[];
  tokensByFile: Record<string, number>;
  totalTokens: number;
  findings: LintFinding[];
}

const RULE_ID = /\[([A-Z]{2,6}-\d{2,3})\]/g;

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function normalizeText(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

/** Extract `[AREA-NN] rule text` blocks from instruction markdown. */
export function extractRules(files: Record<string, string>): RuleRef[] {
  const rules: RuleRef[] = [];
  for (const file of Object.keys(files).sort()) {
    const text = files[file] ?? "";
    const matches: Array<{ id: string; start: number; end: number }> = [];
    RULE_ID.lastIndex = 0;
    let match: RegExpExecArray | null = RULE_ID.exec(text);
    while (match !== null) {
      matches.push({ id: match[1] ?? "", start: match.index, end: match.index + match[0].length });
      match = RULE_ID.exec(text);
    }
    for (let i = 0; i < matches.length; i++) {
      const current = matches[i];
      if (current === undefined) continue;
      const nextStart = matches[i + 1]?.start ?? text.length;
      let end = nextStart;
      const paragraphEnd = text.indexOf("\n\n", current.end);
      if (paragraphEnd !== -1 && paragraphEnd < nextStart) end = paragraphEnd;
      const body = text
        .slice(current.end, end)
        .replace(/^[\s:–-]+/, "")
        .replace(/\s+/g, " ")
        .trim();
      rules.push({ id: current.id, file, text: body });
    }
  }
  return rules;
}

function waiverCoversFile(budgets: InstructionBudgets, file: string): boolean {
  return budgets.waivers.some(
    (waiver) => (waiver.file === file || waiver.file === "*") && (waiver.id === undefined || waiver.id === null),
  );
}

function waiverCoversTotal(budgets: InstructionBudgets): boolean {
  return budgets.waivers.some((waiver) => waiver.file === "*");
}

export function lintInstructions(input: {
  files: Record<string, string>;
  registry: readonly RuleRegistryEntry[];
  budgets: InstructionBudgets;
  now?: Date;
}): LintResult {
  const { files, registry, budgets } = input;
  const nowMs = (input.now ?? new Date()).getTime();
  const findings: LintFinding[] = [];
  const rules = extractRules(files);
  const registryById = new Map<string, RuleRegistryEntry>();
  for (const entry of registry) {
    if (registryById.has(entry.id)) {
      findings.push({ code: "duplicate_rule_id", ruleId: entry.id, message: `registry has duplicate entries for ${entry.id}` });
    }
    registryById.set(entry.id, entry);
  }

  // Rule IDs: duplicates and provenance.
  const byId = new Map<string, RuleRef[]>();
  for (const rule of rules) {
    const list = byId.get(rule.id) ?? [];
    list.push(rule);
    byId.set(rule.id, list);
  }
  for (const [id, refs] of byId) {
    if (refs.length > 1) {
      findings.push({
        code: "duplicate_rule_id",
        ruleId: id,
        message: `${id} appears ${refs.length} times (${refs.map((r) => r.file).join(", ")})`,
      });
    }
    const entry = registryById.get(id);
    if (entry === undefined) {
      const refFile = refs[0]?.file;
      findings.push({
        code: "missing_provenance",
        ruleId: id,
        ...(refFile !== undefined ? { file: refFile } : {}),
        message: `${id} has no entry in ledger/rules.jsonl`,
      });
      continue;
    }
    if (typeof entry.source !== "string" || entry.source.trim() === "") {
      findings.push({ code: "missing_source", ruleId: id, message: `${id} has no recorded source evidence` });
    }
    const home = refs[0]?.file;
    if (home !== undefined && entry.home !== home) {
      findings.push({
        code: "home_mismatch",
        ruleId: id,
        file: home,
        message: `${id} is defined in ${home} but registry home is ${entry.home}`,
      });
    }
    if (entry.verifyBy !== undefined && Date.parse(entry.verifyBy) < nowMs) {
      findings.push({ code: "stale_rule", ruleId: id, message: `${id} passed its verifyBy date (${entry.verifyBy}); re-verify or prune it` });
    }
  }
  for (const entry of registry) {
    if (!byId.has(entry.id)) {
      findings.push({ code: "orphan_registry", ruleId: entry.id, message: `registry entry ${entry.id} has no matching rule (home ${entry.home})` });
    }
  }

  // Same rule text under two IDs.
  const byText = new Map<string, string[]>();
  for (const rule of rules) {
    if (rule.text === "") continue;
    const key = normalizeText(rule.text);
    const list = byText.get(key) ?? [];
    list.push(rule.id);
    byText.set(key, list);
  }
  for (const ids of byText.values()) {
    const unique = [...new Set(ids)];
    const second = unique[1];
    if (second !== undefined) {
      findings.push({ code: "duplicate_text", ruleId: second, message: `identical rule text under ${unique.join(", ")} (delete duplicates)` });
    }
  }

  // Explicit conflicts (declared in the registry).
  for (const entry of registry) {
    for (const other of entry.conflictsWith ?? []) {
      if (!byId.has(other)) continue;
      const otherEntry = registryById.get(other);
      const reciprocal = otherEntry?.conflictsWith?.includes(entry.id) === true;
      if (reciprocal && entry.id > other) continue;
      findings.push({ code: "conflict", ruleId: entry.id, message: `${entry.id} conflicts with ${other}` });
    }
  }

  // Budgets.
  const tokensByFile: Record<string, number> = {};
  let totalTokens = 0;
  for (const file of Object.keys(files).sort()) {
    const tokens = estimateTokens(files[file] ?? "");
    tokensByFile[file] = tokens;
    totalTokens += tokens;
    const cap = budgets.perFile[file];
    if (cap !== undefined && tokens > cap && !waiverCoversFile(budgets, file)) {
      findings.push({
        code: "budget_exceeded",
        file,
        message: `${file} is ~${tokens} tokens, over its budget of ${cap} (delete/merge text or record a waiver with evidence)`,
      });
    }
  }
  if (totalTokens > budgets.totalTokens && !waiverCoversTotal(budgets)) {
    findings.push({
      code: "budget_exceeded",
      message: `instruction set is ~${totalTokens} tokens, over total budget ${budgets.totalTokens}`,
    });
  }

  return { rules, tokensByFile, totalTokens, findings };
}
