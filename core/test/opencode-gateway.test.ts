import test from "node:test";
import assert from "node:assert/strict";
import {
  parseModelAction,
  parseModelRef,
  renderGatewayPrompt,
} from "../src/opencode-gateway.ts";
import type { ModelRequest } from "../src/model.ts";

test("parseModelRef parses provider/model and optional #variant and blocks Claude", () => {
  assert.deepEqual(parseModelRef("opencode-go/deepseek-v4.1-flash"), {
    providerID: "opencode-go",
    id: "deepseek-v4.1-flash",
  });
  assert.deepEqual(parseModelRef("opencode-go/kimi-k3.2-flash#max"), {
    providerID: "opencode-go",
    id: "kimi-k3.2-flash",
    variant: "max",
  });
  assert.throws(() => parseModelRef("deepseek-v4.1-flash"), /provider\/model/);
  assert.throws(() => parseModelRef("opencode-go/claude-haiku-5-5"), /forbidden model/);
  assert.throws(() => parseModelRef(""), /must not be empty/);
});

test("renderGatewayPrompt includes tool schemas, system prompt and transcript", () => {
  const request: ModelRequest = {
    tools: [{ name: "write_file", description: "write", parameters: { type: "object" } }],
    signal: new AbortController().signal,
    messages: [
      { role: "system", content: "You are Taammul." },
      { role: "user", content: "Add a helper." },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "write_file", args: { path: "a.txt", content: "x" } }] },
      { role: "tool", toolCallId: "c1", content: "wrote a.txt" },
    ],
  };
  const prompt = renderGatewayPrompt(request);
  assert.match(prompt, /EXACTLY ONE JSON object/);
  assert.match(prompt, /"write_file"/);
  assert.match(prompt, /SYSTEM:\nYou are Taammul\./);
  assert.match(prompt, /USER:\nAdd a helper\./);
  assert.match(prompt, /ASSISTANT \(tool calls\):/);
  assert.match(prompt, /TOOL RESULT \(c1\):\nwrote a\.txt/);
  assert.doesNotMatch(prompt, /SYSTEM:\nYou are Taammul\.[\s\S]*SYSTEM:/);
});

test("parseModelAction extracts tool calls and final answers, falling back to text", () => {
  let n = 0;
  const id = () => `call_${++n}`;
  assert.deepEqual(parseModelAction('{"tool":"write_file","args":{"path":"a.txt","content":"hi"}}', id), {
    toolCalls: [{ id: "call_1", name: "write_file", args: { path: "a.txt", content: "hi" } }],
  });
  assert.deepEqual(parseModelAction('```json\n{"final":"all done"}\n```', id), { text: "all done" });
  assert.deepEqual(parseModelAction('{"tool":"list_dir"}', id), {
    toolCalls: [{ id: "call_2", name: "list_dir", args: {} }],
  });
  assert.deepEqual(parseModelAction("I could not do it", id), { text: "I could not do it" });
  assert.deepEqual(parseModelAction('{"wrong": true}', id), { text: '{"wrong": true}' });
});
