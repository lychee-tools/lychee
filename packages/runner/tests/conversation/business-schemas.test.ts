import { captureOperationRegistry } from "../../conversation/operations.ts";
import { renderCodeDeclarations } from "../../conversation/codemode/tool.ts";
/** Broadened business-schema admission must validate captured JSON, not JS object protocols. */
import assert from "node:assert/strict";
import test from "node:test";
import { renderDeclarations, schemaToType, type CodemodeJsonSchema } from "@earendil-works/pi-codemode";
import type { JSONSchema7 as JsonSchema } from "json-schema";

import { conversationJson } from "../../conversation/json.ts";
import { compileToolSchema } from "../../conversation/tools.ts";
import { code } from "../fixtures.ts";

function registry(parameters: unknown, resultSchema: JsonSchema = {}) {
  return { ordinary: { description: "Inspect synthetic JSON objects using their business schema.", audits: {},
    operations: { inspect: { description: "Synthetic", kind: "read" as const, inputSchema: parameters, outputSchema: resultSchema } },
    async clientFactory() { throw new Error("Metadata cannot open the Service"); },
  } };
}
function capture(parameters: unknown, resultSchema: JsonSchema = {}) {
  return captureOperationRegistry(registry(parameters, resultSchema)).operationSources.ordinary.methods[0];
}
const render = (parameters: unknown) => renderCodeDeclarations(captureOperationRegistry(registry(parameters)).operationSources);

const object = (field: unknown) => ({ type: "object", properties: { literal: field }, required: ["literal"], additionalProperties: false });
const literal = JSON.parse('{"$ref":"https://example.invalid/literal","$async":true,"$id":"literal","patternProperties":"data","__proto__":{"safe":true},"constructor":"data","prototype":"data","toJSON":"data","valueOf":"data","toString":"data"}');

for (const keyword of ["const", "enum"] as const) test(`shared ${keyword} compares structured JSON independently of prototypes, order and protocol-like data`, () => {
  for (const value of [literal, [literal, null, false, 1, "x"], { nested: [literal] }]) {
    const field = { [keyword]: keyword === "const" ? value : [null, "other", value] };
    const method = capture(object(field), field);
    for (const input of [value, conversationJson(value, 1_000_000)]) {
      assert.equal(method.validateArguments({ literal: input }), true);
      assert.equal(method.validateArguments(conversationJson({ literal: input }, 1_000_000)), true);
      assert.equal(method.validateResult(input), true);
    }
    assert.equal(method.validateArguments({ literal: { different: true } }), false);
    assert.equal(method.validateResult({ different: true }), false);
    assert.deepEqual(structuredClone(method.parameters), object(field));
    assert.ok(Object.isFrozen(method.parameters.properties!.literal));
  }
  const reversed = Object.fromEntries(Object.entries(literal).reverse());
  const validator = compileToolSchema(conversationJson({ [keyword]: keyword === "const" ? literal : [literal] }, 1_000_000) as JsonSchema);
  assert.equal(validator(reversed), true); assert.equal(validator.issue({ different: true })?.includes(keyword), true);
});

test("shared uniqueItems and schema enum uniqueness use the same JSON equality", () => {
  const field = { type: "array" as const, uniqueItems: true };
  const method = capture(object(field), field);
  for (const values of [[literal, { other: true }], [literal, literal]]) {
    const unique = values[0] !== values[1];
    assert.equal(method.validateArguments(conversationJson({ literal: values }, 1_000_000)), unique);
    assert.equal(method.validateResult(conversationJson(values, 1_000_000)), unique);
  }
  assert.equal(method.validateResult([1, "1", null, false]), true);
  assert.equal(method.validateResult([0, -0]), false);
  assert.throws(() => capture(object({ enum: [literal, literal] })), code("INVALID_ARGUMENT"));
  assert.throws(() => capture(object({ enum: [] })), code("INVALID_ARGUMENT"));
});

test("business literal data stays literal, including default, while unsafe getters/Proxy/hooks never execute", () => {
  const parameters = object({ const: literal, default: literal });
  const method = capture(parameters);
  assert.deepEqual(structuredClone(method.parameters), parameters);
  assert.equal(method.validateArguments(conversationJson({ literal }, 1_000_000)), true);
  let invoked = 0;
  for (const unsafe of [{ get valueOf() { invoked++; return 1; } }, { toJSON() { invoked++; return {}; } }, new Proxy({}, { ownKeys() { invoked++; return []; } })]) {
    assert.throws(() => capture(object({ const: unsafe })), code("INVALID_ARGUMENT"));
    assert.throws(() => conversationJson({ literal: unsafe }, 1_000_000), code("INVALID_ARGUMENT"));
  }
  assert.equal(invoked, 0);
});

test("business refs target schema positions, not unchecked literal const/enum/default data", () => {
  for (const [keyword, suffix] of [["const", ""], ["enum", "/0"], ["default", ""]] as const) {
    const schema = { type: "object", properties: { value: { $ref: `#/properties/literal/${keyword}${suffix}` },
      literal: { [keyword]: keyword === "enum" ? [{ type: "string" }] : { type: "string" } } } };
    assert.throws(() => capture(schema), code("INVALID_ARGUMENT"));
  }
  // Literal booleans are not schema positions even if the same boolean is also a real schema.
  assert.throws(() => capture({ type: "object", properties: { value: { $ref: "#/default" }, allowed: true }, default: true }), code("INVALID_ARGUMENT"));
  // Previously a local pointer could activate this literal external ref, satisfied by a local $id.
  assert.throws(() => capture({ type: "object", properties: { value: { $ref: "#/default" } },
    default: { $ref: "https://example.invalid/embedded" }, $defs: { embedded: { $id: "https://example.invalid/embedded", type: "string" } } }), code("INVALID_ARGUMENT"));
});

test("nested $id resources keep Ajv semantics independently of the SDK's root-only hint lookup", () => {
  const parameters: JsonSchema & { type: "object" } = { $id: "https://example.invalid/root", type: "object", properties: { nested: { $ref: "#/$defs/scoped" }, top: { $ref: "#/$defs/value" } },
    required: ["nested", "top"], additionalProperties: false, $defs: {
      value: { type: "number" }, scoped: { $id: "child", type: "object", properties: { local: { $ref: "#/$defs/value" } },
        required: ["local"], additionalProperties: false, $defs: { value: { type: "string" } } },
    } };
  const method = capture(parameters);
  assert.equal(method.validateArguments(conversationJson({ nested: { local: "correct" }, top: 1 }, 1_000_000)), true);
  assert.equal(method.validateArguments({ nested: { local: 1 }, top: 1 }), false);
  const hint = schemaToType(method.parameters as unknown as CodemodeJsonSchema);
  // SDK 1.3.0 resolves from the document root; Runner passes the original schema unchanged.
  assert.match(hint, /nested: \{ local: number; \}/); assert.match(hint, /top: number/);
  const declarations = render(parameters);
  assert.ok(declarations.includes(renderDeclarations({ globals: [{ name: "ordinary.inspect", description: "Synthetic",
    inputSchema: method.parameters as unknown as CodemodeJsonSchema, outputSchema: {}, execute: () => null }] })));
  assert.deepEqual(structuredClone(method.parameters), parameters);
});

test("SDK rendering receives original dynamic schemas, pointer targets and literal data", () => {
  const parameters: JsonSchema & { type: "object" } = { type: "object", properties: { dynamic: { $ref: "#/$defs/dynamic" },
    selected: { $ref: "#/$defs/dynamic/properties/known" }, selectedPattern: { $ref: "#/$defs/dynamic/patternProperties/^extra" }, literal: { const: literal, default: literal }, enumerated: { enum: [literal] } },
    required: ["dynamic", "selected", "selectedPattern", "literal", "enumerated"], additionalProperties: false,
    $defs: { dynamic: { type: "object", properties: { known: { type: "string" } }, patternProperties: { "^extra": { type: "object", patternProperties: { "^nested": { type: "string" } }, additionalProperties: false } } } } };
  const method = capture(parameters), hint = schemaToType(method.parameters as unknown as CodemodeJsonSchema);
  assert.match(hint, /dynamic: \{ known\?: string; \}/); assert.match(hint, /selected: string/); assert.match(hint, /selectedPattern: \{\}/);
  const declarations = render(parameters);
  assert.ok(declarations.includes(hint));
  assert.deepEqual(structuredClone(method.parameters), parameters);
});

test("operation schemas use strict draft-07 without defaults, coercion, or property removal", () => {
  const date = { type: "string", format: "date-time" } as const;
  const request = { $schema: "http://json-schema.org/draft-07/schema#", type: "object", additionalProperties: false,
    properties: { count: { type: "integer", default: 2 }, when: date }, required: ["count", "when"] } as const;
  const operation = capture(request, { $ref: "#/definitions/date", definitions: { date } });
  const when = "2026-01-01T00:00:00Z";
  assert(operation.validateArguments({ count: 2, when }));
  for (const args of [{ when }, { count: "2", when }, { count: 2, when, extra: true }, { count: 2, when: "invalid" }]) {
    const before = structuredClone(args);
    assert.equal(operation.validateArguments(args), false);
    assert.deepEqual(args, before);
  }
  assert(operation.validateResult(when));
  assert.equal(operation.validateResult("not a date"), false);
  for (const invalid of [
    { ...request, $schema: "https://json-schema.org/draft/2020-12/schema" },
    { ...request, unevaluatedProperties: false },
    { ...request, properties: { ...request.properties, when: { ...date, format: "unknown-format" } } },
  ]) assert.throws(() => capture(invalid), code("INVALID_ARGUMENT"));
});

test("business root remains explicit even when literal objects contain schema-looking fields", () => {
  for (const parameters of [{ $ref: "#/$defs/input", $defs: { input: { type: "object" } } }, { type: "object", $ref: "#" }, { type: "array" }])
    assert.throws(() => render(parameters), code("INVALID_ARGUMENT"));
});
