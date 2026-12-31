import test from "node:test";
import assert from "node:assert/strict";
import {
  assertModelAllowed,
  createOpenCodeImplementer,
  createOpenCodeReviewer,
  parseOpenCodeOutput,
  parseReviewVerdict,
  parseSessionExport,
} from "../src/opencode.ts";

const event = (value: unknown): string => JSON.stringify(value);

test("parseOpenCodeOutput: takes the last assistant message, sums usage, finds session", () => {
  const stdout = [
    "not json noise",
    event({
      type: "text",
      sessionID: "ses_1",
      part: { messageID: "msg_1", type: "text", text: "working on it" },
    }),
    event({
      type: "step_finish",
      sessionID: "ses_1",
      part: { cost: 0, tokens: { input: 10, output: 2, cache: { read: 100, write: 5 } } },
    }),
    event({
      type: "text",
      sessionID: "ses_1",
      part: { messageID: "msg_2", type: "text", text: "final part one" },
    }),
    event({
      type: "text",
      sessionID: "ses_1",
      part: { messageID: "msg_2", type: "text", text: "final part two" },
    }),
    event({
      type: "step_finish",
      sessionID: "ses_1",
      part: { cost: 0.5, tokens: { input: 20, output: 5, cache: { read: 200, write: 7 } } },
    }),
    "",
  ].join("\n");
  const result = parseOpenCodeOutput(stdout);
  assert.equal(result.text, "final part one\nfinal part two");
  assert.equal(result.sessionId, "ses_1");
  assert.deepEqual(result.usage, {
    inputTokens: 30,
    cacheReadTokens: 300,
    cacheWriteTokens: 12,
    outputTokens: 7,
    costUnits: 0.5,
  });
  assert.ok(result.eventCount >= 5);
});

test("parseOpenCodeOutput: empty or malformed input yields empty text and zero usage", () => {
  const result = parseOpenCodeOutput("garbage\n{broken\n");
  assert.deepEqual(result, {
    text: "",
    sessionId: null,
    usage: { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, costUnits: 0 },
    eventCount: 0,
  });
});

test("parseReviewVerdict: SHIP, FIX with findings, missing verdict", () => {
  assert.deepEqual(parseReviewVerdict("Looks good.\nFINAL_VERDICT: SHIP"), { verdict: "ship" });
  assert.deepEqual(parseReviewVerdict("1. bug A\n2. bug B\n\nFINAL_VERDICT: FIX"), {
    verdict: "findings",
    findings: ["1. bug A", "2. bug B"],
  });
  assert.deepEqual(parseReviewVerdict("FINAL_VERDICT: BLOCKED\nbecause"), { verdict: "findings", findings: ["reviewer requested fixes without findings"] });
  const missing = parseReviewVerdict("I think it is mostly fine");
  assert.equal(missing.verdict, "findings");
  assert.ok(missing.findings?.some((f) => /did not return a FINAL_VERDICT/.test(f)));
  // the last verdict line wins
  assert.deepEqual(parseReviewVerdict("FINAL_VERDICT: FIX\nactually\nFINAL_VERDICT: SHIP"), { verdict: "ship" });
});

test("model guard rejects Claude/Anthropic ids and empty ids", () => {
  for (const bad of ["opencode-go/claude-haiku-5-5", "anthropic/claude-sonnet", "claude", ""]) {
    assert.throws(() => assertModelAllowed(bad), /forbidden model|must not be empty/);
  }
  assert.doesNotThrow(() => assertModelAllowed("opencode-go/deepseek-v4.1-flash"));
  assert.doesNotThrow(() => assertModelAllowed("opencode-go/kimi-k3.2-flash"));
  assert.throws(() => createOpenCodeImplementer({ model: "opencode-go/claude-haiku-5-5" }), /forbidden model/);
  assert.throws(() => createOpenCodeReviewer({ model: "anthropic/claude-x" }), /forbidden model/);
});

test("parseSessionExport reads session token/cache totals and model", () => {
  const json = JSON.stringify({
    info: {
      id: "ses_abc",
      model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
      cost: 0,
      tokens: { input: 26629, output: 860, reasoning: 130, cache: { read: 71936, write: 12 } },
    },
    messages: [
      { content: [{ type: "tool" }, { type: "text" }] },
      { content: [{ type: "tool" }, { type: "reasoning" }] },
    ],
  });
  assert.deepEqual(parseSessionExport(json), {
    sessionId: "ses_abc",
    model: "opencode-go/deepseek-v4.1-flash",
    inputTokens: 26629,
    outputTokens: 860,
    cacheReadTokens: 71936,
    cacheWriteTokens: 12,
    toolCalls: 2,
    costUnits: 0,
  });
  assert.equal(parseSessionExport("not json"), null);
  assert.equal(parseSessionExport("{}"), null);
  assert.deepEqual(parseSessionExport(JSON.stringify({ info: { id: "s" } })), {
    sessionId: "s",
    model: "(unknown)",
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    toolCalls: 0,
    costUnits: 0,
  });
});
