/** Runner checks chat lifecycle fields and safe JSON, not native evidence semantics. */
import assert from "node:assert/strict";
import test from "node:test";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { Check } from "typebox/value";
import { checkConversationRecord, conversationRecordSchema } from "../../index.ts";
import { ConversationState } from "../../conversation/state.ts";

const base = { type: "service.audit", service: "chat", conversationId: "fixture", sequence: 2, at: "2026-01-01T00:00:00.000Z" };
const callId = "fixture-model-call", error = { code: "TRANSPORT", message: "Synthetic error" };
const request = { ...base, event: "chat.request", payload: { callId } };
const response = { ...base, event: "chat.response", payload: { callId, status: "completed" } };
const ajv = new Ajv({ strict: true }); addFormats(ajv);
const validate = ajv.compile(JSON.parse(JSON.stringify(conversationRecordSchema)));

test("all validators agree on minimum chat fields, open payloads and closed record envelopes", () => {
  for (const row of [request, response, { ...response, payload: { callId, status: "cancelled" } },
    { ...response, payload: { callId, status: "failed", error } },
    { ...request, payload: { callId, extension: { values: [null, -0] } } },
    { ...response, payload: { ...response.payload, tokenUsage: { inputTokens: 1, outputTokens: 0, cacheReadTokens: 2 } } },
    { ...response, payload: { ...response.payload, tokenUsage: "opaque-invalid-metering" } },
    { ...response, service: "auxiliary", payload: { independent: true } },
  ]) {
    assert.equal(validate(row), true, JSON.stringify(validate.errors));
    assert(Check(conversationRecordSchema, row)); assert(checkConversationRecord(row));
  }
  for (const row of [{ ...request, payload: {} }, { ...request, payload: { callId: " " } }, { ...response, payload: { callId } },
    { ...response, payload: { ...response.payload, error } }, { ...response, payload: { callId, status: "cancelled", error } },
    { ...response, payload: { callId, status: "failed" } },
    { ...response, payload: { callId, status: "failed", error: { ...error, details: {} } } },
    { ...base, event: "auxiliary.request", payload: {} }, { ...request, data: {} },
    { ...base, type: "llm.request", callId, data: { request: [] } },
  ]) {
    assert.equal(validate(row), false); assert.equal(Check(conversationRecordSchema, row), false);
    assert.equal(checkConversationRecord(row), false);
  }
  for (const extension of [NaN, new Date(), { ["\ud800"]: null }, { get value() { throw new Error("must not run"); } }]) {
    assert(!checkConversationRecord({ ...request, payload: { callId, extension } }));
  }
  assert(Object.isFrozen(conversationRecordSchema));
});

test("only the chat source advances projection and raw replay rejects a second response", () => {
  const state = new ConversationState(base.conversationId);
  const push = (entry: object) => {
    const row = { ...entry, conversationId: base.conversationId, sequence: state.sequence + 1, at: base.at };
    assert(checkConversationRecord(row)); state.observe(row);
  };
  push({ type: "conversation.info" }); push({ type: "turn.user", message: "synthetic" });
  push({ type: "turn.start", turnSequence: 2, instructions: "synthetic" });
  push({ ...response, service: "auxiliary" });
  assert.throws(() => push({ type: "turn.assistant", message: "not admitted" }), { code: "INVALID_DATA" });
  push(response); // Historical response-only completion is replayable.
  push({ type: "turn.assistant", message: "admitted" });
  assert.throws(() => push({ ...response, payload: { callId, status: "cancelled" } }), { code: "INVALID_DATA" });
});
