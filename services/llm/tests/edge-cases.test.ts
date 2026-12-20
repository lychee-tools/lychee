import assert from "node:assert/strict";
import test from "node:test";
import { mockPiClient } from "./fixtures/pi.ts";
import { LlmAuditError } from "../index.ts";
import { errorDetails, publicError } from "../errors.ts";
import type { LlmGenerateRequest, LlmResponseRecord } from "../index.ts";
import type { LlmErrorCode } from "../types.ts";
import type { PiPreparation } from "./fixtures/pi.ts";
import type { PiReply } from "../pi/types.ts";

const request = (): LlmGenerateRequest => ({ instructions: "Return an object.", input: "fixture", outputSchema: { type: "object" } });
const success: PiReply = { status: "completed", output: { ok: true } };
const preparation = (send: () => Promise<PiReply>): PiPreparation => ({ prepare: () => ({ record: { parameters: {} }, send }) });

test("async audit persistence is awaited before inference and before returning a result", async () => {
  let start!: () => void, finish!: () => void, beforeStarted!: () => void, afterStarted!: () => void;
  const beforeGate = new Promise<void>(resolve => { start = resolve; });
  const afterGate = new Promise<void>(resolve => { finish = resolve; });
  const enteredBefore = new Promise<void>(resolve => { beforeStarted = resolve; });
  const enteredAfter = new Promise<void>(resolve => { afterStarted = resolve; });
  let calls = 0, settled = false;
  const pending = mockPiClient(preparation(async () => { calls++; return success; }), { audit: async ({ event }) => {
    if (event === "llm.request") {
      beforeStarted();
      await beforeGate;
    }
    if (event === "llm.response") {
      afterStarted();
      await afterGate;
    }
  } }).generate(request()).then(result => { settled = true; return result; });
  await enteredBefore; assert.equal(calls, 0);
  start(); await enteredAfter; assert.equal(calls, 1); assert.equal(settled, false);
  finish(); assert.equal((await pending).status, "completed"); assert.equal(settled, true);
});

test("asynchronous audit rejection preserves invalid-output classification without a second model attempt", async () => {
  let calls = 0;
  await assert.rejects(() => mockPiClient(preparation(async () => { calls++; return { status: "completed", output: 1 }; }), { audit: async ({ event }) => { if (event === "llm.response") { await Promise.resolve(); throw new Error("failed asynchronous save"); } } }).generate(request()), error => {
    assert.ok(error instanceof LlmAuditError); assert.equal(error.phase, "afterResponse");
    assert.ok("response" in error.record && error.record.response.status === "failed");
    assert.equal(error.record.response.error.code, "INVALID_OUTPUT"); assert.equal(error.record.candidate, 1); return true;
  });
  assert.equal(calls, 1);
});

test("non-JSON request data and malformed shapes fail without inference or getter execution", async () => {
  const cyclic: Record<string, unknown> = {}; cyclic.self = cyclic;
  const symbolKey = { [Symbol("extra")]: true }, sparse: unknown[] = []; sparse[1] = "hole";
  const withExtra = [1]; Object.defineProperty(withExtra, "extra", { value: 2, enumerable: true });
  const variants = [cyclic, symbolKey, sparse, withExtra, new Date(), { bad: BigInt(1) }, { bad: () => 1 }, { "\ud800": 1 }];
  let calls = 0;
  const client = mockPiClient(preparation(async () => { calls++; return success; }));
  for (const outputSchema of variants) {
    const result = await client.generate({ ...request(), outputSchema } as LlmGenerateRequest);
    assert.ok("error" in result); assert.equal(result.error.code, "INVALID_REQUEST");
  }
  for (const malformed of [null, [], 1, {}, { ...request(), outputSchema: [] }]) {
    const result = await client.generate(malformed as LlmGenerateRequest);
    assert.ok("error" in result); assert.equal(result.error.code, "INVALID_REQUEST");
  }
  assert.equal(calls, 0);
});

test("nested arrays, nulls and repeated plain objects preserve JSON values without treating shared references as cycles", async () => {
  const shared = { text: "好", value: null };
  const output = { rows: [shared, shared, { active: false, count: 2 }] };
  const result = await mockPiClient(preparation(async () => ({ status: "completed", output }))).generate(request());
  assert.ok(result.status === "completed"); assert.deepEqual(result.output, output); assert.notEqual(result.output, output);
});

test("invalid transport metadata and unknown statuses cannot masquerade as successful inference", async () => {
  for (const patch of [{ responseId: 1 }, { model: "\ud800" }, { tokenUsage: { inputTokens: -1, outputTokens: 0 } },
    { tokenUsage: { inputTokens: 1, outputTokens: 0, cacheReadTokens: 2 } }, { tokenUsage: { inputTokens: 1, outputTokens: 1, reasoningTokens: 2 } }, { status: "invented" }]) {
    let saved!: LlmResponseRecord;
    const result = await mockPiClient(preparation(async (): Promise<PiReply> => ({ ...success, ...patch }) as PiReply), {
      audit: async (entry) => { const { event, payload: r } = entry;  if (event === "llm.response") { saved = r; } },
    }).generate(request());
    assert.ok("error" in result); assert.equal(result.error.code, "TRANSPORT"); assert.ok(saved.diagnostics?.error);
  }
});

test("diagnostic selection handles non-Error failures and unknown public error codes safely", async () => {
  assert.deepEqual(errorDetails("fixture detail"), { name: "UnknownError", message: "fixture detail" });
  assert.deepEqual(errorDetails(null), { name: "UnknownError", message: "Unknown failure" });
  assert.deepEqual(errorDetails({ code: "EIO", headers: { Authorization: "SECRET" } }), { name: "UnknownError", message: "Unknown failure", code: "EIO" });
  for (const code of ["invented", "toString", "__proto__"]) assert.equal(publicError(code as LlmErrorCode).code, "TRANSPORT");
  const result = await mockPiClient(preparation(async () => { throw "private detail"; })).generate(request());
  assert.ok("error" in result); assert.equal(result.error.code, "TRANSPORT"); assert.doesNotMatch(result.error.message, /private detail/);
});

test("invalid client or hook options are rejected synchronously", () => {
  for (const options of [null, [], "bad", { audit: [] }, { audit: 1 }, { audit: { afterResponse: false } }]) {
    assert.throws(() => Reflect.apply(mockPiClient, undefined, [preparation(async () => success), options]), TypeError);
  }
});
