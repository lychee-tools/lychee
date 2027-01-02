import { createClient } from "@lychee-tools/contract";
import type { LlmAuditEntry } from "../index.ts";
import { testAuditScope } from "./fixtures/audit-scope.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { createLlmService, LlmAuditError } from "../index.ts";
import { mockLlmHttp } from "./fixtures/http.ts";
import type { LlmGenerateRequest, LlmRequestRecord, LlmResponseRecord } from "../index.ts";
import { mockPiClient } from "./fixtures/pi.ts";
import { LlmCallError } from "../errors.ts";
import type { PiPreparation } from "./fixtures/pi.ts";
import type { PiReply } from "../pi/types.ts";

const request = (input = "fixture"): LlmGenerateRequest => ({ instructions: "Return a label.", input,
  outputSchema: { type: "object", properties: { label: { type: "string" } }, required: ["label"], additionalProperties: false } });
const stats = { provider: "fixture-provider", model: "fixture-model", responseId: "provider-response",
  tokenUsage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 80 } };
const completed = (label: string): PiReply => ({ status: "completed", output: { label }, ...stats });
const immediate = (reply: PiReply): PiPreparation => ({ prepare() {
  return { record: { parameters: {} }, send: async () => reply };
} });

test("a request audit rejected by the sink's byte limit fails closed before provider work", async t => {
  const wire = await mockLlmHttp(t, () => assert.fail("A rejected audit must not reach the provider"));
  const fetch = t.mock.method(globalThis, "fetch");
  const credentials = t.mock.method(wire.credentials, "read", async () => assert.fail("A rejected audit must not resolve auth"));
  const limit = 1_024, rejected = new RangeError("Synthetic sink record byte limit");
  const events: string[] = [];
  let captured: LlmRequestRecord | undefined;
  const input = request("x".repeat(2_048));
  const scope = testAuditScope<LlmAuditEntry>(async ({ event, payload }) => {
    events.push(event);
    if (event === "llm.request" && Buffer.byteLength(JSON.stringify(payload)) > limit) {
      captured = payload;
      throw rejected;
    }
  });
  await using client = await createClient({ service: createLlmService({ credentials: wire.credentials, model: { id: "gpt-6-luna", thinking: "medium" }, timeoutMs: 300_000 }), scope, source: "llm" });

  await assert.rejects(client.generate(input), error => {
    assert.ok(error instanceof LlmAuditError);
    assert.equal(error.phase, "beforeRequest");
    assert.equal(error.cause, rejected);
    assert.ok(captured);
    assert.deepEqual(error.record, captured);
    assert.deepEqual(captured.request, input);
    return true;
  });
  assert.deepEqual(events, ["llm.request"]);
  assert.equal(credentials.mock.callCount(), 0);
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(scope.auditFailure, { source: "llm", cause: rejected });
  await client[Symbol.asyncDispose]();
  await assert.rejects(scope[Symbol.asyncDispose](), /Audit scope acknowledgement failed/);
});

test("all response variants expose only the result, with observability confined to the audit metadata", async () => {
  const replies: PiReply[] = [completed("fixture"), { ...stats, status: "completed", output: { wrong: true } },
    ...(["refused", "incomplete", "failed"] as const).map(status => ({ ...stats, status,
      error: { code: "TRANSPORT" as const, message: "provider diagnostic" } }))];
  for (const reply of replies) {
    let before!: LlmRequestRecord, after!: LlmResponseRecord;
    const result = await mockPiClient(immediate(reply), { audit: async (entry) => {
      const { event, payload: r } = entry;
      if (event === "llm.request") {
        before = r;
      }
      if (event === "llm.response") {
        after = r;
      }
    } }).generate(request());
    assert.deepEqual(Object.keys(result).sort(), result.status === "completed" ? ["output", "status"] : ["error", "status"]);
    assert.deepEqual(after.response, result);
    assert.equal(after.callId, before.callId);
    assert.equal(after.metadata.provider, stats.provider);
    assert.equal(after.metadata.model, stats.model);
    assert.equal(after.metadata.responseId, stats.responseId);
    assert.deepEqual(after.metadata.tokenUsage, stats.tokenUsage);
    assert.ok(Number.isInteger(after.metadata.elapsedMs) && after.metadata.elapsedMs >= 0);
    assert.equal("tokenUsage" in after, false); assert.equal("elapsedMs" in after, false);
    assert.deepEqual(await mockPiClient(immediate(reply)).generate(request()), result, "omitting audit discards metrics, not the result");
  }
});

test("shared hooks correlate out-of-order concurrent calls without changing model input", async () => {
  const before: LlmRequestRecord[] = [], after: LlmResponseRecord[] = [];
  const pending = new Map<string, (value: PiReply) => void>();
  let started!: () => void;
  const bothStarted = new Promise<void>(resolve => { started = resolve; });
  const preparation: PiPreparation = { prepare(call) {
    assert.ok(call.operation === "generate");
    assert.deepEqual(Object.keys(call.request).sort(), ["input", "instructions", "outputSchema"]);
    const text = call.request.input; assert.ok(typeof text === "string");
    return { record: { parameters: {} }, send: () => new Promise(resolve => {
      pending.set(text, resolve);
      if (pending.size === 2) started();
    }) };
  } };
  const client = mockPiClient(preparation, { audit: async (entry) => {
    const { event, payload: r } = entry;
    if (event === "llm.request") {
      before.push(r);
    }
    if (event === "llm.response") {
      after.push(r);
    }
  } });
  const first = client.generate(request("first")), second = client.generate(request("second"));
  await bothStarted;
  pending.get("second")!(completed("second")); await second;
  pending.get("first")!(completed("first")); await first;
  assert.equal(new Set(before.map(r => r.callId)).size, 2);
  const inputs = new Map(before.map(r => { assert.ok(r.operation === "generate"); return [r.callId, r.request.input]; }));
  assert.deepEqual(after.map(r => inputs.get(r.callId)), ["second", "first"]);
  for (const r of after) {
    assert.ok(r.response.status === "completed");
    assert.deepEqual(r.response.output, { label: inputs.get(r.callId) });
  }
});

test("local request and schema rejections produce unique audit IDs and elapsed time without fabricated usage", async () => {
  const records: LlmResponseRecord[] = [];
  let preparations = 0, requests = 0;
  const preparation: PiPreparation = { prepare() { preparations++; throw new LlmCallError("UNSUPPORTED_SCHEMA", "fixture"); } };
  const client = mockPiClient(preparation, { audit: async (entry) => {
    const { event, payload: r } = entry;
    if (event === "llm.request") {
      requests++;
    }
    if (event === "llm.response") {
      records.push(r);
    }
  } });
  await client.generate({ ...request(), instructions: "" });
  await client.generate(request());
  await client.generate({ ...request(), outputSchema: { $ref: "https://example.invalid/schema.json" } });
  assert.equal(preparations, 1); assert.equal(requests, 0);
  assert.equal(new Set(records.map(r => r.callId)).size, 3);
  assert.deepEqual(records.map(r => r.response.status === "failed" ? r.response.error.code : null), ["INVALID_REQUEST", "UNSUPPORTED_SCHEMA", "INVALID_SCHEMA"]);
  for (const record of records) {
    assert.deepEqual(Object.keys(record.metadata), ["elapsedMs"]);
    assert.ok(record.metadata.elapsedMs >= 0);
  }
});

test("audit failure preserves the original correlated record, including known response metadata, without replay", async () => {
  for (const phase of ["beforeRequest", "afterResponse"] as const) {
    let calls = 0, before!: LlmRequestRecord, after!: LlmResponseRecord;
    const preparation: PiPreparation = { prepare() {
      return { record: { parameters: {} }, send: async () => { calls++; return completed("fixture"); } };
    } };
    const client = mockPiClient(preparation, { audit: async (entry) => {
      const { event, payload: r } = entry;
      if (event === "llm.request") {
        before = structuredClone(r);
        assert.ok(r.operation === "generate");
        if (phase === "beforeRequest") {
          r.callId = "observer-changed";
          r.request.input = "changed";
          throw new Error("disk failed");
        }
      }
      if (event === "llm.response") {
        after = structuredClone(r);
        r.callId = "observer-changed";
        r.metadata.tokenUsage!.inputTokens = 9999;
        if (r.response.status === "completed")
          (r.response.output as {
            label: string;
          }).label = "changed";
        throw new Error("disk failed");
      }
    } });
    await assert.rejects(() => client.generate(request()), error => {
      assert.ok(error instanceof LlmAuditError);
      assert.equal(error.phase, phase); assert.equal(error.code, "AUDIT_FAILED");
      assert.deepEqual(error.record, phase === "beforeRequest" ? before : after);
      assert.equal(error.record.callId, before.callId);
      if ("response" in error.record) {
        assert.deepEqual(error.record.response, { status: "completed", output: { label: "fixture" } });
        assert.deepEqual(error.record.metadata.tokenUsage, stats.tokenUsage);
      }
      return true;
    });
    assert.equal(calls, phase === "beforeRequest" ? 0 : 1);
  }
});
