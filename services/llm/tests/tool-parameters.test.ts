/** Strict-compatible tool schemas pass through unchanged; synthetic HTTP proves transport, not provider acceptance. */
import { createAuditScope, createClient } from "@lychee-tools/contract";
import type { LlmAuditEntry } from "../index.ts";
import { testAuditScope } from "./fixtures/audit-scope.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import test from "node:test";
import Ajv from "ajv";
import { type JsonValue, type ChatRequest } from "@lychee-tools/contract";
import { createLlmService, type JsonSchema, type LlmChatAuditEntry, type LlmResponseRecord } from "../index.ts";
import { chatToolsSha256 } from "../chat/tool-digest.ts";
import { textFormat } from "../pi/structured-output.ts";
import { fixtureToken, jsonResponse, mockLlmHttp, sse, type NativeRequest } from "./fixtures/http.ts";
import { chatEvents, chatRequest, textItem, toolItem, mockChatHttp, openChat, type ChatResponseAudit } from "./fixtures/chat.ts";

const object = (properties: Record<string, JsonSchema>): JsonSchema => ({ type: "object", properties,
  required: Object.keys(properties), additionalProperties: false });
const nested = object({ value: { anyOf: [object({ id: { type: "string" }, rows: { type: "array", items: {
  anyOf: [object({ title: { type: "string" } }), object({ title: { type: "string" }, ignored: { type: "boolean" } })],
} } }), { type: "array", items: object({ amount: { anyOf: [{ type: "number" }, { type: "null" }] } }) }] } });

// Not projectable: transport forwards this document without strict.
const unsupportedRich: JsonSchema = {
  type: "object", title: "Synthetic arguments", description: "Preserve annotations and constraints verbatim",
  $defs: { label: { type: "string", minLength: 2, maxLength: 8, pattern: "^(?=a)a(?!b)[a-z]+$" } },
  properties: {
    name: { $ref: "#/$defs/label", description: "Keep the local reference, not an expanded schema" },
    mode: { type: "string", enum: ["simple", "detailed"] },
    choice: { oneOf: [{ type: "string", minLength: 2 }, { type: "integer", minimum: 1, maximum: 5 }] },
    details: { type: "object", properties: {
      code: { type: "string", pattern: "(?<=a)b" }, safe: { type: "string", pattern: "(?<!a)b" },
    }, required: ["safe", "code"], additionalProperties: false },
    tags: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1, maxItems: 3, uniqueItems: true },
    bounded: { type: "number", allOf: [{ minimum: 2 }, { maximum: 10 }], multipleOf: 2, default: 4 },
    optional: { type: "string", minLength: 1, default: "fixture-default", description: "Omission must not insert this default" },
    note: { type: "string", maxLength: 8 },
  },
  // Intentionally unlike property order, at both root and nested depths.
  required: ["tags", "name", "choice", "details", "mode", "bounded"], additionalProperties: true,
  if: { properties: { mode: { const: "detailed" } }, required: ["mode"] },
  then: { properties: { note: { type: "string", minLength: 4 } }, required: ["note"] },
  else: { properties: { note: { type: "string", maxLength: 3 } } },
};
const rich = {
  type: "object", title: "Synthetic strict arguments", description: "Preserve supported annotations and constraints verbatim",
  $defs: { label: { type: "string", minLength: 2, maxLength: 8 } },
  properties: {
    name: { $ref: "#/$defs/label", description: "Keep the local reference, not an expanded schema" },
    mode: { type: "string", enum: ["simple", "detailed"] },
    kind: { type: "string", const: "inspect" },
    choice: { anyOf: [{ type: "string", minLength: 2 }, { type: "integer", minimum: 1, maximum: 5 }] },
    details: { type: "object", properties: { code: { type: "string", minLength: 2 }, safe: { type: "boolean" } },
      required: ["safe", "code"], additionalProperties: false },
    tags: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1, maxItems: 3 },
    bounded: { type: "number", minimum: 2, maximum: 10, multipleOf: 2 },
    score: { type: "number", exclusiveMinimum: 0, exclusiveMaximum: 1 },
    // Optional business data uses closed, fully required variants, never a partially required object.
    optionalBusiness: { anyOf: [object({}), object({ memo: { type: "string", minLength: 1 } }), object({ memo: { type: "null" } })] },
    note: { anyOf: [{ type: "string", maxLength: 8 }, { type: "null" }] },
  },
  // Intentionally unlike property order, at both root and nested depths.
  required: ["tags", "name", "choice", "details", "mode", "bounded", "note", "optionalBusiness", "kind", "score"], additionalProperties: false,
} satisfies JsonSchema;
const validArguments = { tags: ["one", "two"], name: "ac", choice: 3, details: { code: "ab", safe: false },
  mode: "simple", kind: "inspect", bounded: 4, score: 0.5, optionalBusiness: {}, note: null };
type ChatRequestAudit = Extract<LlmChatAuditEntry, {event:"chat.request"}>["payload"];
const request = (parameters: JsonSchema) => ({ ...chatRequest(), input: [{ role: "user" as const, content: "Synthetic tool declaration" }] as ChatRequest["input"],
  tools: [{ type: "function" as const, strict: true as const, name: "inspect", description: "Inspect synthetic object arguments",
    parameters: parameters as unknown as ChatRequest["tools"][number]["parameters"] }] });
const callItem = (args: JsonValue) => ({ ...toolItem(JSON.stringify(args)), name: "inspect" });

function nativeTool(body: NativeRequest, strict: true | undefined) {
  assert.equal(body.tools.length, 1);
  // The shared fixture types tools as unknown; this view is confined to assertions in this test.
  const tool = body.tools[0] as { type: string; name: string; description: string; parameters: JsonSchema; strict?: boolean };
  assert.equal(tool.type, "function"); assert.equal(tool.strict, strict);
  return tool;
}
function assertToolBody(body: NativeRequest, parameters: JsonSchema, strict = true) {
  const declaration = nativeTool(body, strict ? true : undefined);
  assert.deepEqual(declaration, { type: "function", name: "inspect", description: "Inspect synthetic object arguments", parameters, ...(strict ? { strict: true } : {}) });
  assert.equal(JSON.stringify(declaration.parameters), JSON.stringify(parameters), "including required array order and all annotations");
}

test("native transport preserves caller-prepared return hints in description without adding a result schema field", async t => {
  const parameters = object({});
  const description = 'Inspect synthetic input. 原文说明。\n\nSuccessful tool result type (result when status is completed):\n\n    { changed: boolean; note?: string; }\n\nFailed results use status failed and are independent of this success type.';
  const requests: ChatRequestAudit[] = [];
  const state = await mockChatHttp(t, body => {
    const sent = nativeTool(body, true);
    assert.deepEqual(sent, { type: "function", name: "inspect", description, parameters, strict: true });
    assert.deepEqual(Object.keys(sent).sort(), ["description", "name", "parameters", "strict", "type"]);
    return sse(...chatEvents([callItem({})]));
  });
  const client = await openChat(t, async (entry) => { const { event, payload: record } = entry;  if (event === "chat.request") { requests.push(record); } }, state.credentials);
  const input = request(parameters); input.tools[0].description = description;
  assert.equal((await client.chat(input)).status, "completed");
  assert.equal(state.calls, 1);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].toolsSha256, chatToolsSha256(input.tools));
  assert.equal(input.tools[0].description, description);
});

test("strict signed-zero enum is preserved on HTTP and the request hashes bind the transmitted values", async t => {
  const parameters = object({ signed: { type: "number", enum: [-0] } });
  const input = { ...request(parameters), instructions: "Signed zero: 🦊" };
  const audits: ChatRequestAudit[] = [];
  const wire = await mockChatHttp(t, () => sse(...chatEvents()));
  const client = await openChat(t, async ({ event, payload }) => { if (event === "chat.request") audits.push(payload); }, wire.credentials);
  assert.equal((await client.chat(input)).status, "completed");
  assert.equal(wire.calls, 1);
  const [sent] = wire.requests;
  assertToolBody(sent, parameters);
  const signed = nativeTool(sent, true).parameters.properties?.signed;
  assert(signed && typeof signed === "object" && Object.is(signed.enum?.[0], -0));
  assert.equal(audits[0].toolsSha256, chatToolsSha256(sent.tools));
  assert.equal(audits[0].toolsSha256, chatToolsSha256(input.tools));
  assert.notEqual(audits[0].toolsSha256, chatToolsSha256(JSON.parse(JSON.stringify(sent.tools))));
  assert.equal(audits[0].instructionsSha256, createHash("sha256").update(sent.instructions).digest("hex"));
});

test("native chat never compiles tool parameters across turns, clients or current-content changes, and forwards the current document", async t => {
  const parameters = structuredClone(rich), input = request(parameters);
  const args = { ...validArguments, bounded: "4", extra: true }, requests: ChatRequestAudit[] = [], records: ChatResponseAudit[] = [];
  let strict = true;
  const state = await mockChatHttp(t, body => {
    assertToolBody(body, parameters, strict);
    return sse(...chatEvents([{ ...toolItem(JSON.stringify(args), `fc_${state.calls}`, `call_${state.calls}`), name: "inspect" }]));
  });
  const compile = t.mock.method(Ajv.prototype, "compile"); // Call through: count real Ajv compilation, including any hidden transport use.
  const audit: (entry: LlmChatAuditEntry) => Promise<void> = async (entry) => {
    const { event, payload: record } = entry;
    if (event === "chat.request") {
      requests.push(record);
    }
    if (event === "chat.response") {
      records.push(record);
    }
  };
  const client = await openChat(t, audit, state.credentials);
  async function turn(active = client) {
    const before = state.calls, expected = structuredClone(args);
    const result = await active.chat(input);
    assert.ok(result.status === "completed", JSON.stringify(result));
    assert.equal(state.calls, before + 1);
    assert.deepEqual(structuredClone(result.output), [{ ...toolItem(JSON.stringify(expected), `fc_${state.calls}`, `call_${state.calls}`), name: "inspect" }]);
    assert.equal(records.at(-1)!.status, result.status);
    assert.equal(compile.mock.callCount(), 0, "chat must not compile declarations or validate argument business values with Ajv");
    assert.equal(requests.at(-1)!.toolsSha256, chatToolsSha256(state.requests.at(-1)!.tools));
    input.input = [...input.input, ...result.output,
      { type: "function_call_output", call_id: `call_${state.calls}`, output: JSON.stringify({ status: "failed", result: { name: "ValidationError", message: "Synthetic argument validation failure" } }) },
      { role: "user", content: "Continue with the saved history" }];
  }
  await turn();
  await turn();
  parameters.properties.mode.enum = ["changed"];
  parameters.description = "Changed current declaration";
  await turn();
  parameters.required.pop(); strict = false;
  await turn(await openChat(t, audit, state.credentials));
  assert.equal(state.calls, 4); assert.equal(requests.length, 4); assert.equal(records.length, 4);
});

test("native tool parameters preserve nested object/array anyOf without changing omission semantics", async t => {
  const before = structuredClone(nested);
  let args: JsonValue = {};
  const state = await mockChatHttp(t, body => { assertToolBody(body, before); return sse(...chatEvents([callItem(args)])); });
  const client = await openChat(t, undefined, state.credentials);
  const valid: JsonValue[] = [{ value: { id: "a", rows: [{ title: "kept" }, { title: "excluded", ignored: false }] } },
    { value: [{ amount: null }, { amount: 1 }] }];
  const invalid: JsonValue[] = [{}, { value: { id: "a", rows: [{ title: "bad", ignored: null }] } }, { value: [{ amount: 1, extra: true }] }];
  for (const value of valid) {
    args = value;
    const result = await client.chat(request(nested)); assert.ok(result.status === "completed");
    assert.deepEqual(structuredClone(result.output), [callItem(value)]);
  }
  for (const value of invalid) {
    args = value;
    const result = await client.chat(request(nested)); assert.ok(result.status === "completed");
    assert.deepEqual(structuredClone(result.output), [callItem(value)]);
  }
  assert.equal(state.calls, 5); assert.deepEqual(nested, before);
});

test("strict-compatible constraints, local $defs, order, null and closed omission variants reach native HTTP unchanged", async t => {
  const before = structuredClone(rich), requests: ChatRequestAudit[] = [];
  const check = new Ajv({ strict: true }).compile(rich);
  let args: JsonValue = validArguments;
  const state = await mockChatHttp(t, body => {
    assert.equal(requests.length, state.calls, "beforeRequest precedes each explicit HTTP call");
    assertToolBody(body, before); return sse(...chatEvents([callItem(args)]));
  });
  const client = await openChat(t, async (entry) => { const { event, payload: record } = entry;  if (event === "chat.request") { requests.push(record); } }, state.credentials);
  for (const value of [validArguments, { ...validArguments, mode: "detailed", note: "long", choice: "ok", optionalBusiness: { memo: "present" } },
    { ...validArguments, optionalBusiness: { memo: null } }]) {
    assert.equal(check(value), true, JSON.stringify(check.errors)); args = value;
    const result = await client.chat(request(rich)); assert.ok(result.status === "completed", JSON.stringify(result));
    assert.deepEqual(structuredClone(result.output), [callItem(value)]);
  }
  assert.equal(state.calls, 3);
  for (const record of requests) {
    assert.equal(record.toolsSha256, chatToolsSha256(request(before).tools));
  }
  assert.deepEqual(rich, before);
  assert.equal(Object.hasOwn(validArguments.optionalBusiness, "memo"), false, "omission remains omission, not null or a supplied value");
  assert.equal(validArguments.note, null, "explicit null remains null");
});

test("schema-mismatching native arguments complete unchanged with only usage and status in audit, without retries", async t => {
  const before = structuredClone(rich), check = new Ajv({ strict: true }).compile(rich);
  const { bounded: _bounded, ...missingRequired } = validArguments; void _bounded;
  const invalid: JsonValue[] = [missingRequired,
    { ...validArguments, bounded: "4" }, { ...validArguments, bounded: 12 }, { ...validArguments, bounded: 1 }, { ...validArguments, bounded: 3 },
    { ...validArguments, score: 0 }, { ...validArguments, score: 1 },
    { ...validArguments, choice: false }, { ...validArguments, choice: 6 }, { ...validArguments, choice: 1.5 }, { ...validArguments, choice: "a" },
    { ...validArguments, name: "a" }, { ...validArguments, name: "too-long-label" },
    { ...validArguments, details: { code: "a", safe: false } }, { ...validArguments, details: { code: "ab", safe: "false" } },
    { ...validArguments, details: { ...validArguments.details, extra: true } },
    { ...validArguments, tags: [""] }, { ...validArguments, tags: [] }, { ...validArguments, tags: ["a", "b", "c", "d"] },
    { ...validArguments, optionalBusiness: { memo: "" } }, { ...validArguments, optionalBusiness: { extra: true } },
    { ...validArguments, mode: "unknown" }, { ...validArguments, kind: "other" }, { ...validArguments, extra: true },
    { ...validArguments, note: "too long for note" },
  ];
  let args: JsonValue = {};
  const state = await mockChatHttp(t, body => { assertToolBody(body, before); return sse(...chatEvents([callItem(args)])); });
  const records: ChatResponseAudit[] = [];
  const client = await openChat(t, async (entry) => { const { event, payload: record } = entry;  if (event === "chat.response") { records.push(record); } }, state.credentials);
  for (const value of invalid) {
    const untouched = structuredClone(value);
    assert.equal(check(value), false, JSON.stringify(value)); args = value;
    const result = await client.chat(request(rich)); assert.ok(result.status === "completed", JSON.stringify(value));
    assert.deepEqual(structuredClone(result.output), [callItem(untouched)]);
    const record = records.at(-1)!;
    assert.equal(record.status, result.status);
    assert.deepEqual(Object.keys(record).sort(), ["callId", "elapsedMs", "status", "tokenUsage"]);
    assert.deepEqual(record.tokenUsage, { inputTokens: 17, outputTokens: 9, cacheReadTokens: 3, reasoningTokens: 4 });
    assert.ok(record.elapsedMs >= 0);
    assert.deepEqual(value, untouched); assert.equal(state.calls, records.length, "one HTTP and one audit per explicit call");
  }
  assert.equal(state.calls, invalid.length); assert.deepEqual(rich, before);
});

test("guarded recursive local declarations remain exact while nested argument mismatches pass through", async t => {
  const parameters = { type: "object", properties: { head: { $ref: "#/$defs/node" } }, required: ["head"], additionalProperties: false,
    $defs: { node: { type: "object", properties: { label: { type: "string", minLength: 1 },
      next: { anyOf: [{ $ref: "#/$defs/node" }, { type: "null" }] } }, required: ["next", "label"], additionalProperties: false } } } satisfies JsonSchema;
  const before = structuredClone(parameters);
  let args: JsonValue = { head: { label: "first", next: { label: "last", next: null } } };
  const state = await mockChatHttp(t, body => { assertToolBody(body, before); return sse(...chatEvents([callItem(args)])); });
  const client = await openChat(t, undefined, state.credentials);
  const valid = await client.chat(request(parameters)); assert.ok(valid.status === "completed");
  assert.deepEqual(structuredClone(valid.output), [callItem(args)]);
  const invalidNext: JsonValue[] = [{ label: "", next: null }, { label: "last", next: null, extra: true }, { label: "last" }];
  for (const next of invalidNext) {
    args = { head: { label: "first", next } };
    const result = await client.chat(request(parameters)); assert.ok(result.status === "completed");
    assert.deepEqual(structuredClone(result.output), [callItem(args)]);
  }
  assert.equal(state.calls, 4); assert.deepEqual(parameters, before);
});

test("outside-profile parameter JSON reaches Codex unchanged with strict omitted", async t => {
  const state = await mockChatHttp(t, body => {
    assertToolBody(body, unsupportedRich, false);
    return sse(...chatEvents([textItem("Synthetic response to opaque parameters")]));
  });
  const client = await openChat(t, undefined, state.credentials);
  assert.equal((await client.chat(request(unsupportedRich))).status, "completed");
  assert.equal(state.calls, 1);
});

test("one native request independently preserves, projects and falls back, and hashes actual declarations", async t => {
  const original = object({ item: { type: "object", properties: { label: { type: "string", pattern: "^A" }, optional: { type: "boolean" } },
    required: ["label"], additionalProperties: false } });
  const label = { type: "string", pattern: "^A" } as const;
  const projection = object({ item: { anyOf: [object({ label }), object({ label, optional: { type: "boolean" } })] } });
  const { type, name, description, parameters } = request(rich).tools[0];
  const base = { type, name, description, parameters };
  const input: ChatRequest = { ...chatRequest(), tools: [base,
    { ...base, name: "project", strict: false, parameters: original as unknown as ChatRequest["tools"][number]["parameters"] },
    { ...base, name: "fallback", strict: true, parameters: unsupportedRich as unknown as ChatRequest["tools"][number]["parameters"] }] };
  const before = structuredClone(input), requests: ChatRequestAudit[] = [];
  const wire = await mockChatHttp(t, () => sse(...chatEvents()));
  const client = await openChat(t, async ({ event, payload }) => { if (event === "chat.request") requests.push(payload); }, wire.credentials);
  try { assert.equal((await client.chat(input)).status, "completed"); } finally { await client[Symbol.asyncDispose](); }
  assert.deepEqual(input, before);
  assert.equal(wire.calls, 1);
  const sent = wire.requests[0].tools;
  assert.deepEqual(sent, [ { ...base, strict: true }, { ...base, name: "project", parameters: projection, strict: true },
    { ...base, name: "fallback", parameters: unsupportedRich } ]);
  assert.equal(requests[0].toolsSha256, chatToolsSha256(sent));
  assert.notEqual(requests[0].toolsSha256, chatToolsSha256(input.tools));
});

test("malformed native tool envelopes reject before auth, request audit or HTTP", async t => {
  const state = await mockChatHttp(t, () => assert.fail("invalid envelope must not send HTTP"));
  let requests = 0;
  t.mock.method(fs, "readFile", async () => assert.fail("must not initialize configuration or auth"));
  t.mock.method(fs, "open", async () => assert.fail("must not open credentials"));
  const client = await openChat(t, async ({ event }) => { if (event === "chat.request") requests++; }, state.credentials);
  const prepared = request(object({}));
  const [tool] = prepared.tools;
  for (const bad of [{ parameters: [] }, { parameters: "schema" }, { parameters: null }, { strict: "true" }, { name: "bad name" }]) {
    const result = await client.chat({ ...prepared, tools: [{ ...tool, ...bad } as never] });
    assert.ok(result.status === "failed"); assert.equal(result.error.code, "INVALID_REQUEST");
  }
  assert.equal(requests, 0); assert.equal(state.calls, 0);
});

test("generate/search reject an unsupported schema before authentication or HTTP", async t => {
  const unsupported = object({ value: { oneOf: [{ type: "string" }, { type: "null" }] } });
  assert.throws(() => textFormat(unsupported), { code: "UNSUPPORTED_SCHEMA" });
  const state = await mockLlmHttp(t, () => assert.fail("unsupported schemas must not send"));
  let reads = 0, opens = 0, before = 0;
  t.mock.method(fs, "readFile", async () => { reads++; assert.fail("must not initialize"); });
  t.mock.method(fs, "open", async () => { opens++; assert.fail("must not read credentials"); });
  await using scope = testAuditScope<LlmAuditEntry>(async ({ event }) => { if (event === "llm.request") { before++; } });
  await using client = await createClient({ service: createLlmService({ credentials: state.credentials, model: { id: "gpt-6-luna", thinking: "medium" }, timeoutMs: 300_000 }), scope, source: "llm" });
  for (const result of [await client.generate({ instructions: "Synthetic JSON", input: "fixture", outputSchema: unsupported }),
    await client.search({ query: "Synthetic search", outputSchema: unsupported })]) {
    assert.ok(result.status === "failed"); assert.equal(result.error.code, "UNSUPPORTED_SCHEMA");
  }
  assert.equal(reads, 0); assert.equal(opens, 0); assert.equal(before, 0); assert.equal(state.calls, 0);
});

test("generate and search send references, nested object unions and optional projection, while Ajv rejects weakened values", async t => {
  const outputSchema = { ...object({ result: { anyOf: [object({ value: { $ref: "#/$defs/value" }, date: { type: "string", format: "date" } }),
    { ...object({ uri: { type: "string", format: "uri" } }), required: [] }] } }),
    $defs: { value: { type: "string", pattern: "^(?=A)[A-Z]+$" } } } satisfies JsonSchema;
  const ref = { $ref: "#/$defs/value" };
  const expected = { ...object({ result: { anyOf: [object({ value: ref, date: { type: "string", format: "date" } }),
    { anyOf: [object({}), object({ uri: { type: "string" } })] }] } }), $defs: { value: { type: "string" } } };
  assert.deepEqual(textFormat(outputSchema).schema, expected);
  let value: JsonValue = {}, operation: "generate" | "search" = "generate";
  const original = structuredClone(outputSchema);
  const wire = await mockLlmHttp(t, body => {
    assert.deepEqual(body.text.format.schema, expected);
    assert.equal(body.text.format.strict, true);
    return operation === "generate" ? jsonResponse(value) : sse(...chatEvents([
      { type: "web_search_call", id: "ws_one", status: "completed", action: { type: "search", query: "synthetic", sources: [] } },
      textItem(JSON.stringify(value)),
    ]));
  });
  await using scope = createAuditScope({ record: async () => {} });
  await using client = await createClient({ service: createLlmService({ credentials: wire.credentials, model: { id: "gpt-6-luna", thinking: "medium" }, timeoutMs: 300_000 }), scope, source: "llm" });
  const good: JsonValue[] = [{ result: { value: "ABC", date: "2024-02-29" } }, { result: {} }, { result: { uri: "https://example.test" } }];
  const bad: JsonValue[] = [{ result: { value: "BCD", date: "2024-02-29" } }, { result: { uri: "not a URI" } }, { result: { value: "ABC", date: "2024-02-30" } }];
  for (const method of ["generate", "search"] as const) for (const sample of [...good, ...bad]) {
    value = sample; operation = method;
    const result = method === "generate" ? await client.generate({ instructions: "Synthetic JSON", input: "fixture", outputSchema })
      : await client.search({ query: "Synthetic search", outputSchema });
    if (good.includes(sample)) { assert.equal(result.status, "completed"); assert.deepEqual(result.output, sample); }
    else { assert.equal(result.status, "failed"); assert.equal(result.error.code, "INVALID_OUTPUT"); }
  }
  assert.equal(wire.calls, 12);
  assert.deepEqual(outputSchema, original);
});

test("generate/search still compile each outputSchema with Ajv and validate complete JSON via real client and synthetic HTTP", async t => {
  const outputSchema = object({ label: { type: "string", minLength: 2, maxLength: 4, enum: ["ok"] }, count: { type: "integer" } });
  const compile = t.mock.method(Ajv.prototype, "compile"); // Spy only: the original compiler and returned validator run.
  const valid = { label: "ok", count: 1 };
  const values: JsonValue[] = [valid, {}, { label: "ok", count: "1" }, { label: "ok", count: 1, extra: true },
    { label: "x", count: 1 }, { label: "too long", count: 1 }, { label: "no", count: 1 }];
  let args: JsonValue = {}, operation: "generate" | "search" = "generate";
  const state = await mockLlmHttp(t, body => {
    assert.deepEqual(body.text.format.schema, outputSchema); assert.equal(body.text.format.strict, true);
    return operation === "generate" ? jsonResponse(args) : sse(...chatEvents([
      { type: "web_search_call", id: "ws_one", status: "completed", action: { type: "search", query: "synthetic", sources: [] } },
      textItem(JSON.stringify(args)),
    ]));
  });
  const records: LlmResponseRecord[] = [];
  await using scope = testAuditScope<LlmAuditEntry>(async (entry) => { const { event, payload: record } = entry;  if (event === "llm.response") { records.push(record); } });
  await using client = await createClient({ service: createLlmService({ credentials: state.credentials, model: { id: "gpt-6-luna", thinking: "medium" }, timeoutMs: 300_000 }), scope, source: "llm" });
  for (const method of ["generate", "search"] as const) for (const value of values) {
    args = value; operation = method;
    const result = method === "generate" ? await client.generate({ instructions: "Synthetic JSON", input: "fixture", outputSchema })
      : await client.search({ query: "Synthetic search", outputSchema });
    assert.equal(compile.mock.callCount(), state.calls, "each explicit generate/search call actually compiles its output schema");
    const compiledSchema = compile.mock.calls.at(-1)!.arguments[0];
    assert.equal(Object.getPrototypeOf(compiledSchema), null);
    assert.deepEqual(structuredClone(compiledSchema), outputSchema);
    if (value === valid) {
      assert.ok(result.status === "completed"); assert.deepEqual(result.output, value);
    } else {
      assert.ok(result.status === "failed"); assert.equal(result.error.code, "INVALID_OUTPUT");
      assert.deepEqual(records.at(-1)!.candidate, value);
    }
    assert.equal(state.calls, records.length, "no automatic repair or retry");
  }
  assert.equal(state.calls, values.length * 2);
});

test("original and beforeRequest audit-clone mutations during a gate cannot alter the native declaration or arguments", async t => {
  let args: JsonValue = {};
  const state = await mockChatHttp(t, body => { assertToolBody(body, rich); return sse(...chatEvents([callItem(args)])); });
  for (const value of [validArguments, { ...validArguments, bounded: "4" }]) {
    const parameters = structuredClone(rich), input = request(parameters);
    let entered!: () => void, release!: () => void, audited!: ChatRequestAudit;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const client = await openChat(t, async (entry) => { const { event, payload: record } = entry;  if (event === "chat.request") { audited = record; entered(); await gate; } }, state.credentials);
    const pending = client.chat(input); await started;
    const calls = state.calls;
    assert.equal(audited.toolsSha256, chatToolsSha256(request(rich).tools));
    audited.toolsSha256 = "synthetic callback mutation";
    for (const schema of [parameters]) {
      // Discard every original constraint on both mutation targets; the admitted declaration must still be sent unchanged.
      for (const key of Object.keys(schema)) Reflect.deleteProperty(schema, key);
      Object.assign(schema, { type: "object", properties: {}, required: [], additionalProperties: true });
    }
    input.input = [{ role: "user", content: "Changed original during gate" }];
    assert.equal(state.calls, calls, "HTTP remains behind the audit gate");
    args = value; release();
    const result = await pending; assert.ok(result.status === "completed");
    assert.deepEqual(structuredClone(result.output), [callItem(value)]);
    assert.equal(state.calls, calls + 1);
    assert.equal(state.requests.at(-1)!.input[0].content, "Synthetic tool declaration");
  }
  assert.equal(state.calls, 2);
});

test("native 400 unsupported-schema rejection is TRANSPORT with one unchanged request per explicit call and no provider body in the audit", async t => {
  const detail = JSON.stringify({ error: { code: "invalid_function_parameters", param: "tools[0].parameters",
    message: `Synthetic provider rejects this schema: ${fixtureToken}` } });
  const order: string[] = [], records: ChatResponseAudit[] = [];
  const state = await mockChatHttp(t, body => {
    order.push("http"); assertToolBody(body, rich); return new Response(detail, { status: 400, headers: { "Content-Type": "application/json" } });
  });
  const client = await openChat(t, async (entry) => {
    const { event, payload: record } = entry;
    if (event === "chat.request") {
      order.push("before");
    }
    if (event === "chat.response") {
      records.push(record);
    }
  }, state.credentials);
  const generic = { status: "failed", error: { code: "TRANSPORT", message: "The model request failed; consult private diagnostics if available." } };
  for (let call = 1; call <= 2; call++) {
    const result = await client.chat(request(rich)); assert.deepEqual(result, generic);
    assert.equal(state.calls, call, "no implicit schema rewrite, fallback or retry");
    assert.equal(records.length, call); assert.equal(records[call - 1].status, generic.status);
    assert.deepEqual(Object.keys(records[call - 1]).sort(), ["callId", "elapsedMs", "error", "status"]);
  }
  assert.deepEqual(order, ["before", "http", "before", "http"]);
  assert.deepEqual(state.requests[0], state.requests[1], "an explicit repeat sends the same schema again");
  assert.equal(JSON.stringify(records).includes(fixtureToken), false);
  assert.doesNotMatch(JSON.stringify(records), /Synthetic provider rejects this schema|invalid_function_parameters/);
  assert.equal(JSON.stringify(generic).includes("invalid_function_parameters"), false);
});
