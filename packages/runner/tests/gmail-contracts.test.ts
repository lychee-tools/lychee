/** Gmail's complete native record, constraints and historical strings survive only a wire envelope change. */
import assert from "node:assert/strict";
import test from "node:test";
import { checkFixtureRecord as checkRunRecord } from "./record-check.ts";
test("Gmail audit payloads retain JSON without archival revalidation under both Runner envelopes", () => {
  for (const owner of [{ runId: "historical-id" }, { conversationId: "historical-id" }]) {
    const common = { ...owner, sequence: 7, at: "2026-01-01T00:00:00.000Z", type: "service.audit", service: "gmail" };
    const request = { callId: "non-UUID-old-call", account: " account ", operation: "search", request: { query: " q " } };
    const response = { callId: request.callId, account: request.account, operation: "thread", metadata: { elapsedMs: 0.25 },
      response: { status: "completed", result: [{ message_id: " id ", thread_id: " thread ", subject: "" }] } };
    assert.ok(checkRunRecord({ ...common, event: "gmail.request", payload: request }));
    assert.ok(checkRunRecord({ ...common, event: "gmail.response", payload: response }));
    assert.equal(checkRunRecord({ ...common, event: "gmail.request", payload: { ...request, extra: true } }), true);
    assert.equal(checkRunRecord({ ...common, event: "gmail.request", callId: request.callId, payload: request }), false);
  }
});
