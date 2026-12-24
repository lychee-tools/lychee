import { emptyCredentials } from "./fixtures/credentials.ts";
/** Pure metering trusts entry types and owns the numeric rules. */
import assert from "node:assert/strict";
import test from "node:test";
import type { AuditEntry } from "@lychee-tools/contract";
import { createLlmService, summarizeLlmAudit, type LlmAuditEntry } from "../index.ts";
// Simulate the Runner boundary, including JSON loaded from disk with invalid numeric evidence.
const stream = async function* (entries: readonly AuditEntry[]) { yield* entries as readonly LlmAuditEntry[]; };
const request = (callId: string, operation = "generate") => ({ event: "llm.request", payload: { callId, operation } });
const response = (callId: string, metadata: unknown, operation = "generate") => ({ event: "llm.response", payload: { callId, operation, metadata } });
test("definition and public entry share the same pure statistic; empty and opaque streams produce known zero", async () => {
  assert.equal(createLlmService({ credentials: emptyCredentials(), model: { id: "gpt-6-luna", thinking: "medium" }, timeoutMs: 300_000 }).summarizeAudit, summarizeLlmAudit);
  const zero = {
    tokenUsage: { requests: 0, incompleteRequests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
    webSearchUsage: { searchCalls: 0, incompleteRequests: 0 },
  };
  assert.deepEqual(await summarizeLlmAudit(stream([])), zero);
  assert.deepEqual(await summarizeLlmAudit(stream([{ event: "opaque", payload: { type: "llm.response", callId: "forged" } }])), zero);
});
test("one-sided calls, duplicate stages, unknown reports and partial search counts retain existing meanings", async () => {
  const complete = { elapsedMs: 1, tokenUsage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 0, reasoningTokens: 5 } };
  const second = response("second", { elapsedMs: 1, tokenUsage: { inputTokens: 50, outputTokens: 10 }, webSearchUsage: { searchCalls: 2, complete: false } }, "search");
  const facts = [request("first"), response("first", complete), response("first", complete), second, request("unknown")], before = structuredClone(facts);
  assert.deepEqual(await summarizeLlmAudit(stream(facts)), {
    tokenUsage: { requests: 3, incompleteRequests: 2, inputTokens: 150, outputTokens: 30, cacheReadTokens: 30, cacheWriteTokens: 0, reasoningTokens: 5 },
    webSearchUsage: { searchCalls: 2, incompleteRequests: 1 },
  });
  assert.deepEqual(facts, before);
});
test("metering ignores unrelated metadata and uses the response operation in either order", async () => {
  const reply = { ...response("mixed", { tokenUsage: { inputTokens: 1, outputTokens: 1 }, elapsedMs: "opaque" }), extra: "ignored event metadata" };
  const before = request("mixed", "search");
  for (const facts of [[before, reply], [reply, before]]) {
    const usage = await summarizeLlmAudit(stream(facts));
    assert.equal(usage.tokenUsage.requests, 1);
    assert.equal(usage.tokenUsage.inputTokens, 1);
    assert.deepEqual(usage.webSearchUsage, { searchCalls: 0, incompleteRequests: 0 });
  }
});

test("metering trusts identifiers and operations instead of rerunning their shape checks", async () => {
  const usage = await summarizeLlmAudit(stream([response("", { tokenUsage: { inputTokens: 1, outputTokens: 0 } }, "archived-operation")]));
  assert.equal(usage.tokenUsage.requests, 1);
  assert.equal(usage.tokenUsage.inputTokens, 1);
});

for (const invalid of [NaN, Infinity, -1, 1.5, "1", false, null, Number.MAX_SAFE_INTEGER + 1]) {
  test(`invalid numeric values cannot be counted or coerced (${String(invalid)})`, async () => {
    for (const field of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens"]) {
      await assert.rejects(summarizeLlmAudit(stream([response("bad", {
        tokenUsage: { inputTokens: 5, outputTokens: 5, [field]: invalid },
      })])), /Invalid model token usage/);
    }
    await assert.rejects(summarizeLlmAudit(stream([response("bad", {
      webSearchUsage: { searchCalls: invalid, complete: true },
    }, "search")])), /Invalid model search usage/);
  });
}

test("search completeness must be a boolean, including on non-search records with zero calls", async () => {
  for (const complete of [undefined, null, "", "false", 0, 1, [], {}]) {
    for (const operation of ["generate", "search"]) {
      await assert.rejects(summarizeLlmAudit(stream([response("one", {
        webSearchUsage: { searchCalls: 0, complete },
      }, operation)])), /Invalid model search usage/);
    }
  }
});

test("metering enforces per-call relationships and safe cumulative counts", async () => {
  for (const metadata of [
    { tokenUsage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 1, cacheWriteTokens: 1 } },
    { tokenUsage: { inputTokens: 1, outputTokens: 1, reasoningTokens: 2 } },
    { tokenUsage: { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 1 } },
    { webSearchUsage: { searchCalls: 1, complete: true } },
  ]) await assert.rejects(summarizeLlmAudit(stream([response("one", metadata)])), /Invalid model .* usage/);
  for (const tokenUsage of [{ inputTokens: 1, outputTokens: 0 }, { inputTokens: 0, outputTokens: 1 }]) {
    await assert.rejects(summarizeLlmAudit(stream([
      response("one", { tokenUsage: { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 0 } }),
      response("two", { tokenUsage }),
    ])), /unsafe cumulative precision/);
  }
  await assert.rejects(summarizeLlmAudit(stream([
    response("one", { webSearchUsage: { searchCalls: Number.MAX_SAFE_INTEGER, complete: true } }, "search"),
    response("two", { webSearchUsage: { searchCalls: 1, complete: true } }, "search"),
  ])), /unsafe cumulative precision/);
});
