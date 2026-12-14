import { operation, fixtureAgent, sandboxTool } from "./operation-fixtures.ts";
import { renderCodeDeclarations } from "../../conversation/codemode/tool.ts";
import { captureOperationRegistry } from "../../conversation/operations.ts";
import { chatToolsSha256 } from "../fixtures/chat.ts";
import { type ConversationTool, send, isToolResult } from "./fixtures.ts";
/** Native result hints are declaration-only SDK views, never replacements for local validation. */
import assert from "node:assert/strict";
import test from "node:test";
import Ajv from "ajv";
import { schemaToType, type CodemodeJsonSchema } from "@earendil-works/pi-codemode";
import { Type } from "typebox";
import type { JSONSchema7 as JsonSchema } from "json-schema";
import { type ConversationToolResult } from "../../index.ts";
import { captureToolResult, captureTools, type CapturedTool } from "../../conversation/tools.ts";
import { code } from "../fixtures.ts";
import { jsonObject } from "../record-view.ts";
import { answer, conversationFixture, conversationRows, createConversationRunner, modelFixture, noArguments, requestTool, until } from "./fixtures.ts";

const heading = "Successful tool result type (the result field when status is completed):";
const tool = (resultSchema: JsonSchema, description = "  Authored tool description.\nKeep whitespace.  "): ConversationTool => ({
  name: "lookup", description, parameters: noArguments, resultSchema,
  execute: () => ({ status: "completed", result: null }),
});
const publicTool = (captured: CapturedTool): ConversationTool => ({
  name: captured.name, description: captured.description, parameters: captured.parameters,
  resultSchema: captured.resultSchema, execute: captured.execute,
});
const hintOf = (description: string) => description.split(heading + "\n\n")[1].split("\n\nResponses function_call_output")[0].split("\n").map(line => {
  assert.ok(line.startsWith("    ")); return line.slice(4);
}).join("\n");
const cases: [string, JsonSchema, string][] = [
  ["string", { type: "string" }, "string"],
  ["number", { type: "number" }, "number"],
  ["integer", { type: "integer" }, "number"],
  ["boolean", { type: "boolean" }, "boolean"],
  ["null", { type: "null" }, "null"],
  ["object and optional field", { type: "object", properties: { optional: { type: "integer" }, name: { type: "string" } }, required: ["name"], additionalProperties: false }, "{\n  name: string;\n  // @integer\n  optional?: number;\n}"],
  ["arrays", { type: "array", items: { type: "array", items: { type: "boolean" } } }, "Array<Array<boolean>>"],
  ["tuple", { type: "array", items: [{ type: "string" }, { type: "boolean" }], minItems: 2, maxItems: 2, additionalItems: false }, "[string, boolean]"],
  ["allOf", { allOf: [{ type: "object", properties: { id: { type: "string" } } }, { type: "object", additionalProperties: { type: "number" } }] }, "{ id?: string; } & { [key: string]: number; }"],
  ["structured const", { const: { nested: [true, false, null, "quote\"\\\n", 1] } }, JSON.stringify({ nested: [true, false, null, "quote\"\\\n", 1] })],
  ["escaped pointer", { $ref: "#/$defs/a~1b~0c", $defs: { "a/b~c": { type: "boolean" } } }, "boolean"],
  ["union", { anyOf: [{ type: "string" }, { type: "number" }] }, "string | number"],
  ["oneOf", { oneOf: [{ type: "string" }, { type: "integer" }] }, "string | number"],
  ["nullable", { type: ["string", "null"] }, "string | null"],
  ["const", { const: "literal`value" }, '"literal`value"'],
  ["enum", { enum: ["ready", "done", null] }, '"ready" | "done" | null'],
  ["local ref", { $ref: "#/$defs/row", $defs: { row: { type: "object", properties: { value: { type: "number" } }, required: ["value"], additionalProperties: false } } }, "{ value: number; }"],
  ["definitions ref", { type: "array", items: { $ref: "#/definitions/value" }, definitions: { value: { type: "boolean" } } }, "Array<boolean>"],
  ["property description", { type: "object", properties: { value: { type: "string", description: "Result explanation.\n```ts\n```" } }, required: ["value"], additionalProperties: false }, "{\n  // Result explanation.\n  // ```ts\n  // ```\n  value: string;\n}"],
  ["unknown", {}, "unknown"],
  ["unsupported structural keyword", { not: { type: "number" } }, "unknown"],
  ["recursive ref", { type: "object", properties: { next: { $ref: "#" } }, additionalProperties: false }, "{ next?: { next?: unknown; }; }"],
  ["type beyond the former Runner text ceiling", { const: "x".repeat(16_001) }, JSON.stringify("x".repeat(16_001))],
];
for (const [name, schema, expected] of cases) test(`native successful-result hint uses SDK semantics: ${name}`, () => {
  const source = tool(schema), captured = captureTools([source]), declaration = captured.declarations[0];
  assert.equal(captured.tools[0].description, source.description);
  assert.ok(declaration.description.startsWith(source.description + "\n\n"));
  assert.equal(hintOf(declaration.description), expected);
  assert.equal(hintOf(declaration.description), schemaToType(captured.tools[0].resultSchema as CodemodeJsonSchema));
  assert.match(declaration.description, /Responses function_call_output carries call_id separately and JSON/);
  assert.match(declaration.description, /Read review\.decision and review\.reason as saved human feedback for that call, not authorization for later calls/);
  assert.ok(declaration.description.includes("successful result schema applies only when status is completed; failed/skipped use independent evidence"));
  assert.match(declaration.description, /Nested CodeMode method Promise types still describe their raw return values, not this native wrapper/);
  assert.match(declaration.description, /follows the SDK renderer, not full validation: pattern, format/);
  assert.match(declaration.description, /SDK limitations may leave some schema structures or annotations unexpressed/);
  assert.deepEqual(Object.keys(declaration).sort(), ["description", "name", "parameters", "type"]);
  assert.equal(declaration.parameters, captured.tools[0].parameters);
});

test("CR and CRLF in result comments remain inside the indented hint without changing authored metadata", () => {
  const explanation = "First\r```ts\rNo fence escape\r\nLast";
  const schema: JsonSchema = { type: "object", properties: { flag: { type: "boolean", description: explanation } }, required: ["flag"], additionalProperties: false };
  const source = tool(schema, "Authored\rdescription");
  const captured = captureTools([source]);
  const hint = hintOf(captured.declarations[0].description);
  assert.equal(hint, schemaToType(schema as CodemodeJsonSchema).replace(/\r\n?|\n/g, "\n"));
  assert.ok(!hint.includes("\r"));
  assert.equal(captured.tools[0].description, source.description);
  assert.deepEqual(structuredClone(captured.tools[0].resultSchema), schema);
  assert.equal((schema.properties!.flag as JsonSchema).description, explanation);
});

test("TypeBox result annotations are captured before rendering", () => {
  const source = tool(Type.Object({ flag: Type.Boolean(), optional: Type.Optional(Type.String()) }, { additionalProperties: false }));
  const captured = captureTools([source]);
  assert.equal(hintOf(captured.declarations[0].description), "{ flag: boolean; optional?: string; }");
  assert.deepEqual(structuredClone(captured.tools[0].resultSchema), JSON.parse(JSON.stringify(source.resultSchema)));
});

test("metadata is frozen, caller mutations are isolated, and execution shares captured parameters with declarations", () => {
  const schema = { type: "object" as const, properties: { value: { type: "string" as "string" | "number", description: "Initial explanation" } }, required: ["value"], additionalProperties: false };
  const parameters = { type: "object" as const, properties: { id: { type: "string" as const } }, required: ["id"], additionalProperties: false as const };
  const source = { ...tool(schema), parameters }, input = [source], captured = captureTools(input);
  const declarationBefore = structuredClone(captured.declarations[0]), schemaBefore = structuredClone(captured.tools[0].resultSchema), execute = source.execute;
  source.description = "Changed"; source.name = "changed"; Object.assign(source, { execute: () => ({ status: "failed", result: "changed" }) });
  schema.properties.value.type = "number"; schema.properties.value.description = "Changed explanation"; schema.required.length = 0;
  parameters.properties.id.type = "number" as "string"; parameters.required.length = 0; input.length = 0;
  assert.deepEqual(structuredClone(captured.declarations[0]), declarationBefore);
  assert.deepEqual(structuredClone(captured.tools[0].resultSchema), schemaBefore);
  assert.equal(captured.tools[0].execute, execute);
  assert.equal(captured.tools[0].validateArguments({ id: "initial" }), true);
  assert.equal(captured.tools[0].validateArguments({ id: 1 }), false);
  assert.equal(captured.tools[0].validateResult({ value: "initial" }), true);
  assert.equal(captured.tools[0].validateResult({ value: 1 }), false);
  assert.equal(captured.declarations[0].parameters, captured.tools[0].parameters);
  for (const value of [captured, captured.tools, captured.declarations, captured.tools[0], captured.declarations[0],
    captured.tools[0].parameters, captured.tools[0].parameters.properties, captured.tools[0].parameters.properties?.id,
    captured.tools[0].resultSchema, captured.tools[0].resultSchema.properties, captured.tools[0].resultSchema.properties?.value,
    captured.tools[0].resultSchema.required]) assert.ok(Object.isFrozen(value));
  assert.throws(() => { captured.declarations[0].description = "Mutate"; }, TypeError);
});

test("repeated public-tool capture never appends to execution metadata or strips authored heading text", () => {
  const source = tool({ type: "number" }, `Authored: ${heading}\n\n    do not strip this text`);
  const first = captureTools([source]);
  let next = source;
  for (let i = 0; i < 4; i++) {
    const captured = captureTools([next]);
    assert.equal(captured.tools[0].description, source.description);
    assert.equal(captured.declarations[0].description, first.declarations[0].description);
    assert.equal(captured.declarations[0].description.split(heading).length - 1, 2, "authored label remains intact plus one generated label");
    next = publicTool(captured.tools[0]);
  }
});

test("result getters, proxies, toJSON and invalid data are rejected before Ajv compilation or callbacks", t => {
  let callbacks = 0, compilations = 0, executions = 0;
  const trap = () => { callbacks++; throw new Error("must not run"); };
  t.mock.method(Ajv.prototype, "compile", () => { compilations++; throw new Error("must not compile unsafe input"); });
  const getter = Object.defineProperty({}, "type", { enumerable: true, get: trap });
  for (const resultSchema of [getter, new Proxy({ type: "string" }, { get: trap, ownKeys: trap, getPrototypeOf: trap }),
    { type: "object", properties: { value: getter } }, { toJSON: trap }, { description: "\ud800" },
    { type: "string", const: Infinity }, { type: "string", description: "x".repeat(1_000_000) }]) {
    assert.throws(() => captureTools([{ ...tool(resultSchema as JsonSchema), execute() { executions++; return { status: "completed", result: null }; } }]), code("INVALID_ARGUMENT"));
  }
  const registration = tool({ type: "string" });
  for (const input of [[Object.defineProperty({ ...registration }, "resultSchema", { enumerable: true, get: trap })],
    [new Proxy(registration, { get: trap, ownKeys: trap, getPrototypeOf: trap })],
    new Proxy([registration], { get: trap, ownKeys: trap, getPrototypeOf: trap })]) {
    assert.throws(() => captureTools(input), code("INVALID_ARGUMENT"));
  }
  assert.equal(callbacks, 0); assert.equal(compilations, 0); assert.equal(executions, 0);
});

test("both schemas are safely captured before compilation and SDK rendering ignores later caller mutation", t => {
  const resultSchema = { type: "object" as const, properties: { value: { type: "string" as const, description: "Original" } }, required: ["value"], additionalProperties: false };
  const source = tool(resultSchema), originalCompile = Ajv.prototype.compile;
  let compilations = 0, callbacks = 0;
  t.mock.method(Ajv.prototype, "compile", function (this: Ajv, schema: JsonSchema) {
    compilations++;
    assert.notEqual(schema, source.parameters); assert.notEqual(schema, source.resultSchema);
    Object.defineProperty(resultSchema.properties.value, "description", { enumerable: true, configurable: true, get() { callbacks++; throw new Error("late getter"); } });
    return Reflect.apply(originalCompile, this, [schema]);
  });
  const captured = captureTools([source]);
  assert.equal(compilations, 2); assert.equal(callbacks, 0);
  assert.match(captured.declarations[0].description, /\/\/ Original/);
  assert.equal(captured.tools[0].validateResult({ value: "ok" }), true);
});

test("invalid full result schemas still reject at construction instead of becoming unknown hints", () => {
  for (const resultSchema of [{ type: "invalid" }, { type: "string", format: "unregistered" }, { $ref: "#/$defs/missing" },
    { $ref: "https://example.invalid/schema" }, { $async: true }, { type: "string", description: 1 }]) {
    assert.throws(() => captureTools([tool(resultSchema as JsonSchema)]), code("INVALID_ARGUMENT"));
  }
});

test("bounded schemas beyond the former depth/node/text ceilings render fully through the SDK", () => {
  let nested: JsonSchema = { type: "string" };
  for (let i = 0; i < 40; i++) nested = { type: "array", items: nested };
  let pointed: JsonSchema = { type: "string" };
  for (let i = 0; i < 17; i++) pointed = { $defs: { d: pointed } };
  pointed = { ...pointed, $ref: "#" + "/$defs/d".repeat(17) };
  const schemas: JsonSchema[] = [nested, pointed,
    { anyOf: Array.from({ length: 1025 }, () => ({ type: "string" })) },
    { type: "object", properties: { value: { type: "string", description: "Field purpose. ".repeat(1500) } }, additionalProperties: false }];
  for (const schema of schemas) {
    const expected = schemaToType(schema as CodemodeJsonSchema);
    const captured = captureTools([tool(schema)]);
    assert.equal(hintOf(captured.declarations[0].description), expected);
    assert.notEqual(expected, "unknown");
    assert.deepEqual(structuredClone(captured.tools[0].resultSchema), schema);
  }
});

test("SDK reference expansion limits remain SDK-local instead of making the whole result unknown", () => {
  const schema: JsonSchema = { type: "object", properties: Object.fromEntries(Array.from({ length: 33 }, (_, i) =>
    [`p${String(i).padStart(2, "0")}`, { $ref: "#/$defs/value" }])), additionalProperties: false, $defs: { value: { type: "string" } } };
  const captured = captureTools([tool(schema)]), hint = hintOf(captured.declarations[0].description);
  assert.equal(hint, schemaToType(schema as CodemodeJsonSchema));
  assert.match(hint, /p00\?: string/); assert.match(hint, /p32\?: unknown/);
  assert.notEqual(hint, "unknown");
  assert.equal(captured.tools[0].validateResult({ p32: 1 }), false);
});

test("SDK constraint tags are informative declarations and keep local validation authoritative", () => {
  const label = { anyOf: [{ type: "string" as const, minLength: 2 }, { type: "null" as const }], deprecated: true };
  const schema: JsonSchema = { type: "object", properties: { count: { type: "integer", minimum: 1, maximum: 5, default: 2 },
    label }, required: ["count", "label"], additionalProperties: false };
  const captured = captureTools([tool(schema)]), hint = hintOf(captured.declarations[0].description);
  assert.equal(hint, schemaToType(schema as CodemodeJsonSchema));
  assert.match(hint, /@integer @minimum 1 @maximum 5 @default 2/);
  assert.match(hint, /@minLength 2 @deprecated/);
  assert.equal(captured.tools[0].validateResult({ count: 0, label: "a" }), false);
  assert.equal(captured.tools[0].validateResult({ count: 2, label: null }), true);
});

test("SDK tag omission does not discard the result structure or weaken execution validation", async t => {
  const schema: JsonSchema = { type: "object", properties: { value: { type: "string", default: "x".repeat(2000) } }, required: ["value"], additionalProperties: false };
  const native = captureTools([tool(schema)]), expected = schemaToType(schema as CodemodeJsonSchema);
  assert.equal(hintOf(native.declarations[0].description), expected);
  assert.equal(expected, "{ value: string; }");
  assert.deepEqual(structuredClone(native.tools[0].resultSchema), schema);
  assert.equal(native.tools[0].validateResult({ value: "real result" }), true);
  assert.equal(native.tools[0].validateResult({ value: 1 }), false);
  const services = { data: { description: "Read a synthetic raw object", operations: { lookup: operation("read", "Lookup", noArguments, schema) },
    async createClient() { return { lookup() { return { value: "real result" }; }, async [Symbol.asyncDispose]() {} }; },
  } };

  const model = modelFixture(t), f = await conversationFixture(t, { agent: fixtureAgent(["data"]), configureServices: () => services });
  model.reply = () => model.calls.length === 1 ? { status: "completed", output: [{ type: "tool.request", callId: "sdk-hint", data: { name: "query", arguments: { title: "Read data and check result structure", code: "return await data.lookup({});" } } }] } : answer();
  const { runId } = await send(f.runner, { text: "Synthetic SDK declaration" });
  const view = await until(f.runner, runId, v => v.status === "idle");
  const result = view.messages.find(isToolResult);
  assert.equal(result?.type, "tool.response");
  if (result?.type === "tool.response") assert.deepEqual({status:result.status,result:result.result}, { status: "completed", result: { value: { value: "real result" }, output: [] } });
});

test("bounded numeric literal types longer than 16000 remain complete and locally validated", () => {
  const value = -0.0000010000000000000002, schema: JsonSchema = { const: Array(639).fill(value) };
  const expected = schemaToType(schema as CodemodeJsonSchema);
  assert.equal(expected.length, 16_615);
  const captured = captureTools([tool(schema)]);
  assert.equal(hintOf(captured.declarations[0].description), expected);
  assert.deepEqual(structuredClone(captured.tools[0].resultSchema), schema);
  assert.equal(captured.tools[0].validateResult(schema.const), true);
  assert.equal(captured.tools[0].validateResult([]), false);
});

test("boolean true/false sub-schemas and failed payloads keep their original validation semantics", () => {
  const schema: JsonSchema = { type: "object", properties: { allowed: true, blocked: false }, additionalProperties: false };
  const captured = captureTools([tool(schema)]);
  assert.equal(hintOf(captured.declarations[0].description), "{ allowed?: unknown; blocked?: never; }");
  assert.equal(captured.tools[0].validateResult({ allowed: [true, false, null] }), true);
  assert.equal(captured.tools[0].validateResult({ blocked: null }), false);
  assert.deepEqual(structuredClone(captureToolResult({ status: "failed", result: { blocked: null } }, captured.tools[0])), { status: "failed", result: { blocked: null } });
});
test("constructing a Runner rejects a native tool with a non-object parameter root", async t => {
  const source = tool({ type: "string" }), { options } = await conversationFixture(t);
  for (const type of ["string", "array", "number", "null"] as const) {
    assert.throws(() => createConversationRunner({ ...options, tools: [{ ...source, parameters: { type } }] }), code("INVALID_ARGUMENT"));
  }
  assert.doesNotThrow(() => createConversationRunner({ ...options, tools: [source] }));
});

test("result schema capture keeps its independent inclusive 1000000 UTF-8 JSON-byte budget", () => {
  const overhead = Buffer.byteLength(JSON.stringify({ type: "number", description: "" })), remaining = 1_000_000 - overhead;
  const description = "界".repeat(Math.floor(remaining / 3)) + "x".repeat(remaining % 3);
  const schema: JsonSchema = { type: "number", description };
  assert.equal(Buffer.byteLength(JSON.stringify(schema)), 1_000_000);
  const captured = captureTools([tool(schema)]);
  assert.equal(captured.tools[0].resultSchema.description, description);
  assert.equal(hintOf(captured.declarations[0].description), "number", "SDK does not copy root descriptions into the structural type");
  assert.throws(() => captureTools([tool({ ...schema, description: description + "x" })]), code("INVALID_ARGUMENT"));
});

test("hints do not weaken full successful-result validation and failed payloads remain independent JSON", () => {
  const resultSchema: JsonSchema = { type: "object", properties: {
    date: { type: "string", format: "date" }, label: { type: "string", pattern: "^[A-Z]+$" },
    values: { type: "array", items: { type: "integer" }, uniqueItems: true, minItems: 1 },
    choice: { oneOf: [{ type: "string", minLength: 2 }, { type: "integer", minimum: 2 }] },
  }, required: ["date", "label", "values", "choice"], additionalProperties: false };
  const captured = captureTools([tool(resultSchema)]).tools[0];
  const valid = { date: "2026-01-01", label: "OK", values: [1, 2], choice: "ok" };
  const completed: ConversationToolResult = { status: "completed", result: valid };
  assert.deepEqual(structuredClone(captureToolResult(completed, captured)), completed);
  for (const result of [{ ...valid, date: "2026-02-30" }, { ...valid, label: "lower" }, { ...valid, values: [1, 1] },
    { ...valid, values: [] }, { ...valid, choice: 1 }, { ...valid, extra: true }, { label: "OK" }, "wrong"]) {
    assert.throws(() => captureToolResult({ status: "completed", result }, captured), code("INVALID_ARGUMENT"));
  }
  for (const result of [null, false, 0, "business failure", [], { unrelated: ["JSON", 1], status: "completed" }]) {
    const failed = { status: "failed", result };
    assert.deepEqual(structuredClone(captureToolResult(failed, captured)), failed);
  }
  for (const result of [undefined, new Date(), NaN, { bad: "\ud800" }]) assert.throws(() => captureToolResult({ status: "failed", result }, captured), code("INVALID_ARGUMENT"));
  assert.throws(() => captureToolResult({ ...completed, extra: true }, captured), code("INVALID_ARGUMENT"));
});

test("a business result.status never determines the native wrapper status", () => {
  const captured = captureTools([tool({ type: "object", properties: { status: { const: "failed" } }, required: ["status"], additionalProperties: false })]);
  const completed = { status: "completed", result: { status: "failed" } };
  assert.deepEqual(structuredClone(captureToolResult(completed, captured.tools[0])), completed);
  const failed = { status: "failed", result: { status: "completed" } };
  assert.deepEqual(structuredClone(captureToolResult(failed, captured.tools[0])), failed);
  assert.equal(hintOf(captured.declarations[0].description), '{ status: "failed"; }');
});

test("actual model declarations, host audit and persisted audit agree after configuration mutation", async t => {
  const model = modelFixture(t), source = tool({ type: "string" });
  Object.assign(source, { execute: () => ({ status: "failed", result: { reason: "Synthetic independent failed JSON", status: "completed" } }) });
  const expected = structuredClone(captureTools([source]).declarations), f = await conversationFixture(t, { tools: [source] });
  source.description = "Changed later"; source.resultSchema = { type: "number" }; source.parameters = { ...noArguments, properties: { changed: { type: "string" } }, required: ["changed"] };
  model.reply = () => model.calls.length === 1 ? requestTool() : answer();
  const { runId } = await send(f.runner, { text: "A" });
  const view = await until(f.runner, runId, v => v.status === "idle" && v.messages.at(-1)?.type === "turn.assistant");
  assert.equal(model.calls.length, 2);
  const records = model.chatRecords.filter(row=>row.event==="chat.request");
  const rows = await conversationRows(f.recordDirectory, runId), requests = rows.flatMap(row =>
    row.type === "service.audit" && row.service === "chat" && row.event === "chat.request" ? [jsonObject(row.payload)] : []);
  assert.equal(requests.length,2);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(model.calls[i].native.tools, expected);
    assert.equal(records[i].payload.toolsSha256,chatToolsSha256(expected));
    assert.deepEqual(requests[i], records[i].payload);
    assert(!Object.hasOwn(requests[i], "tools"));
  }
  const response = view.messages.find(isToolResult);
  assert.equal(response?.type, "tool.response");
  if (response?.type === "tool.response") assert.deepEqual({status:response.status,result:response.result}, { status: "failed", result: { reason: "Synthetic independent failed JSON", status: "completed" } });
  const output = model.calls[1].native.input.find(item => item.type === "function_call_output" && item.call_id === "tool-one");
  assert(output?.type === "function_call_output" && typeof output.output === "string");
  assert.deepEqual(JSON.parse(output.output), { status: "failed", result: { reason: "Synthetic independent failed JSON", status: "completed" } });
});

test("CodeTool nested raw-return declarations and outer completed payload hints are separate, with no double append", async t => {
  let binds = 0, executions = 0;
  const services = { data: { description: "Read a synthetic business object without an execution envelope.", operations: {
    lookup: operation("read", "Return a raw business object", noArguments, { type: "object", properties: { status: { const: "raw" }, count: { type: "integer" } }, required: ["status", "count"], additionalProperties: false }),
  }, async createClient() { binds++; return { lookup() { executions++; return { status: "raw", count: 7 }; }, async [Symbol.asyncDispose]() {} }; } } };
  const agent = fixtureAgent(["data"], { description: "Authored JSON query" });
  const query = sandboxTool(services, agent);
  const rendered = renderCodeDeclarations(captureOperationRegistry(services, agent).agent!);
  assert.equal(binds, 0); assert.equal(executions, 0);
  assert.ok(!query.description.includes(heading), "internal capture must not enrich returned execution tool");
  assert.ok(rendered.includes('lookup(args: {}): Promise<{\n  // @integer\n  count: number;\n  status: "raw";\n}>;'));
  const first = captureTools([query]);
  assert.equal(first.tools[0].description, query.description);
  assert.equal(first.declarations[0].description.split(heading).length - 1, 1);
  assert.equal(hintOf(first.declarations[0].description), "{ output: Array<string>; value: unknown; }");
  assert.equal(captureTools([publicTool(first.tools[0])]).declarations[0].description, first.declarations[0].description);
  const model = modelFixture(t), f = await conversationFixture(t, { agent, configureServices: () => services });
  model.reply = () => model.calls.length === 1 ? { status: "completed", output: [{ type: "tool.request", callId: "query-one", data: { name: "query", arguments: { title: "Read data and check result hint", code: "return await data.lookup({});" } } }] } : answer();
  const { runId } = await send(f.runner, { text: "A" });
  const view = await until(f.runner, runId, v => v.status === "idle" && v.messages.at(-1)?.type === "turn.assistant");
  assert.equal(binds, 1); assert.equal(executions, 1);
  for (const call of model.calls) assert.deepEqual(call.native.tools.filter(tool => tool.name === "query"), structuredClone(first.declarations));
  const result = view.messages.find(isToolResult);
  assert.equal(result?.type, "tool.response");
  if (result?.type === "tool.response") assert.deepEqual({status:result.status,result:result.result}, { status: "completed", result: { value: { status: "raw", count: 7 }, output: [] } });
  const rows = await conversationRows(f.recordDirectory, runId);
  const hashes = rows.flatMap(row => row.type === "service.audit" && row.service === "chat" && row.event === "chat.request"
    ? [jsonObject(row.payload).toolsSha256] : []);
  const expectedHash = chatToolsSha256(model.calls[0].native.tools);
  assert.deepEqual(hashes, [expectedHash, expectedHash]);
});
