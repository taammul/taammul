import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Grant } from "../../kernel/src/gate.ts";
import { createCodingTools } from "../src/tools-builtin.ts";
import type { ToolContext } from "../src/tools.ts";

const fakeGrant = {} as Grant;
const ctx = (): ToolContext => ({ signal: new AbortController().signal, callId: "c1", turnId: "t1" });

async function withWorkspace(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "taammul-tools-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function tool(dir: string, name: string) {
  const found = createCodingTools(dir).find((t) => t.name === name);
  if (!found) throw new Error(`missing tool ${name}`);
  return found;
}

test("write_file, read_file, list_dir and edit_file work inside the workspace", async () => {
  await withWorkspace(async (dir) => {
    const write = tool(dir, "write_file");
    assert.match(String(await write.execute(ctx(), { path: "src/a.txt", content: "hello world\n" }, fakeGrant)), /wrote src\/a\.txt/);
    assert.equal(await readFile(join(dir, "src", "a.txt"), "utf8"), "hello world\n");

    const read = tool(dir, "read_file");
    const content = String(await read.execute(ctx(), { path: "src/a.txt" }, fakeGrant));
    assert.equal(content, "1: hello world\n2: ");

    const list = tool(dir, "list_dir");
    assert.equal(String(await list.execute(ctx(), {}, fakeGrant)), "src/");

    const edit = tool(dir, "edit_file");
    assert.match(String(await edit.execute(ctx(), { path: "src/a.txt", old_text: "world", new_text: "taammul" }, fakeGrant)), /edited/);
    assert.equal(await readFile(join(dir, "src", "a.txt"), "utf8"), "hello taammul\n");

    await assert.rejects(edit.execute(ctx(), { path: "src/a.txt", old_text: "missing", new_text: "x" }, fakeGrant), /not found/);
    await writeFile(join(dir, "src", "a.txt"), "aa bb aa\n");
    await assert.rejects(edit.execute(ctx(), { path: "src/a.txt", old_text: "aa", new_text: "x" }, fakeGrant), /ambiguous/);
  });
});

test("tools refuse paths outside the workspace and malformed arguments", async () => {
  await withWorkspace(async (dir) => {
    const read = tool(dir, "read_file");
    const write = tool(dir, "write_file");
    await mkdir(join(dir, "src"), { recursive: true });
    await writeFile(join(dir, "src", "ok.txt"), "ok");
    assert.match(String(await read.execute(ctx(), { path: join(dir, "src", "ok.txt") }, fakeGrant)), /ok/);
    await assert.rejects(read.execute(ctx(), { path: "../outside.txt" }, fakeGrant), /escapes the workspace/);
    await assert.rejects(read.execute(ctx(), { path: "/etc/hosts" }, fakeGrant), /escapes the workspace/);
    await assert.rejects(write.execute(ctx(), { path: "../evil.txt", content: "x" }, fakeGrant), /escapes the workspace/);
    assert.equal(write.validate?.({ path: "x" }), "path and content must be strings");
    assert.equal(read.validate?.({}), "path must be a non-empty string");
  });
});

test("run_command runs in the workspace and reports exit codes", async () => {
  await withWorkspace(async (dir) => {
    const run = tool(dir, "run_command");
    assert.equal(String(await run.execute(ctx(), { command: "echo hi" }, fakeGrant)).trim(), "hi");
    const failed = JSON.parse(String(await run.execute(ctx(), { command: "echo boom >&2; exit 3" }, fakeGrant))) as { exitCode: number; output: string };
    assert.equal(failed.exitCode, 3);
    assert.match(failed.output, /boom/);
  });
});
