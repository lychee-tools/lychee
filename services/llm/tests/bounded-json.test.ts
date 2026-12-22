/** Compare Chat and structured snapshots, and exercise resource limits without network or real files. */
import assert from "node:assert/strict";
import test from "node:test";
import { boundedJsonCapture, captureBoundedJson } from "../bounded-json.ts";
import { captureChatJson } from "../chat/input.ts";
import { stringifyChatJson } from "../chat/json.ts";
import { requestJsonLimits, responseJsonLimits } from "../limits.ts";
import { captureRequest, captureSearchRequest } from "../schema.ts";
import type { LlmGenerateRequest, LlmSearchRequest } from "../index.ts";
import type { JsonSchema, JsonValue } from "../types.ts";
import type { PiReply } from "../pi/types.ts";
import { mockPiClient } from "./fixtures/pi.ts";

const schema: JsonSchema = { type: "object" };
const generate = { instructions: "Return an object", input: "fixture", outputSchema: schema };
const search = { query: "Find a fixture", outputSchema: schema };
const invalidRequest = { code: "INVALID_REQUEST" };

function nest(depth: number, value: JsonValue = null): JsonValue {
  for (let i = 0; i < depth; i++) value = [value];
  return value;
}

test("Chat and structured requests share descriptor, Unicode, prototype and cycle rules", () => {
  let calls = 0;
  const hook = () => { calls++; throw new Error("capture executed user code"); };
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  class ArraySubclass extends Array {}
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  const invalid = [
    { get field() { return hook(); } }, { get toJSON() { return hook(); } }, { toJSON: hook },
    new Proxy({}, { ownKeys: hook, getPrototypeOf: hook, getOwnPropertyDescriptor: hook, get: hook }), revoked.proxy,
    { [Symbol()]: 1 }, Array(1), new ArraySubclass(0), Object.assign([0], { extra: 1 }),
    cycle, { "\ud800": "key" }, { value: "\udfff" },
  ];
  const captures = [captureChatJson,
    (examples: unknown) => captureRequest({ ...generate, outputSchema: { ...schema, examples } } as LlmGenerateRequest).outputSchema.examples,
    (examples: unknown) => captureSearchRequest({ ...search, outputSchema: { ...schema, examples } } as LlmSearchRequest).outputSchema.examples];
  const shared = Object.assign(Object.create(null), { zero: -0, "🔑": "界", toString: "data" });
  Object.defineProperties(shared, { toJSON: { get: hook }, [Symbol()]: { get: hook } });
  Object.defineProperty(shared, "__proto__", { value: { safe: true }, enumerable: true });
  for (const capture of captures) {
    for (const value of invalid) assert.throws(() => capture(value), invalidRequest);
    const result = capture([shared, shared]);
    assert.ok(Array.isArray(result));
    assert.notEqual(result[0], result[1], "a shared node is copied at each occurrence");
    for (const item of result) {
      assert.ok(item && typeof item === "object" && !Array.isArray(item));
      assert.equal(Object.getPrototypeOf(item), null);
      assert.deepEqual(Reflect.ownKeys(item), ["zero", "🔑", "toString", "__proto__"]);
      assert.ok(Object.is(item.zero, -0));
      assert.deepEqual(structuredClone(item["__proto__"]), { safe: true });
    }
    assert.deepEqual(capture({ toJSON: "data" }), Object.assign(Object.create(null), { toJSON: "data" }));
  }
  assert.equal(calls, 0);
});

test("byte accounting matches signed-zero JSON for UTF-8 keys, values, escapes and scalars", () => {
  const value = { '🔑"\\\u001f': "界𝄞\u2028\u2029\u0000\b\t\n\f\r\"\\", scalars: [null, false, true, -0, 0, -3, 1e22, 1e-8] };
  const bytes = Buffer.byteLength(stringifyChatJson(value));
  const limits = { bytes, depth: 4, nodes: 100 };
  assert.deepEqual(structuredClone(captureBoundedJson(value, "INVALID_REQUEST", limits)), value);
  assert.throws(() => captureBoundedJson(value, "INVALID_REQUEST", { ...limits, bytes: bytes - 1 }), invalidRequest);
});

for (const [name, limits] of Object.entries({ ...requestJsonLimits, ...responseJsonLimits })) test(`${name} accepts N and rejects N+1 bytes, nodes and depth`, () => {
  const capture = (value: unknown) => captureBoundedJson(value, "INVALID_REQUEST", limits);
  const bodyBytes = limits.bytes - 2; // quotes
  const text = "\0".repeat(Math.floor(bodyBytes / 6)) + "a".repeat(bodyBytes % 6);
  assert.equal(capture(text), text);
  assert.throws(() => capture(text + "a"), invalidRequest);
  assert.doesNotThrow(() => capture(Array(limits.nodes - 1).fill(null)));
  assert.throws(() => capture(Array(limits.nodes).fill(null)), invalidRequest);
  assert.doesNotThrow(() => capture(nest(limits.depth)));
  assert.throws(() => capture(nest(limits.depth + 1)), invalidRequest);
});

test("a shared budget charges occurrences, and finish counts extra punctuation in the assembled body", () => {
  const limits = { bytes: 7, depth: 1, nodes: 3 };
  const exact = boundedJsonCapture("INVALID_REQUEST", limits);
  const document = [exact.copy(-0, 1), exact.copy(-0, 1)];
  assert.equal(stringifyChatJson(exact.finish(document)), "[-0,-0]");
  const tooSmall = boundedJsonCapture("INVALID_REQUEST", { ...limits, bytes: 6 });
  assert.throws(() => tooSmall.finish([tooSmall.copy(-0, 1), tooSmall.copy(-0, 1)]), invalidRequest);
  const shared = { x: 1 };
  assert.throws(() => captureBoundedJson([shared, shared], "INVALID_REQUEST", { bytes: 100, depth: 3, nodes: 4 }), invalidRequest);
});

test("structured boundaries preserve error codes and reject excessive depth before recursion can overflow", async () => {
  const deep = nest(20_000);
  let sends = 0, prepared = 0;
  let reply: PiReply = { status: "completed", output: {} };
  const client = mockPiClient({ prepare: () => {
    prepared++;
    return { record: { parameters: {} }, send: async () => { sends++; return reply; } };
  } });
  const badSchema = { ...schema, examples: deep } as LlmGenerateRequest["outputSchema"];
  for (const response of [await client.generate({ ...generate, outputSchema: badSchema }), await client.search({ ...search, outputSchema: badSchema })]) {
    assert.equal(response.status, "failed");
    assert.equal(response.error.code, "INVALID_REQUEST");
  }
  assert.equal(prepared, 0);
  assert.equal(sends, 0);

  reply = { status: "completed", output: { deep } };
  const badOutput = await client.generate(generate);
  assert.equal(badOutput.status, "failed");
  assert.equal(badOutput.error.code, "INVALID_OUTPUT");
  reply = { status: "completed", output: {}, diagnostics: { deep } } as PiReply;
  const badDiagnostics = await client.generate(generate);
  assert.equal(badDiagnostics.status, "failed");
  assert.equal(badDiagnostics.error.code, "TRANSPORT");
  reply = { status: "completed", output: {}, sources: [{ title: "x".repeat(responseJsonLimits.sources.bytes), url: "https://example.test" }] };
  const badSources = await client.search(search);
  assert.equal(badSources.status, "failed");
  assert.equal(badSources.error.code, "TRANSPORT");
  assert.equal(sends, 3);
});

test("prepared record depth is not capped by LLM when the audit sink accepts it", async () => {
  const parameters = { deep: nest(160, "prepared JSON") };
  let audited = false;
  await using client = mockPiClient({
    prepare: () => ({ record: { parameters }, async send() {
      assert(audited, "transport waits for the audit sink");
      return { status: "completed", output: {} };
    } }),
  }, { audit: async ({ event, payload }) => {
    if (event === "llm.request") {
      assert.deepEqual(payload.parameters, parameters);
      audited = true;
    }
  } });
  assert.equal((await client.generate(generate)).status, "completed");
  assert(audited);
});

test("Ajv requires own output properties and public results and cloned audit payloads keep ordinary prototypes", async () => {
  const outputSchema: JsonSchema = { type: "object", properties: { toString: { type: "string" as const } }, required: ["toString"] };
  const sources = [{ title: "fixture", url: "https://example.test" }];
  const output: unknown = JSON.parse('{"toString":"own","__proto__":{"zero":-0}}');
  let reply: PiReply = { status: "completed", output: {}, sources };
  const client = mockPiClient({ prepare: () => ({ record: { parameters: {} }, send: async () => reply }) }, {
    audit: async ({ event, payload }) => {
      if (event === "llm.request") {
        assert.equal(Object.getPrototypeOf(payload.request.outputSchema), Object.prototype);
        assert.deepEqual(JSON.parse(JSON.stringify(payload)).request.outputSchema, outputSchema);
      } else if (payload.response.status === "completed") {
        assert.deepEqual(payload.response.output, output);
        assert.notEqual(payload.response.output, output);
        assert.deepEqual(payload.diagnostics, { detail: "audit" });
      }
    },
  });
  const missing = await client.search({ ...search, outputSchema });
  assert.equal(missing.status, "failed");
  assert.equal(missing.error.code, "INVALID_OUTPUT");
  reply = { ...reply, status: "completed", output, diagnostics: { detail: "audit" } };
  const result = await client.search({ ...search, outputSchema });
  assert.deepEqual(result, { status: "completed", output, sources });
  assert.ok(result.status === "completed");
  assert.notEqual(result.output, output);
  assert.notEqual(result.sources[0], sources[0]);
});
