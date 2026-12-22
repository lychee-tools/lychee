/** Archival structure, API views and request admission intentionally describe different boundaries. */
import assert from "node:assert/strict";
import test from "node:test";
import Ajv from "ajv";
import { Compile } from "typebox/compile";
import { Check } from "typebox/value";
import type { TSchema } from "typebox";
import { pdfInputSchema, generateRequestSchema, searchRequestSchema, searchSourceSchema, generateResponseSchema, searchResponseSchema,
  generateRequestRecordSchema, searchRequestRecordSchema, generateResponseRecordSchema, searchResponseRecordSchema,
  llmErrorSchema, tokenUsageSchema, webSearchUsageSchema, metadataSchema } from "../contracts.ts";
import { structuredAuditCases, structuredOperations, auditId } from "./fixtures/structured-audit.ts";
import { mockPiClient } from "./fixtures/pi.ts";
import { createLlmService, type LlmGenerateRequest, type LlmSearchRequest, type LlmRequestRecord, type LlmResponseRecord } from "../index.ts";
import { emptyCredentials } from "./fixtures/credentials.ts";
import type { PiReply } from "../pi/types.ts";

function frozen(value: unknown, seen = new Set<object>()) {
  if (!value || typeof value !== "object" || seen.has(value)) return;
  seen.add(value); assert.ok(Object.isFrozen(value));
  for (const child of Object.values(value)) frozen(child, seen);
}
function validators(schema: TSchema) {
  const compiled = Compile(schema), independent = new Ajv({ strict: true, ownProperties: true }).compile(JSON.parse(JSON.stringify(schema)));
  return (value: unknown, expected: boolean) => {
    assert.equal(compiled.Check(value), expected, JSON.stringify(value));
    assert.equal(Check(schema, value), expected, JSON.stringify(value));
    assert.equal(independent(value), expected, JSON.stringify(independent.errors));
  };
}

const { audits } = createLlmService({ credentials: emptyCredentials(), model: { id: "gpt-6-luna", thinking: "medium" }, timeoutMs: 300_000 });

for (const operation of structuredOperations) test(`${operation} audit schemas independently validate success, failures and historical JSON`, () => {
  const requestSchema = operation === "generate" ? generateRequestRecordSchema : searchRequestRecordSchema;
  const responseSchema = operation === "generate" ? generateResponseRecordSchema : searchResponseRecordSchema;
  const checkRequest = validators(audits["llm.request"].payloadSchema), checkResponse = validators(audits["llm.response"].payloadSchema);
  frozen(audits);
  const checkInput = validators(requestSchema.properties.request), checkResult = validators(responseSchema.properties.response);
  const cases = structuredAuditCases(operation);
  for (const request of cases.requests) { checkRequest(request, true); checkInput(request.request, true); }
  for (const response of cases.responses) { checkResponse(response, true); checkResult(response.response, true); }
  for (const request of cases.badRequests) checkRequest(request, false);
  for (const response of cases.badResponses) checkResponse(response, false);
  for (const callId of ["not-uuid", "", auditId + "\n"]) {
    checkRequest({ ...cases.requests[0], callId }, false); checkResponse({ ...cases.responses[0], callId }, false);
  }
  assert.equal(requestSchema.properties.request, operation === "generate" ? generateRequestSchema : searchRequestSchema);
  assert.equal(responseSchema.properties.response, operation === "generate" ? generateResponseSchema : searchResponseSchema);
  assert.equal(responseSchema.properties.metadata, metadataSchema);
  // Type.Optional wraps a schema; its structural definition still has one owner.
  assert.deepEqual(metadataSchema.properties.tokenUsage, tokenUsageSchema);
  assert.deepEqual(metadataSchema.properties.webSearchUsage, webSearchUsageSchema);
  assert.equal(responseSchema.properties.response.anyOf[1].properties.error, llmErrorSchema);
  frozen(requestSchema); frozen(responseSchema);
  assert.ok(Object.hasOwn(requestSchema, "$defs"));
  assert.deepEqual(Reflect.get(requestSchema, "$defs"), Reflect.get(responseSchema, "$defs"));
});

test("PDF and source component schemas remain closed structural records, not current content/URL admission", () => {
  const pdf = validators(pdfInputSchema), source = validators(searchSourceSchema);
  pdf({ filename: "old", dataBase64: "old" }, true);
  pdf({ filename: "old", dataBase64: "" }, false);
  pdf({ filename: "old", dataBase64: "old", extra: true }, false);
  source({ title: "", url: "historical text" }, true);
  source({ title: "", url: "x", extra: true }, false);
  frozen(pdfInputSchema); frozen(searchSourceSchema);
});

for (const operation of structuredOperations) test(`${operation} remote failures and invalid candidates retain audit structure and partial usage`, async () => {
  const checkRequest = validators(audits["llm.request"].payloadSchema);
  const checkResponse = validators(audits["llm.response"].payloadSchema);
  const outputSchema = { type: "object" as const, properties: { value: { type: "string" as const } }, required: ["value"], additionalProperties: false };
  for (const status of ["completed", "refused", "incomplete", "failed"] as const) {
    const events: string[] = [];
    const reply: PiReply = { status, ...(status === "completed" ? { output: { wrong: true }, sources: [] }
      : { error: { code: "TRANSPORT", message: "Synthetic failure" } }), tokenUsage: { inputTokens: 10, outputTokens: 3 },
      diagnostics: { partialText: "Synthetic", nested: [false, null] },
      ...(operation === "search" ? { webSearchUsage: { searchCalls: 2, complete: false } } : {}) } as PiReply;
    const client = mockPiClient({ prepare() { return { record: { parameters: {} }, async send() { events.push("send"); return reply; } }; } },
      { audit: async (entry) => {
        const { event, payload: record } = entry;
        if (event === "llm.request") {
          events.push("before");
          checkRequest(record, true);
        }
        if (event === "llm.response") {
          events.push("after");
          checkResponse(record, true);
          assert.deepEqual(record.metadata.tokenUsage, reply.tokenUsage);
          assert.deepEqual(record.diagnostics, reply.diagnostics);
          if (status === "completed")
            assert.deepEqual(record.candidate, { wrong: true });
          else
            assert.equal(Object.hasOwn(record, "candidate"), false);
        }
      } });
    const result = operation === "generate" ? await client.generate({ instructions: "Synthetic", input: "", outputSchema })
      : await client.search({ query: "Synthetic", outputSchema });
    assert.deepEqual(events, ["before", "send", "after"]);
    assert.equal(result.status, status === "completed" ? "failed" : status);
    assert.deepEqual(Object.keys(result).sort(), ["error", "status"]);
  }
});

for (const operation of structuredOperations) test(`${operation} emitted audit records match public schemas without changing hook order or result shape`, async () => {
  const before: LlmRequestRecord[] = [], after: LlmResponseRecord[] = [], phases: string[] = [];
  const requestSchema = operation === "generate" ? generateRequestRecordSchema : searchRequestRecordSchema;
  const responseSchema = operation === "generate" ? generateResponseRecordSchema : searchResponseRecordSchema;
  const checkRequest = validators(requestSchema), checkResponse = validators(responseSchema);
  const client = mockPiClient({ prepare(call) {
    assert.equal(call.operation, operation); phases.push("prepare");
    return { record: { parameters: { nested: [false, null] } }, async send() {
      phases.push("send");
      return { status: "completed", output: { value: "synthetic" }, sources: [],
        tokenUsage: { inputTokens: 2, outputTokens: 1 }, ...(operation === "search" ? { webSearchUsage: { searchCalls: 2, complete: true } } : {}) };
    } };
  } }, { audit: async (entry) => {
    const { event, payload: record } = entry;
    if (event === "llm.request") {
      phases.push("before");
      before.push(record);
      checkRequest(record, true);
    }
    if (event === "llm.response") {
      phases.push("after");
      after.push(record);
      checkResponse(record, true);
    }
  } });
  const outputSchema = { type: "object", properties: { value: { type: "string" as const } }, required: ["value"], additionalProperties: false } as const;
  // JSONSchema7 uses mutable required arrays, as before.
  const schema = { ...outputSchema, required: [...outputSchema.required] };
  const request = { instructions: "Synthetic", input: { filename: "synthetic.pdf", dataBase64: Buffer.from("%PDF-synthetic").toString("base64") }, outputSchema: schema };
  const result = operation === "generate" ? await client.generate(request) : await client.search({ query: "Synthetic", outputSchema: schema });
  assert.deepEqual(phases, ["prepare", "before", "send", "after"]);
  assert.deepEqual(result, { status: "completed", output: { value: "synthetic" }, ...(operation === "search" ? { sources: [] } : {}) });
  assert.equal(after[0].callId, before[0].callId);
  assert.deepEqual(after[0].metadata.tokenUsage, { inputTokens: 2, outputTokens: 1 });
  assert.deepEqual(after[0].candidate, { value: "synthetic" });
  // A historical structural schema is not proof of current PDF/schema validity.
  for (const historical of structuredAuditCases(operation).requests.slice(1)) {
    phases.length = 0;
    const failure = operation === "generate" ? await client.generate(historical.request as LlmGenerateRequest)
      : await client.search(historical.request as LlmSearchRequest);
    assert.equal(failure.status, "failed"); assert.deepEqual(phases, ["after"]);
    assert.equal(Object.hasOwn(after.at(-1)!.metadata, "tokenUsage"), false);
  }
  if (operation === "search") assert.deepEqual(after.at(-1)!.metadata.webSearchUsage, { searchCalls: 0, complete: true });
});
