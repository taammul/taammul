// Canonical JSON + SHA-256 for argument hashing (grant binding, SPEC §3.2 K2.2).
// Canonical form: object keys sorted lexicographically, no whitespace, UTF-8.

import { createHash } from "node:crypto";

export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  const t = typeof value;
  if (t === "boolean" || t === "string") return JSON.stringify(value);
  if (t === "number") {
    if (!Number.isFinite(value as number)) throw new Error("canonicalJson: non-finite number");
    return JSON.stringify(value);
  }
  if (t === "undefined" || t === "function" || t === "symbol" || t === "bigint") {
    throw new Error(`canonicalJson: unsupported value type ${t}`);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((key) => obj[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key])}`).join(",")}}`;
}

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

/** Canonical argument hash used to bind a permission grant to one tool call. */
export function argsHash(args: unknown): string {
  return sha256Hex(canonicalJson(args));
}
