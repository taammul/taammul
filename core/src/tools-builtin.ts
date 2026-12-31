// Built-in coding tools for the brain (workspace-confined). Risk levels feed
// the kernel gate: read/list are low, write/edit medium, shell high.

import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type { ToolContext, ToolDefinition } from "./tools.ts";

const execFileAsync = promisify(execFile);

function resolveInside(root: string, target: string): string {
  if (typeof target !== "string" || target.trim() === "") throw new Error("path is required");
  const absolute = isAbsolute(target) ? resolve(target) : resolve(root, target);
  const rel = relative(root, absolute);
  if (rel.startsWith("..") || isAbsolute(rel)) throw new Error(`path escapes the workspace: ${target}`);
  return absolute;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(rec: Record<string, unknown>, key: string, where: string): string {
  const value = rec[key];
  if (typeof value !== "string") throw new Error(`${where}.${key} must be a string`);
  return value;
}

export function createCodingTools(workdir: string): ToolDefinition[] {
  const root = resolve(workdir);

  return [
    {
      name: "read_file",
      description:
        "Read a UTF-8 text file inside the workspace. Optional offset (1-based line) and limit (lines, default 400).",
      risk: "low",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          offset: { type: "number" },
          limit: { type: "number" },
        },
        required: ["path"],
      },
      validate: (args) => {
        const rec = record(args);
        return typeof rec["path"] === "string" && rec["path"] !== "" ? null : "path must be a non-empty string";
      },
      execute: async (_ctx: ToolContext, args) => {
        const rec = record(args);
        const file = resolveInside(root, String(rec["path"]));
        const content = await readFile(file, "utf8");
        const lines = content.split("\n");
        const offset = typeof rec["offset"] === "number" && rec["offset"] > 0 ? Math.floor(rec["offset"]) : 1;
        const limit = typeof rec["limit"] === "number" && rec["limit"] > 0 ? Math.floor(rec["limit"]) : 400;
        const slice = lines.slice(offset - 1, offset - 1 + limit);
        return slice.map((line, index) => `${offset + index}: ${line}`).join("\n").slice(0, 100_000);
      },
    },
    {
      name: "list_dir",
      description: "List entries in a workspace directory (default: workspace root).",
      risk: "low",
      parameters: { type: "object", properties: { path: { type: "string" } } },
      validate: () => null,
      execute: async (_ctx: ToolContext, args) => {
        const rec = record(args);
        const dir = resolveInside(root, typeof rec["path"] === "string" && rec["path"] !== "" ? rec["path"] : ".");
        const entries = await readdir(dir, { withFileTypes: true });
        return entries
          .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
          .sort()
          .join("\n");
      },
    },
    {
      name: "write_file",
      description: "Create or overwrite a text file inside the workspace (parent directories are created).",
      risk: "medium",
      parameters: {
        type: "object",
        properties: { path: { type: "string" }, content: { type: "string" } },
        required: ["path", "content"],
      },
      validate: (args) => {
        const rec = record(args);
        return typeof rec["path"] === "string" && rec["path"] !== "" && typeof rec["content"] === "string"
          ? null
          : "path and content must be strings";
      },
      execute: async (_ctx: ToolContext, args) => {
        const rec = record(args);
        const target = resolveInside(root, text(rec, "path", "write_file"));
        const content = text(rec, "content", "write_file");
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, content, "utf8");
        return `wrote ${String(rec["path"])} (${content.length} chars)`;
      },
    },
    {
      name: "edit_file",
      description:
        "Replace the first occurrence of old_text with new_text in a workspace file. Fails if old_text is missing or appears more than once.",
      risk: "medium",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          old_text: { type: "string" },
          new_text: { type: "string" },
        },
        required: ["path", "old_text", "new_text"],
      },
      validate: (args) => {
        const rec = record(args);
        return typeof rec["path"] === "string" &&
          rec["path"] !== "" &&
          typeof rec["old_text"] === "string" &&
          rec["old_text"] !== "" &&
          typeof rec["new_text"] === "string"
          ? null
          : "path, old_text (non-empty) and new_text must be strings";
      },
      execute: async (_ctx: ToolContext, args) => {
        const rec = record(args);
        const target = resolveInside(root, text(rec, "path", "edit_file"));
        const oldText = text(rec, "old_text", "edit_file");
        const newText = text(rec, "new_text", "edit_file");
        const content = await readFile(target, "utf8");
        const first = content.indexOf(oldText);
        if (first === -1) throw new Error("old_text not found");
        if (content.indexOf(oldText, first + oldText.length) !== -1) {
          throw new Error("old_text is ambiguous (more than one occurrence)");
        }
        await writeFile(
          target,
          content.slice(0, first) + newText + content.slice(first + oldText.length),
          "utf8",
        );
        return `edited ${String(rec["path"])}`;
      },
    },
    {
      name: "run_command",
      description: "Run a shell command in the workspace root (30s timeout). Use for tests/builds; no interactive commands.",
      risk: "high",
      parameters: {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"],
      },
      validate: (args) => {
        const rec = record(args);
        return typeof rec["command"] === "string" && rec["command"].trim() !== ""
          ? null
          : "command must be a non-empty string";
      },
      execute: async (ctx: ToolContext, args) => {
        const rec = record(args);
        const command = text(rec, "command", "run_command");
        try {
          const { stdout, stderr } = await execFileAsync("sh", ["-c", command], {
            cwd: root,
            timeout: 30_000,
            maxBuffer: 4 * 1024 * 1024,
            signal: ctx.signal,
          });
          return `${String(stdout)}${String(stderr)}`.slice(-8000) || "(no output)";
        } catch (err) {
          const e = err as { stdout?: string | Buffer; stderr?: string | Buffer; message?: string; code?: unknown };
          const output = `${String(e.stdout ?? "")}${String(e.stderr ?? "")}`.trim();
          return JSON.stringify({
            exitCode: typeof e.code === "number" ? e.code : 1,
            output: (output || e.message || "command failed").slice(-4000),
          });
        }
      },
    },
  ];
}
