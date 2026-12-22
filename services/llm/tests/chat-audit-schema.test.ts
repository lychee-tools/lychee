import assert from "node:assert/strict";
import test from "node:test";
import { Ajv } from "ajv";
import { checkLlmUsageTotals, createChatService, type LlmChatAuditEntry } from "../index.ts";
import { chatFixture, chatRequest } from "./fixtures/chat.ts";
import { emptyCredentials } from "./fixtures/credentials.ts";

const service = createChatService({ credentials: emptyCredentials(), model: { id: "gpt-6.1-terra", thinking: "high" }, timeoutMs: 300_000 });
const { audits } = service;
const ajv = new Ajv({ strict: true, ownProperties: true });
const request = ajv.compile(audits["chat.request"].payloadSchema);
const response = ajv.compile(audits["chat.response"].payloadSchema);
const statusCode = { failed: "TRANSPORT", refused: "REFUSED", incomplete: "INCOMPLETE" } as const;

for (const status of ["failed", "refused", "incomplete"] as const) test(`chat ${status} audit declares safe errors and optional partial usage`, async t => {
  const f = await chatFixture(t, { status, error: { code: statusCode[status], message: "private provider error" },
    tokenUsage: { inputTokens: 10, outputTokens: 2 } });
  await using client = f.client;
  assert.equal((await client.chat(chatRequest())).status, status);
  assert.ok(request(f.requests[0]), JSON.stringify(request.errors));
  const [payload] = f.responses;
  assert.ok(response(payload), JSON.stringify(response.errors));
  assert.equal(payload.status, status);
  assert.equal(payload.error?.code, statusCode[status]);
  assert.doesNotMatch(JSON.stringify(payload), /private provider error/);
  assert.equal(payload.callId, f.requests[0].callId);
  const { error, tokenUsage, ...base } = payload;
  assert.ok(response({ ...base, error }), "usage may be absent");
  assert.equal(response({ ...base, tokenUsage }), false, "safe error is required");
  assert.equal(response({ ...base, status: "completed", error }), false);
  assert.equal(response({ ...base, status: "cancelled", error }), false);
});

test("pre-cancellation has only compact response evidence; a one-sided saved record reduces as before", async t => {
  const f = await chatFixture(t);
  await using client = f.client;
  const signal = AbortSignal.abort();
  assert.equal((await client.chat({ ...chatRequest(), signal })).status, "failed");
  assert.equal(f.requests.length, 0);
  assert.equal(f.send.mock.callCount(), 0);
  const [payload] = f.responses;
  assert.equal(payload.status, "cancelled");
  assert.ok(response(payload), JSON.stringify(response.errors));
  assert.equal(response({ ...payload, output: [] }), false, "no raw output is retained");

  // The archived reducer fixture uses a non-UUID call ID and partial usage.
  const saved: LlmChatAuditEntry = JSON.parse(JSON.stringify({
    event: "chat.response", payload: { callId: "two", status: "cancelled", elapsedMs: 1,
      tokenUsage: { inputTokens: 10, outputTokens: 2 } },
  }));
  assert.ok(response(saved.payload), JSON.stringify(response.errors));
  const summary = await service.summarizeAudit((async function* () { yield saved; })());
  assert.deepEqual(summary, {
    tokenUsage: { requests: 1, incompleteRequests: 1, inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
    webSearchUsage: { searchCalls: 0, incompleteRequests: 0 },
  });
  assert.ok(checkLlmUsageTotals(summary));
});
