/** Native chat usage validation belongs to the adapter's pure reducer, not the raw archive. */
import assert from "node:assert/strict";
import test from "node:test";
import type { AuditEntry } from "@lychee-tools/contract";
import { summarizeChatAudit, type LlmChatAuditEntry } from "../index.ts";
import { ChatAuditAccumulator } from "../summarize-audit.ts";

test("chat metering deduplicates identical evidence and rejects conflicting usage", () => {
  const reply = { event: "chat.response", payload: { callId: "model", status: "completed", elapsedMs: 1,
    tokenUsage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 } } } satisfies LlmChatAuditEntry;
  const conflict = { ...reply, payload: { ...reply.payload, tokenUsage: { ...reply.payload.tokenUsage, inputTokens: 11 } } } satisfies LlmChatAuditEntry;
  const usage = new ChatAuditAccumulator();
  usage.observe(reply); usage.observe(reply);
  assert.deepEqual(usage.total().tokenUsage, { requests: 1, incompleteRequests: 0, ...reply.payload.tokenUsage });
  assert.throws(() => usage.observe(conflict), TypeError);
  const nextRun = new ChatAuditAccumulator(); nextRun.observe(reply); assert.deepEqual(nextRun.total(), usage.total());

});

test("partial cancelled and failed usage remains reported evidence", () => {
  const chat = new ChatAuditAccumulator();
  chat.observe({ event: "chat.response", payload: { callId: "two", status: "cancelled", elapsedMs: 1,
    tokenUsage: { inputTokens: 10, outputTokens: 2 } } });
  assert.deepEqual(chat.total(), {
    tokenUsage: { requests: 1, incompleteRequests: 1, inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
    webSearchUsage: { searchCalls: 0, incompleteRequests: 0 },
  });
  chat.observe({ event: "chat.response", payload: { callId: "three", status: "failed", elapsedMs: 1,
    error: { code: "TRANSPORT", message: "synthetic failure" }, tokenUsage: { inputTokens: 4, outputTokens: 1 } } });
  assert.equal(chat.total().tokenUsage.incompleteRequests, 2); assert.equal(chat.total().tokenUsage.inputTokens, 14);
});


const archive = async function* (entries: readonly AuditEntry[]) { yield* entries as readonly LlmChatAuditEntry[]; };
const reply = (callId: string, tokenUsage?: unknown): AuditEntry => ({
  event: "chat.response", payload: { callId, elapsedMs: 1, status: "completed", ...(tokenUsage === undefined ? {} : { tokenUsage }) },
});

test("chat usage distinguishes whole-report absence, partial metrics and measured zero", async () => {
  const zeros = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
  const request = { event: "chat.request", payload: { callId: "request-only" } };
  const totals = await summarizeChatAudit(archive([request, reply("none"), reply("partial", { inputTokens: 0, outputTokens: 0 }), reply("zero", zeros)]));
  assert.deepEqual(totals.tokenUsage, { requests: 4, incompleteRequests: 3, ...zeros });
});

test("chat reducer rejects malformed or inconsistent archived token reports", async () => {
  const max = Number.MAX_SAFE_INTEGER;
  for (const invalid of [null, [], "opaque", { outputTokens: 1 }, { inputTokens: 1 },
    { inputTokens: 1, outputTokens: 1, extra: 0 }, { inputTokens: 1, outputTokens: "0" },
    { inputTokens: -1, outputTokens: 1 }, { inputTokens: 1.5, outputTokens: 1 },
    { inputTokens: max + 1, outputTokens: 0 }, { inputTokens: max, outputTokens: 1 },
    { inputTokens: 1, outputTokens: 0, cacheReadTokens: 2 },
    { inputTokens: 1, outputTokens: 1, cacheReadTokens: 1, cacheWriteTokens: 1 },
    { inputTokens: 1, outputTokens: 1, reasoningTokens: 2 }]) {
    await assert.rejects(summarizeChatAudit(archive([reply("bad", invalid)])), { code: "INVALID_OUTPUT" });
  }
  await assert.rejects(summarizeChatAudit(archive([
    reply("one", { inputTokens: max, outputTokens: 0 }), reply("two", { inputTokens: 0, outputTokens: 1 }),
  ])), /unsafe cumulative precision/);
});
