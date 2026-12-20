import assert from "node:assert/strict";
import { test } from "node:test";
import { Type } from "typebox";
import { LlmAuditError } from "../index.ts";
import type { JsonSchema, LlmGenerateRequest, LlmRequestRecord, LlmResponseRecord } from "../index.ts";
// Concrete Pi request preparation is mocked only inside the test helper.
import { mockPiClient } from "./fixtures/pi.ts";
import { LlmCallError } from "../errors.ts";
import type { PiPreparation } from "./fixtures/pi.ts";
import type { PiReply } from "../pi/types.ts";

const schema = { type: "object", properties: { category: { type: "string", enum: ["delivery", "refund", "other"] }, reason: { type: "string" } },
  required: ["category", "reason"], additionalProperties: false } satisfies JsonSchema;
const request = (): LlmGenerateRequest => ({ instructions: "Classify the supplied mail.", input: '{"subject":"Delivered"}', outputSchema: structuredClone(schema) });
const value = { category: "delivery", reason: "A delivery notice." };
function fixture(reply: PiReply = { status: "completed", output: value }) {
  let calls = 0, preparations = 0;
  const preparation: PiPreparation = { prepare(call) {
    assert.ok(call.operation === "generate");
    preparations++; assert.equal(call.request.input, request().input);
    return { record: { provider: "example", model: "classifier", parameters: {} },
      async send({ timeoutMs, signal }) { calls++; assert.ok(timeoutMs > 0); assert.equal(signal.aborted, false); return reply; } };
  } };
  return { preparation, calls: () => calls, preparations: () => preparations };
}

test("the client validates prepared Pi output and preserves project JSON and input semantics", async () => {
  const f = fixture(), saved: LlmRequestRecord[] = [], responses: LlmResponseRecord[] = [];
  const client = mockPiClient(f.preparation, { audit: async (entry) => {
    const { event, payload: r } = entry;
    if (event === "llm.request") {
      saved.push(r);
    }
    if (event === "llm.response") {
      responses.push(r);
    }
  } });
  const result = await client.generate(request());
  assert.equal(result.status, "completed"); assert.ok("output" in result); assert.deepEqual(result.output, value);
  assert.equal(f.calls(), 1); assert.ok(saved[0].operation === "generate"); assert.equal(saved[0].request.input, request().input);
  assert.equal(saved[0].timeoutMs, 300_000);
  assert.deepEqual(saved[0].request.outputSchema, schema);
  assert.deepEqual(responses[0].response, result);
  assert.deepEqual(result, { status: "completed", output: value });
  assert.equal(saved[0].callId, responses[0].callId);
  assert.ok(responses[0].metadata.elapsedMs >= 0);
  assert.equal("tokenUsage" in responses[0].metadata, false, "unknown usage is omitted, not zero");
  assert.equal("tool" in saved[0].request, false);
});

test("schema mismatch, non-JSON output, missing/extra properties and coercion candidates never complete", async () => {
  for (const output of [null, "{}", { category: "unknown", reason: "x" }, { category: "delivery" },
    { ...value, extra: true }, { ...value, reason: 1 }, { ...value, reason: undefined }, { ...value, reason: NaN }, { ...value, reason: "\ud800" }]) {
    const result = await mockPiClient(fixture({ status: "completed", output }).preparation).generate(request());
    assert.equal(result.status, "failed"); assert.ok("error" in result); assert.equal(result.error.code, "INVALID_OUTPUT");
    assert.equal("output" in result, false);
  }
});

test("schema-invalid JSON is retained as an audit candidate without exposing executable output", async () => {
  let saved!: LlmResponseRecord;
  const output = { category: "unknown", reason: "Provider returned an out-of-enum category." };
  const result = await mockPiClient(fixture({ status: "completed", output }).preparation, { audit: async (entry) => { const { event, payload: r } = entry;  if (event === "llm.response") { saved = r; } } }).generate(request());
  assert.equal(result.status, "failed"); assert.equal("output" in result, false);
  assert.deepEqual(saved.candidate, output);
});

test("caller timeout settings are rejected rather than silently changing the internal policy", () => {
  for (const timeoutMs of [1, 120_000, 300_000, 0, -1, NaN, Infinity]) {
    // @ts-expect-error Timeout is internal policy, not a client option.
    assert.throws(() => mockPiClient(fixture().preparation, { timeoutMs }), TypeError);
  }
});

test("schema validation neither inserts defaults nor removes fields or coerces values", async () => {
  const output = { category: "delivery" }, input = request();
  input.outputSchema = { ...schema, properties: { ...schema.properties, reason: { type: "string", default: "automatic" } } };
  const result = await mockPiClient(fixture({ status: "completed", output }).preparation).generate(input);
  assert.equal(result.status, "failed"); assert.deepEqual(output, { category: "delivery" });
});

test("local JSON Schema validation covers refs, combinators and formats with Pi preparation mocked", async () => {
  const input = request();
  input.outputSchema = { type: "object", properties: { category: { $ref: "#/definitions/category" }, reason: { type: "string", minLength: 2 } },
    required: ["category", "reason"], additionalProperties: false, definitions: { category: { anyOf: [{ const: "delivery" }, { const: "refund" }] } } };
  assert.equal((await mockPiClient(fixture().preparation).generate(input)).status, "completed");
  input.outputSchema = { type: "object", properties: { category: { type: "string" }, reason: { type: "string", format: "date" } }, required: ["category", "reason"], additionalProperties: false };
  assert.equal((await mockPiClient(fixture().preparation).generate(input)).status, "failed");
});

test("local validation accepts non-object JSON and TypeBox schemas when Pi capability checking is mocked", async () => {
  const input = request(); input.outputSchema = { type: "integer", minimum: 1 };
  assert.equal((await mockPiClient(fixture({ status: "completed", output: 2 }).preparation).generate(input)).status, "completed");
  input.outputSchema = Type.Object({ category: Type.String(), reason: Type.String() }, { additionalProperties: false });
  assert.equal((await mockPiClient(fixture().preparation).generate(input)).status, "completed");
});

test("invalid requests and schemas fail locally before Pi preparation", async () => {
  const badRequests = [{ ...request(), input: {} }, { ...request(), instructions: " " }, { ...request(), extra: true },
    { ...request(), outputSchema: true }, { ...request(), input: "\ud800" }];
  for (const input of badRequests) {
    const f = fixture(), result = await mockPiClient(f.preparation).generate(input as LlmGenerateRequest);
    assert.ok("error" in result); assert.equal(result.error.code, "INVALID_REQUEST"); assert.equal(f.preparations(), 0);
  }
  for (const outputSchema of [{ type: "nonsense" }, { type: "string", inventedConstraint: true },
    { type: "string", format: "unknown-format" }, { $ref: "https://example.invalid/schema.json" }, { $async: true, type: "string" }]) {
    const f = fixture(), result = await mockPiClient(f.preparation).generate({ ...request(), outputSchema: outputSchema as JsonSchema });
    assert.ok("error" in result); assert.equal(result.error.code, "INVALID_SCHEMA"); assert.equal(f.preparations(), 0);
  }
});

test("inherited JavaScript properties cannot satisfy required JSON fields", async () => {
  const input = request(); input.outputSchema = { type: "object", properties: { toString: {} }, required: ["toString"], additionalProperties: false };
  const result = await mockPiClient(fixture({ status: "completed", output: {} }).preparation).generate(input);
  assert.ok("error" in result); assert.equal(result.error.code, "INVALID_OUTPUT");
});

test("request snapshots ignore non-JSON annotations and never execute accessors or toJSON", async () => {
  let reads = 0;
  const input = { ...request(), get input() { reads++; return "side effect"; } };
  const result = await mockPiClient(fixture().preparation).generate(input);
  assert.equal(result.status, "failed"); assert.equal(reads, 0);
  const second = request(); Object.defineProperty(second.outputSchema, "toJSON", { value: () => { reads++; return {}; } });
  assert.equal((await mockPiClient(fixture().preparation).generate(second)).status, "completed"); assert.equal(reads, 0);
});

test("caller and audit mutations cannot change captured input, schema, parameters or output", async () => {
  const input = request(), f = fixture();
  const client = mockPiClient(f.preparation, { audit: async (entry) => {
    const { event, payload: r } = entry;
    if (event === "llm.request") {
      assert.ok(r.operation === "generate");
      input.instructions = "changed";
      input.outputSchema = {};
      r.request.input = "changed";
      r.timeoutMs = 1;
    }
    if (event === "llm.response") {
      if (r.response.status === "completed")
        (r.response.output as typeof value).category = "refund";
    }
  } });
  const result = await client.generate(input);
  assert.ok(result.status === "completed"); assert.deepEqual(result.output, value);
});

test("audit precondition failure prevents send; response audit failure preserves the known response without retry", async () => {
  for (const phase of ["beforeRequest", "afterResponse"] as const) {
    const f = fixture();
    await assert.rejects(() => mockPiClient(f.preparation, { audit: async ({ event }) => { if (event === (phase === "beforeRequest" ? "llm.request" : "llm.response")) { throw new Error("disk full"); } } }).generate(request()), error => {
      assert.ok(error instanceof LlmAuditError); assert.equal(error.phase, phase);
      assert.ok(error.record.callId);
      assert.equal("response" in error.record, phase === "afterResponse");
      if ("response" in error.record) assert.equal(error.record.response.status, "completed");
      return true;
    });
    assert.equal(f.calls(), phase === "beforeRequest" ? 0 : 1);
  }
});

test("public failures use stable diagnostics and do not serialize provider exceptions", async () => {
  let saved!: LlmResponseRecord;
  const preparation: PiPreparation = { prepare() { return { record: { parameters: {} }, send: async () => {
    throw Object.assign(new Error("private socket detail"), { code: "ECONNRESET", headers: { Authorization: "SECRET" }, cause: { token: "SECRET" } });
  } }; } };
  const result = await mockPiClient(preparation, { audit: async (entry) => { const { event, payload: r } = entry;  if (event === "llm.response") { saved = r; } } }).generate(request());
  assert.ok("error" in result); assert.equal(result.error.code, "TRANSPORT");
  assert.doesNotMatch(JSON.stringify(result), /private socket|SECRET/);
  assert.match(JSON.stringify(saved), /private socket/); assert.doesNotMatch(JSON.stringify(saved), /SECRET|Authorization/);
});

test("refused/incomplete results and usage remain distinct from success", async () => {
  for (const status of ["refused", "incomplete"] as const) {
    const f = fixture({ status, error: { code: status === "refused" ? "REFUSED" : "INCOMPLETE", message: "provider text" },
      tokenUsage: { inputTokens: 12, outputTokens: 2, cacheReadTokens: 10 } });
    let saved!: LlmResponseRecord;
    const result = await mockPiClient(f.preparation, { audit: async (entry) => { const { event, payload: r } = entry;  if (event === "llm.response") { saved = r; } } }).generate(request());
    assert.equal(result.status, status); assert.equal(saved.metadata.tokenUsage?.cacheReadTokens, 10); assert.equal("output" in result, false);
    assert.deepEqual(Object.keys(result).sort(), ["error", "status"]);
  }
});

test("unsupported Pi schema is a local explicit failure", async () => {
  const preparation: PiPreparation = { prepare() { throw new LlmCallError("UNSUPPORTED_SCHEMA", "backend detail"); } };
  const result = await mockPiClient(preparation).generate(request());
  assert.ok("error" in result); assert.equal(result.error.code, "UNSUPPORTED_SCHEMA");
});

test("generate and search can complete after two minutes without aborting or retrying", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const operation of ["generate", "search"] as const) {
    let calls = 0, signal!: AbortSignal, entered!: () => void, respond!: (reply: PiReply) => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const records: LlmResponseRecord[] = [];
    const preparation: PiPreparation = { prepare() { return { record: { parameters: {} }, send: options => {
      calls++; signal = options.signal; assert.equal(options.timeoutMs, 300_000);
      entered(); return new Promise(resolve => { respond = resolve; });
    } }; } };
    const client = mockPiClient(preparation, { audit: async (entry) => {
      const { event, payload: record } = entry;
      if (event === "llm.request") {
        assert.equal(record.timeoutMs, 300000);
      }
      if (event === "llm.response") {
        records.push(record);
      }
    } });
    const pending = operation === "generate" ? client.generate(request()) : client.search({ query: "fixture", outputSchema: schema });
    await started;
    t.mock.timers.tick(120_000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(signal.aborted, false); assert.equal(records.length, 0);
    t.mock.timers.tick(19_000);
    respond({ status: "completed", output: value, sources: [] });
    assert.equal((await pending).status, "completed"); assert.equal(calls, 1);
    assert.deepEqual(records.map(record => record.operation), [operation]);
    t.mock.timers.tick(300_000);
    assert.equal(signal.aborted, false, "the completed call's timer was removed");
    assert.equal(records.length, 1);
  }
});

test("the five-minute deadline aborts a hung Pi request and ignores late replies without a real wait", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0, backendSignal!: AbortSignal, respond!: (reply: PiReply) => void, started!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  const preparation: PiPreparation = { prepare() { return { record: { parameters: {} }, send: ({ signal, timeoutMs }) => {
    calls++; backendSignal = signal; assert.equal(timeoutMs, 300_000);
    started(); return new Promise(resolve => { respond = resolve; });
  } }; } };
  const records: LlmResponseRecord[] = [];
  const promise = mockPiClient(preparation, { audit: async (entry) => { const { event, payload: r } = entry;  if (event === "llm.response") { records.push(r); } } }).generate(request());
  await entered;
  t.mock.timers.tick(299_999);
  assert.equal(backendSignal.aborted, false); assert.equal(records.length, 0);
  t.mock.timers.tick(1);
  const result = await promise;
  assert.ok("error" in result); assert.equal(result.error.code, "TIMEOUT");
  assert.equal(backendSignal.aborted, true); assert.equal(calls, 1);
  respond({ status: "completed", output: value }); await new Promise(resolve => setImmediate(resolve));
  assert.equal(records.length, 1); assert.equal("tokenUsage" in records[0].metadata, false);
});

test("successful calls clear their internal deadline", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let signal!: AbortSignal;
  const preparation: PiPreparation = { prepare() { return { record: { parameters: {} }, send: async options => {
    signal = options.signal; return { status: "completed", output: value };
  } }; } };
  assert.equal((await mockPiClient(preparation).generate(request())).status, "completed");
  t.mock.timers.tick(300_000);
  assert.equal(signal.aborted, false, "a completed operation has no leftover timeout");
});

test("generate accepts only a request, rejecting former caller-cancellation arguments before inference", async () => {
  const f = fixture(); let reads = 0;
  const removedOptions = { get signal() { reads++; return new AbortController().signal; } };
  // @ts-expect-error generate no longer accepts per-call options.
  const result = await mockPiClient(f.preparation).generate(request(), removedOptions);
  assert.ok("error" in result); assert.equal(result.error.code, "INVALID_REQUEST");
  assert.equal(f.preparations(), 0); assert.equal(f.calls(), 0); assert.equal(reads, 0);
});
