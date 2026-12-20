/** Pure shared metering rules do not require a client, credentials or persistence. */
import assert from "node:assert/strict";
import test from "node:test";
import { LlmUsageAccumulator } from "../usage.ts";
test("known portions, unknown reports, failures and search-only actions use one shared calculation", () => {
  const usage = new LlmUsageAccumulator();
  usage.observe("request", { callId: "one", operation: "generate" });
  const metadata = { tokenUsage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 10, cacheWriteTokens: 2, reasoningTokens: 5 } };
  usage.observe("response", { callId: "one", operation: "generate", metadata });
  usage.observe("response", { callId: "one", operation: "generate", metadata });
  metadata.tokenUsage.inputTokens = 999;
  usage.observe("response", { callId: "two", operation: "search", metadata: { tokenUsage: { inputTokens: 50, outputTokens: 10 }, webSearchUsage: { searchCalls: 3, complete: false } } });
  usage.observe("request", { callId: "three", operation: "search" });
  assert.deepEqual(usage.total(), { tokenUsage: { requests: 3, incompleteRequests: 2, inputTokens: 150, outputTokens: 30, cacheReadTokens: 10, cacheWriteTokens: 2, reasoningTokens: 5 }, webSearchUsage: { searchCalls: 3, incompleteRequests: 2 } });
  const fork = usage.fork(); fork.observe("response", { callId: "four", operation: "chat", metadata: { tokenUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 } } });
  assert.equal(usage.total().tokenUsage.requests, 3); assert.equal(fork.total().tokenUsage.requests, 4);
  assert.throws(() => usage.observe("response", { callId: "one", operation: "search" }), TypeError);
});
test("complete zero is different from unknown; explicit cumulative overflow refuses publication", () => {
  const usage = new LlmUsageAccumulator();
  usage.observe("response", { callId: "zero", operation: "search", metadata: { tokenUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 }, webSearchUsage: { searchCalls: 0, complete: true } } });
  assert.equal(usage.total().tokenUsage.incompleteRequests, 0); assert.equal(usage.total().webSearchUsage.incompleteRequests, 0);
  usage.observe("response", { callId: "max", operation: "generate", metadata: { tokenUsage: { inputTokens: Number.MAX_SAFE_INTEGER } } });
  usage.observe("response", { callId: "overflow", operation: "generate", metadata: { tokenUsage: { inputTokens: 1 } } });
  assert.throws(() => usage.total(), TypeError);
});
