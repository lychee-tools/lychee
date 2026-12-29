import { parametersFixture } from "./operation-fixtures.ts";
import type { JSONSchema7 as ParametersSchema } from "json-schema";
import { sandboxTool } from "./operation-fixtures.ts";
import { createConversationReader } from "../../index.ts";
import { capturedFixtureTools, send, submitDecision, answer, conversationFixture, modelFixture, until } from "./fixtures.ts";
/** Native tools and nested methods compile business schemas after safe capture. */
import assert from "node:assert/strict";
import test from "node:test";
import Ajv from "ajv";
import { Type } from "typebox";
import type { JsonSchemaObject } from "@lychee-tools/contract";

import { captureOperationRegistry } from "../../conversation/operations.ts";
import { captureTools } from "../../conversation/tools.ts";
import { code } from "../fixtures.ts";
import type { JSONSchema7 } from "json-schema";
import { noArguments } from "./fixtures.ts";

const writeService = (parameters: unknown, resultSchema: unknown = {}) => ({
  description: "Synthetic writer", audits: {}, async clientFactory() { throw new Error("no construction-time IO"); },
  operations: { save: { description: "Save prepared value", kind: "write" as const, inputSchema: parameters as JsonSchemaObject, outputSchema: resultSchema as JsonSchemaObject } },
});
const captureWriter = (parameters: unknown, resultSchema?: unknown) => capturedFixtureTools({ archive: writeService(parameters, resultSchema) });
function operationCapture(parameters: unknown, resultSchema: unknown = {}, clientFactory = async () => { throw new Error("must not create a client during capture"); }) {
  return captureOperationRegistry({ source: { description: "Synthetic operation", audits: {}, operations: { read: {
    description: "Read", kind: "read", inputSchema: parameters, outputSchema: resultSchema,
  } }, clientFactory } }).operationSources.source.methods[0];
}
const root = (property: unknown) => ({ type: "object", properties: { value: property }, required: ["value"], additionalProperties: false });

test("outside-profile business schemas register unchanged; malformed schemas still fail closed", () => {
  for (const parameters of [{ type: "object" }, { type: "object", patternProperties: { "^[a-z]+$": { type: "string" } }, additionalProperties: false },
    root({ oneOf: [{ type: "string" }, { type: "integer" }] })]) {
    const { declarations: [declaration] } = captureWriter(parameters);
    assert.deepEqual(structuredClone(declaration.parameters), parameters);
    assert.equal(declaration.strict, undefined);
    assert.deepEqual(structuredClone(operationCapture(parameters).parameters), parameters);
  }
  for (const invalid of [true, [], { ...noArguments, $async: true }, root({ $ref: "https://example.invalid/schema" }),
    root({ $ref: "#/$defs/missing" }), JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"}}}')]) {
    assert.throws(() => captureWriter(invalid), code("INVALID_ARGUMENT"));
    assert.throws(() => operationCapture(invalid), code("INVALID_ARGUMENT"));
  }
});

test("derived writes publish and validate the original business schema", () => {
  const authored = root({ type: "string", format: "email", pattern: "@" });
  const { tools: [write], declarations } = captureWriter(authored);
  assert.equal(declarations[0].parameters, write.parameters);
  assert.equal(declarations[0].strict, undefined);
  assert.deepEqual(structuredClone(write.parameters), authored);
  assert.equal(write.validateArguments({ value: "not an email" }), false);
  assert.equal(write.validateArguments({ value: "example@example.test" }), true);
  assert.throws(() => captureWriter(root({ type: "string", pattern: "[" })), code("INVALID_ARGUMENT"));
});

test("safe parameter capture rejects proxies and getters at every registration without invoking callbacks", () => {
  let callbacks = 0;
  const trap = () => { callbacks++; throw new Error("must not run"); };
  const getter = Object.defineProperty({}, "type", { enumerable: true, get: trap });
  for (const parameters of [new Proxy(noArguments, { ownKeys: trap, get: trap, getPrototypeOf: trap }), getter,
    root(new Proxy({ type: "string" }, { ownKeys: trap })), root(getter),
    { ...noArguments, $defs: { hidden: new Proxy({}, { ownKeys: trap }) } }]) {
    assert.throws(() => captureWriter(parameters), code("INVALID_ARGUMENT"));
    assert.throws(() => operationCapture(parameters), code("INVALID_ARGUMENT"));
  }
  assert.equal(callbacks, 0);
});

test("supported parameters whose local compilation throws fail registration before bindings or execution", t => {
  let binds = 0;
  t.mock.method(Ajv.prototype, "compile", () => { throw new Error("synthetic compiler failure"); });
  assert.throws(() => operationCapture(noArguments, {}, async () => { binds++; throw new Error("must not run"); }), code("INVALID_ARGUMENT"));
  assert.equal(binds, 0);
});

test("nested unions, primitives, arrays, enums, const and local refs preserve exact declarations and input shapes", () => {
  const parameters = parametersFixture({ type: "object", properties: {
    choice: { anyOf: [{ type: "string", enum: ["a", "b"] }, { type: "null" }] },
    rows: { type: "array", minItems: 1, maxItems: 2, items: { $ref: "#/$defs/row" } },
  }, required: ["choice", "rows"], additionalProperties: false, $defs: {
    row: { type: "object", properties: {
      kind: { type: "string", const: "row" }, flag: { type: "boolean" },
      count: { type: "integer", minimum: 0 }, amount: { type: "number", maximum: 10 },
    }, required: ["kind", "flag", "count", "amount"], additionalProperties: false },
  } });
  const capturedTool = captureWriter(parameters), capturedMethod = operationCapture(parameters);
  for (const captured of [capturedTool.tools[0], capturedMethod]) {
    assert.deepEqual(structuredClone(captured.parameters), parameters);
    assert.notEqual(captured.parameters, parameters);
    assert.ok(Object.isFrozen(captured.parameters));
    assert.ok(Object.isFrozen(captured.parameters.properties!.rows));
    const input = { choice: null, rows: [{ kind: "row", flag: false, count: 0, amount: 1.5 }] }, before = structuredClone(input);
    assert.equal(captured.validateArguments(input), true); assert.deepEqual(input, before);
    for (const invalid of [{ rows: input.rows }, { ...input, choice: "c" }, { ...input, extra: true },
      { ...input, rows: [{ kind: "row", count: 0, amount: 1.5 }] }, { ...input, rows: [] }]) {
      const snapshot = structuredClone(invalid);
      assert.equal(captured.validateArguments(invalid), false); assert.deepEqual(invalid, snapshot);
    }
  }
  assert.equal(capturedTool.declarations[0].parameters, capturedTool.tools[0].parameters);
  assert.deepEqual(structuredClone(capturedTool.declarations[0].parameters), parameters);
});

test("nested anyOf omission choices remain exact without optional-to-null rewriting", () => {
  const parameters = parametersFixture({ type: "object", properties: { value: { anyOf: [noArguments, {
    type: "object", properties: { n: { type: "integer" } }, required: ["n"], additionalProperties: false,
  }] } }, required: ["value"], additionalProperties: false });
  for (const captured of [captureWriter(parameters).tools[0], operationCapture(parameters)]) {
    assert.deepEqual(structuredClone(captured.parameters), parameters);
    const omitted = { value: {} }, present = { value: { n: 1 } };
    assert.equal(captured.validateArguments(omitted), true); assert.deepEqual(omitted, { value: {} });
    assert.equal(captured.validateArguments(present), true); assert.deepEqual(present, { value: { n: 1 } });
    assert.equal(captured.validateArguments({ value: { n: null } }), false);
    assert.equal(captured.validateArguments({}), false);
  }
});

test("TypeBox construction annotations remain safe while results retain full domain keywords", () => {
  const parameters = parametersFixture(Type.Object({ id: Type.String({ minLength: 1 }) }, { additionalProperties: false }));
  const resultSchema: JSONSchema7 = { type: "object", properties: {
    date: { type: "string", format: "date" }, code: { type: "string", pattern: "^[A-Z]+$" },
    values: { type: "array", items: { type: "integer" }, uniqueItems: true },
    variant: { oneOf: [{ type: "string" }, { type: "integer" }] },
  }, required: ["date", "code", "values", "variant"], additionalProperties: false };
  for (const captured of [captureWriter(parameters, resultSchema).tools[0], operationCapture(parameters, resultSchema)]) {
    assert.deepEqual(structuredClone(captured.parameters), JSON.parse(JSON.stringify(parameters)));
    assert.deepEqual(structuredClone(captured.resultSchema), resultSchema);
    assert.equal(captured.validateResult({ date: "2026-01-01", code: "OK", values: [1, 2], variant: "x" }), true);
    assert.equal(captured.validateResult({ date: "invalid", code: "lower", values: [1, 1], variant: null }), false);
  }
});

test("live calls reuse registration validators, with zero historical compilation or value checks", async t => {
  const model = modelFixture(t), compile = Ajv.prototype.compile;
  let compilations = 0, checks = 0, argumentChecks = 0, resultChecks = 0, executions = 0;
  t.mock.method(Ajv.prototype, "compile", function(this: Ajv, schema: Parameters<typeof compile>[0]) {
    compilations++;
    const validate = Reflect.apply(compile, this, [schema]);
    return new Proxy(validate, { apply(target, receiver, args) {
      checks++;
      if (typeof schema === "object" && schema !== null && "description" in schema) {
        if (schema.description === "argument counter") argumentChecks++;
        if (schema.description === "result counter") resultChecks++;
      }
      return Reflect.apply(target, receiver, args);
    } });
  });
  const parameters = { ...noArguments, description: "argument counter" };
  const f = await conversationFixture(t, { configureServices: () => ({}), fixtureOperations: [{ name: "save", description: "Save", parameters,
    resultSchema: { type: "boolean", description: "result counter" }, kind: "write", invoke() { executions++; return true; } }] });
  assert.equal(compilations, 6, "operation, model tool and Chat audit validators compile only at registration");
  model.reply = () => model.calls.length === 1 ? { status: "completed", output: [
    { type: "tool.request", callId: "invalid", data: { name: "fixture_save", arguments: { extra: true } } },
    { type: "tool.request", callId: "valid-full", data: { name: "fixture_save", arguments: {} } },
  ] } : answer();
  const { runId } = await send(f.runner, { text: "Synthetic once-only validation" });
  await until(f.runner, runId, v => v.messages.some(m => m.type === "tool.response" && m.callId === "invalid"));
  assert.equal(argumentChecks, 2); assert.equal(compilations, 6); assert.equal(executions, 0);
  await submitDecision(f.runner, runId, { callIds: ["valid-full"], decision: "approve" });
  await until(f.runner, runId, v => v.status === "idle");
  assert.equal(executions, 1); assert.equal(argumentChecks, 3); assert.equal(resultChecks, 2); assert.equal(compilations, 6);
  const checksBeforeReplay = checks;
  const reader = createConversationReader({ recordDirectory: f.recordDirectory });
  const handle = await reader.getConversation({ conversationId: runId }); assert.ok(handle);
  const controller = new AbortController();
  try { for await (const row of handle.subscribeRecords({ signal: controller.signal })) if ((row.type === "turn.end" && row.status === "completed")) break; }
  finally { controller.abort(); }
  assert.equal(checks, checksBeforeReplay); assert.equal(compilations, 6);
});

test("every Code Tool requires title/code, while title length and emptiness remain generation guidance", () => {
  const query = sandboxTool();
  assert.equal(query.parameters.additionalProperties, false);
  const title = query.parameters.properties!.title as ParametersSchema;
  assert.deepEqual(structuredClone(query.parameters), {
    type: "object", properties: { title: { type: "string", description: title.description }, code: { type: "string", minLength: 1 } }, required: ["title", "code"], additionalProperties: false,
  });
  assert.match(title.description!, /10–20 visible characters, not words/);
  assert.match(query.description, /intent wording[\s\S]*already completed[\s\S]*already found[\s\S]*already modified/);
  const captured = captureTools([query]).tools[0];
  for (const input of [{}, { code: "return 1" }, { title: null, code: "return 1" }, { title: 1, code: "return 1" }, { title: "Inspect", code: null }, { title: "Inspect", code: "" }, { title: "Inspect", code: "return 1", other: true }]) assert.equal(captured.validateArguments(input), false);
  for (const title of ["", "  ", "R", "R".repeat(100), "Review todo items", "😀e\u0301𠮷"]) assert.equal(captured.validateArguments({ title, code: "return 1" }), true);
});
