import { assertNativeParameterProfile, nativeParameters } from "../strict-schema.ts";
/** Offline contract tests; schemas describe synthetic data only. */
import assert from "node:assert/strict";
import test from "node:test";
import Ajv from "ajv";
import Type from "typebox";
import type { JSONSchema7 } from "json-schema";

function object(properties: Record<string, JSONSchema7> = {}): JSONSchema7 {
  return { type: "object", properties, required: Object.keys(properties), additionalProperties: false };
}
function rejects(value: unknown, reason?: RegExp): void {
  assert.throws(() => assertNativeParameterProfile(value), error => error instanceof TypeError &&
    (reason ? reason.test(error.message) : error.message.startsWith("Invalid parameters schema")));
}
function field(value: unknown): unknown { return object({ value: value as JSONSchema7 }); }

const rich = () => ({
  type: "object" as const,
  title: "Synthetic parameters", description: "Generation shape, not business rules",
  properties: {
    name: { type: "string" as const, minLength: 1, maxLength: 20 },
    choice: { anyOf: [object({ id: { type: "string", const: "fixed" } }),
      { type: "array" as const, items: { anyOf: [{ type: "null" as const }, { type: "number" as const, minimum: 0 }] }, minItems: 0, maxItems: 4 }] },
    count: { type: "integer" as const, minimum: -10, maximum: 10, exclusiveMinimum: -11, exclusiveMaximum: 11, multipleOf: 2 },
    mode: { type: "string" as const, enum: ["simple", "detailed"] },
    enabled: { type: "boolean" as const, enum: [false, true] },
    nothing: { type: "null" as const, const: null },
  },
  required: ["nothing", "mode", "count", "choice", "enabled", "name"],
  additionalProperties: false as const,
});

test("identity passthrough preserves every constraint, annotation and caller order", () => {
  const schema = rich(), before = structuredClone(schema), json = JSON.stringify(schema);
  const descriptors = Object.getOwnPropertyDescriptors(schema);
  assert.strictEqual(nativeParameters(schema), schema);
  assert.equal(JSON.stringify(schema), json, "nativeParameters must preserve JSON bytes");
  assert.deepEqual(schema, before);
  assert.deepEqual(Object.getOwnPropertyDescriptors(schema), descriptors);
  assert.equal(Object.isFrozen(schema), false);
  assert.equal(Object.isFrozen(schema.properties), false);
  assert.deepEqual(schema.required, ["nothing", "mode", "count", "choice", "enabled", "name"]);
});

test("native TypeBox closed objects, empty objects, frozen/shared nodes and hidden metadata", () => {
  const shared = Type.String({ minLength: 2 });
  const schema = Type.Object({ first: shared, second: shared }, { additionalProperties: false });
  const hidden = Symbol("annotation");
  Object.defineProperty(schema, hidden, { value: { opaque: undefined }, enumerable: false });
  Object.defineProperty(schema, "builder", { get() { assert.fail("hidden annotation was read"); }, enumerable: false });
  Object.freeze(shared); Object.freeze(schema.properties); Object.freeze(schema.required); Object.freeze(schema);
  const json = JSON.stringify(schema), descriptors = Object.getOwnPropertyDescriptors(schema);
  assert.strictEqual(nativeParameters(schema), schema);
  assert.equal(JSON.stringify(schema), json);
  assert.deepEqual(Object.getOwnPropertyDescriptors(schema), descriptors);
  assert.strictEqual(schema.properties.first, schema.properties.second);
  const empty = Type.Object({}, { additionalProperties: false });
  const emptyJson = JSON.stringify(empty), emptyDescriptors = Object.getOwnPropertyDescriptors(empty);
  assert.equal(Object.hasOwn(empty, "required"), false);
  assert.strictEqual(nativeParameters(empty), empty);
  assert.equal(JSON.stringify(empty), emptyJson);
  assert.deepEqual(Object.getOwnPropertyDescriptors(empty), emptyDescriptors);
  assert.equal(Object.hasOwn(empty, "required"), false);
});

test("validation is a point-in-time check; mutations are not cached, frozen or repaired", () => {
  const schema = object({ note: { type: "string" } });
  const json = JSON.stringify(schema), descriptors = Object.getOwnPropertyDescriptors(schema);
  const checked = nativeParameters(schema);
  assert.strictEqual(checked, schema);
  assert.equal(JSON.stringify(schema), json);
  assert.deepEqual(Object.getOwnPropertyDescriptors(schema), descriptors);
  checked.properties.note = { type: "number", minimum: 4 };
  const changedJson = JSON.stringify(schema), changedDescriptors = Object.getOwnPropertyDescriptors(schema);
  assert.strictEqual(nativeParameters(schema), schema);
  assert.equal(JSON.stringify(schema), changedJson);
  assert.deepEqual(Object.getOwnPropertyDescriptors(schema), changedDescriptors);
  schema.required = [];
  rejects(schema, /every property must be required/);
  assert.deepEqual(schema.required, []);
  schema.required = ["note"];
  schema.additionalProperties = true;
  rejects(schema, /additionalProperties/);
  assert.equal(schema.additionalProperties, true);
});

test("every object is closed and requires exactly its properties, independently of order", () => {
  assertNativeParameterProfile(object());
  const empty = object(); delete empty.required;
  assertNativeParameterProfile(empty);
  for (const value of [
    { ...object(), required: undefined },
    { ...object(), required: ["unknown"] },
    { ...object(), properties: undefined },
    { ...object(), additionalProperties: undefined },
    { ...object(), additionalProperties: true },
    { ...object(), additionalProperties: { type: "string" } },
    { ...object({ a: { type: "string" } }), required: [] },
    { ...object({ a: { type: "string" } }), required: ["a", "a"] },
    { ...object({ a: { type: "string" } }), required: ["a", "b"] },
    { ...object({ a: { type: "string" } }), required: "a" },
    field({ type: "object", properties: { a: { type: "null" } }, required: [], additionalProperties: false }),
  ]) rejects(value);
  assertNativeParameterProfile({ ...object({ a: { type: "string" }, b: { type: "number" } }), required: ["b", "a"] });
});

test("local validator profile rejects __proto__ properties without rewriting data or prototypes", () => {
  const parsed = JSON.parse('{"__proto__":{"type":"string"}}') as Record<string, JSONSchema7>;
  const computed: Record<string, JSONSchema7> = { ["__proto__"]: { type: "string" } };
  for (const properties of [parsed, computed]) {
    assert.equal(Object.hasOwn(properties, "__proto__"), true);
    const schema = object(properties), before = structuredClone(schema), json = JSON.stringify(schema);
    const descriptors = Object.getOwnPropertyDescriptors(properties), prototype = Object.getPrototypeOf(properties);
    rejects(schema, /property name __proto__ is unsupported by the local validator profile/);
    assert.deepEqual(schema, before);
    assert.equal(JSON.stringify(schema), json);
    assert.deepEqual(Object.getOwnPropertyDescriptors(properties), descriptors);
    assert.strictEqual(Object.getPrototypeOf(properties), prototype);
    assert.strictEqual(Object.getPrototypeOf(schema), Object.prototype);
    assert.equal(Object.isFrozen(properties), false);
    assert.deepEqual(schema.required, ["__proto__"]);
    rejects(field({ type: "array", items: { anyOf: [schema, { type: "null" }] } }), /local validator profile/);
    rejects({ ...object(), $defs: { unused: schema } }, /local validator profile/);
  }
});

test("__proto__ definitions and safe constructor/prototype/toJSON properties remain compatible with Ajv", () => {
  const properties = JSON.parse('{"constructor":{"type":"string"},"prototype":{"type":"string"},"toJSON":{"type":"string"}}') as Record<string, JSONSchema7>;
  const safe = object(properties), before = JSON.stringify(safe);
  assert.strictEqual(nativeParameters(safe), safe);
  assert.equal(JSON.stringify(safe), before);
  const ajv = new Ajv({ strict: true });
  const validateSafe = ajv.compile(safe);
  assert.equal(validateSafe({ constructor: "constructor", prototype: "prototype", toJSON: "toJSON" }), true);
  assert.equal(validateSafe({ constructor: "constructor", prototype: 1, toJSON: "toJSON" }), false);
  const defs = JSON.parse('{"__proto__":{"type":"string"}}') as Record<string, JSONSchema7>;
  const referenced: JSONSchema7 = { ...object({ value: { $ref: "#/$defs/__proto__" } }), $defs: defs };
  const referencedBefore = JSON.stringify(referenced);
  assert.equal(Object.hasOwn(defs, "__proto__"), true);
  assert.strictEqual(nativeParameters(referenced), referenced);
  assert.equal(JSON.stringify(referenced), referencedBefore);
  assert.strictEqual(Object.getPrototypeOf(defs), Object.prototype);
  const validateReferenced = ajv.compile(referenced);
  assert.equal(validateReferenced({ value: "synthetic" }), true);
  assert.equal(validateReferenced({ value: 1 }), false);
});

test("only whitelisted regex syntax and date formats stay on the wire", () => {
  const raw = String.raw;
  for (const pattern of ["^abc$", "", "^中文😀$", raw`^a\+b$`, raw`^[^/\\\u0000]*$`,
    raw`^(?:\s?\S+|[0-9]{2,4}|[\p{Cc}\p{Cf}]{2,})$`, raw`^\p{Lu}{3}$`, raw`^[()?=]+$`, raw`^\u0061$`]) {
    const schema = field({ type: "string", pattern });
    assert.equal(nativeParameters(schema), schema, pattern);
  }
  for (const pattern of ["a(?=b)", "a(?!b)", "(?<=a)b", "(?<!a)b", raw`(a)\1`, raw`(?<g>a)\k<g>`,
    raw`[\uD800-\uDBFF]`, raw`\uDC00`, raw`\u{0061}`, raw`\p{Script=Greek}`, raw`\P{Cc}`, raw`\x61`, raw`\d`,
    "a+?", "(?:a)??", "a{2,}?", "a++", "[a&&b]", "[a--b]", "[", "a{3,2}", "a.b", "(a)", "(?i:a)"]) {
    const schema = field({ type: "string", pattern });
    rejects(schema, /unsupported regex syntax/);
    assert.deepEqual(nativeParameters(schema), field({ type: "string" }), pattern);
  }
  for (const format of ["date", "date-time"]) {
    const schema = field({ type: "string", format });
    assert.equal(nativeParameters(schema), schema);
  }
  for (const format of ["email", "uri", "uuid", "Date", "arbitrary"]) {
    const schema = field({ type: "string", format });
    rejects(schema, /unsupported string format/);
    assert.deepEqual(nativeParameters(schema), field({ type: "string" }));
  }
});

test("scalar type unions preserve per-type constraints and mixed literals", () => {
  const schema = object({ value: { type: ["string", "integer", "null"], pattern: "^a", minimum: 2, enum: [null, "a", "b", 1, 2] } });
  const projected = nativeParameters(schema);
  assert.deepEqual(projected.properties.value, { anyOf: [
    { type: "string", pattern: "^a", enum: ["a", "b"] }, { type: "integer", minimum: 2, enum: [1, 2] }, { type: "null", enum: [null] },
  ] });
  const ajv = new Ajv({ strict: true, allowUnionTypes: true });
  const original = ajv.compile(schema), wire = ajv.compile(projected);
  for (const value of [null, "a", "b", "ab", 0, 1, 2, 2.5, 3, false, {}]) assert.equal(wire({ value }), original({ value }));
  assert.deepEqual(nativeParameters(object({ value: { type: ["string", "null"], const: null } })).properties.value,
    { anyOf: [{ type: "null", const: null }] });
});

test("projection keeps reference targets or rejects pointers moved by omission expansion", () => {
  const nested = { ...object({ value: { type: "string" } }), required: [] };
  const projected = { ...object({ value: { $ref: "#/$defs/target" } }), $defs: { target: nested } };
  assert.deepEqual(nativeParameters(projected).properties.value, { $ref: "#/$defs/target" });
  assert.throws(() => nativeParameters({ ...projected, properties: { value: { $ref: "#/$defs/target/properties/value" } } }), /unresolved local reference/);
  const changedPath = { ...object({ value: { type: ["string", "null"] }, alias: { $ref: "#/properties/value/anyOf/0" } }) };
  assert.throws(() => nativeParameters(changedPath), /preserve the reference target/);
});

const unsupported = ["not", "oneOf", "allOf", "if", "then", "else", "uniqueItems",
  "$async", "$id", "$schema", "definitions", "default", "examples", "readOnly", "writeOnly", "unknown"];

test("root and each variant choose one unambiguous operator; only the documented subset is supported", () => {
  for (const value of [null, undefined, false, true, 1, "schema", [], {},
    { type: "string" }, { anyOf: [object()] }, { $ref: "#/$defs/o", $defs: { o: object() } },
    { type: "object", $ref: "#/$defs/o", $defs: { o: object() } },
    ...[{}, true, false, { enum: ["x"] }, { const: "x" }, { type: ["string", "null"] },
      { type: "str" }, { type: "string", anyOf: [{ type: "null" }] },
      { type: "string", $ref: "#" }, { anyOf: [], description: "empty" },
      { anyOf: [false] }, { anyOf: [{ type: "string" }], enum: ["x"] },
      { $ref: "#", anyOf: [{ type: "string" }] }, { type: "array" },
      { type: "array", items: [{ type: "string" }] }, { type: "array", items: true },
      { type: "object", properties: {}, additionalProperties: false, const: {} },
      { type: "array", items: { type: "string" }, enum: [[]] },
      ...unsupported.map(key => ({ type: "string", [key]: key === "$async" ? false : "unsupported" })),
    ].map(field),
  ]) rejects(value);
  assertNativeParameterProfile(field({ anyOf: [{ anyOf: [object({ a: { type: "string" } }), { type: "array", items: object() }] }, { type: "null" }] }));
});

test("constraint shapes, finite numbers, typed unique literals and obvious inverted intervals", () => {
  const bad = [
    { type: "string", minLength: -1 }, { type: "string", maxLength: 1.1 },
    { type: "string", minLength: 4, maxLength: 3 }, { type: "string", minLength: "1" },
    { type: "string", minLength: Number.MAX_SAFE_INTEGER + 1 },
    { type: "string", minLength: Infinity }, { type: "string", minimum: 1 },
    { type: "array", items: { type: "string" }, minItems: -1 },
    { type: "array", items: { type: "string" }, maxItems: 0.5 },
    { type: "array", items: { type: "string" }, minItems: 2, maxItems: 1 },
    { type: "number", minimum: Infinity }, { type: "number", maximum: NaN },
    { type: "number", minimum: 2, maximum: 1 },
    { type: "number", minimum: 2, exclusiveMaximum: 2 },
    { type: "number", exclusiveMinimum: 2, maximum: 2 },
    { type: "number", exclusiveMinimum: 3, exclusiveMaximum: 2 },
    { type: "number", multipleOf: 0 }, { type: "number", multipleOf: -0.1 },
    { type: "number", multipleOf: Infinity }, { type: "number", multipleOf: "2" },
    { type: "boolean", minLength: 1 }, { type: "null", maxItems: 1 },
    { type: "string", enum: [] }, { type: "string", enum: "x" },
    { type: "string", enum: ["x", "x"] }, { type: "number", enum: [0, -0] },
    { type: "string", enum: ["x", null] }, { type: "integer", enum: [1.5] },
    { type: "number", const: NaN }, { type: "number", enum: [Infinity] },
    { type: "boolean", const: 0 }, { type: "null", const: "null" },
    { type: "string", const: undefined }, { type: "string", const: {} },
    { type: "string", enum: ["x"], const: "x" },
  ];
  for (const value of bad) rejects(field(value));
  for (const value of [
    { type: "number", minimum: 2, maximum: 2, multipleOf: 0.5 },
    { type: "integer", minimum: 0.1, multipleOf: 0.1 },
    { type: "string", minLength: 0, maxLength: 0, const: "" },
    { type: "array", items: { type: "null" }, minItems: 0, maxItems: 0 },
    { type: "number", enum: [-1, 0, 1.5] }, { type: "null", enum: [null] },
  ]) assertNativeParameterProfile(field(value));
});

function accessor(object: object, key: PropertyKey, enumerable = true): void {
  Object.defineProperty(object, key, { enumerable, get() { assert.fail("checker invoked a getter"); } });
}

test("descriptor capture never calls getters, serialization hooks, or coercions", () => {
  for (const key of ["type", "properties", "required", "additionalProperties", "title", "description", "$defs"]) {
    const schema = object(); accessor(schema, key); rejects(schema);
  }
  const propertyMap = {}; accessor(propertyMap, "value"); rejects(object(propertyMap));
  const defs = {}; accessor(defs, "label"); rejects({ ...object(), $defs: defs });
  const array = ["value"]; accessor(array, "0"); rejects({ ...object({ value: { type: "string" } }), required: array });
  const union = [{ type: "string" }]; accessor(union, "0"); rejects(field({ anyOf: union }));
  const enumValues = ["value"]; accessor(enumValues, "0"); rejects(field({ type: "string", enum: enumValues }));
  const customJSON = object(); Object.defineProperty(customJSON, "toJSON", { value() { assert.fail("toJSON called"); } }); rejects(customJSON);
  const customArray = ["value"]; Object.defineProperty(customArray, "toJSON", { value() { assert.fail("array toJSON called"); } });
  rejects({ ...object({ value: { type: "string" } }), required: customArray });
  const hook = object(); accessor(hook, "toJSON", false); rejects(hook);
  const boxed = { type: new String("string") }; rejects(field(boxed));
  const revoked = Proxy.revocable({}, {}); revoked.revoke(); rejects(revoked.proxy);
});

test("native profile rejects proxies with zero traps or attached causes", () => {
  const messageGetter = new TypeError();
  accessor(messageGetter, "message");
  const prototypeGetter = new Proxy({}, { getPrototypeOf() { assert.fail("thrown value prototype inspected"); } });
  const revoked = Proxy.revocable({}, {}); revoked.revoke();
  let traps = 0;
  for (const thrown of [messageGetter, prototypeGetter, revoked.proxy, null, undefined, "hostile"]) {
    const schema = new Proxy({}, { getPrototypeOf() { traps++; throw thrown; } });
    assert.throws(() => assertNativeParameterProfile(schema), error => {
      assert.ok(error instanceof TypeError);
      assert.equal(error.message, "Invalid parameters schema at $: expected a schema or ordinary object.");
      assert.equal(Object.hasOwn(error, "cause"), false);
      return true;
    });
  }
  assert.equal(traps, 0);
});

test("ordinary JSON data only: Unicode, exotic objects, sparse/extended arrays and enumerable symbols", () => {
  for (const value of [new Date(), new Map(), Object.create({ type: "object" }), Object.create({ toJSON() { assert.fail(); } })]) rejects(value);
  for (const key of ["title", "description"]) rejects({ ...object(), [key]: "\ud800" });
  rejects(object({ ["\udfff"]: { type: "string" } }));
  rejects({ ...object(), $defs: { ["\ud800"]: { type: "string" } } });
  rejects(field({ type: "string", enum: ["\ud800"] }));
  rejects(field({ type: "string", const: "\udfff" }));
  rejects(field({ $ref: "#\ud800" }));
  const sparse = new Array(1); rejects(field({ anyOf: sparse }));
  const extra = ["value"]; Object.assign(extra, { extra: true });
  rejects({ ...object({ value: { type: "string" } }), required: extra });
  const symbol = Symbol("extra"); rejects(Object.assign(object(), { [symbol]: true }));
  const enumArray = ["value"]; Object.assign(enumArray, { [symbol]: true }); rejects(field({ type: "string", enum: enumArray }));
  const nullMap = Object.create(null) as Record<string, JSONSchema7>; nullMap.value = { type: "string" };
  assertNativeParameterProfile(object(nullMap));
  const reservedNames = JSON.parse('{"prototype":{"type":"string"},"toJSON":{"type":"string"},"constructor":{"type":"string"}}') as Record<string, JSONSchema7>;
  assertNativeParameterProfile(object(reservedNames));
  assertNativeParameterProfile({ ...object({ toJSON: { $ref: "#/$defs/toJSON" } }), $defs: { toJSON: { type: "string" } } });
  assertNativeParameterProfile({ ...object({ "😀": { type: "string", const: "😀\u0000" } }), title: "Valid 😀" });
});

test("local pointers target actual schemas, handle escapes, and support guarded recursion", () => {
  const schema: JSONSchema7 = { ...object({ value: { $ref: "#/$defs/a~1b~0c" } }),
    $defs: { "a/b~c": { type: "string", minLength: 2 } } };
  assert.strictEqual(nativeParameters(schema), schema);
  assertNativeParameterProfile({ ...object({ value: { $ref: "#/%24defs/a~1b~0c" } }), $defs: schema.$defs });
  assertNativeParameterProfile(object({ nested: { anyOf: [{ type: "null" }, { $ref: "#" }] } }));
  assertNativeParameterProfile({ ...object({ node: { $ref: "#/$defs/node" } }), $defs: {
    node: object({ name: { type: "string" }, children: { type: "array", items: { $ref: "#/$defs/node" } } }),
  } });
  assertNativeParameterProfile(object({ first: { type: "string" }, second: { $ref: "#/properties/first" },
    list: { type: "array", items: { anyOf: [{ type: "number" }, { type: "null" }] } },
    branch: { $ref: "#/properties/list/items/anyOf/0" },
  }));
  for (const ref of ["https://example.invalid/schema", "other.json#/$defs/a", "#anchor", "#/missing", "#/$defs", "#/properties", "#/required/0",
    "#/properties/first/type", "#/properties/list/items/anyOf/01", "#/properties/list/items/anyOf/2", "#/properties/list/items/anyOf/-1",
    "#/%", "#/%ff", "#/~2", "#/~", "#/__proto__", "#/constructor"]) {
    rejects({ ...object({ first: { type: "string" }, list: { type: "array", items: { anyOf: [{ type: "null" }] } }, second: { $ref: ref } }),
      $defs: { valid: { type: "string" } } });
  }
  rejects({ ...object({ node: { $ref: "#/$defs/a" } }), $defs: { a: { $ref: "#/$defs/a" } } }, /unguarded/);
  rejects({ ...object({ node: { $ref: "#/$defs/a" } }), $defs: {
    a: { anyOf: [{ type: "null" }, { $ref: "#/$defs/b" }] }, b: { $ref: "#/$defs/a" },
  } }, /unguarded/);
  rejects({ ...object(), $defs: { unused: { $ref: "#/$defs/missing" } } });
  const cyclic = object(); cyclic.properties = { self: cyclic }; cyclic.required = ["self"];
  rejects(cyclic, /cyclic JavaScript/);
});

function fields(count: number, schema: JSONSchema7 = { type: "string" }): Record<string, JSONSchema7> {
  return Object.fromEntries(Array.from({ length: count }, (_, index) => [`p${index}`, schema]));
}

test("property budget is inclusive and counts repeated serialized schema occurrences, not identities", () => {
  assertNativeParameterProfile(object(fields(5_000)));
  rejects(object(fields(5_001)), /properties limit/);
  const shared = Object.freeze(object(fields(49)));
  assertNativeParameterProfile(object(fields(100, shared))); // 100 + 100 * 49 = 5000
  rejects(object(fields(101, shared)), /properties limit/);
  assertNativeParameterProfile({ ...object(fields(100, { $ref: "#/$defs/shared" })), $defs: { shared } });
  rejects({ ...object(), $defs: { unused: object(fields(5_001)) } }, /properties limit/);
});

test("enum/string budgets count serialized occurrences and definitions, with inclusive boundaries", () => {
  const values = Array.from({ length: 500 }, (_, index) => index);
  const shared: JSONSchema7 = Object.freeze({ type: "integer", enum: values });
  assertNativeParameterProfile(object({ a: shared, b: shared }));
  rejects(object({ a: shared, b: shared, c: { type: "boolean", enum: [true] } }), /enums limit/);
  assertNativeParameterProfile({ ...object({ a: { $ref: "#/$defs/e" }, b: { $ref: "#/$defs/e" } }), $defs: { e: shared } });
  assertNativeParameterProfile(object({ a: { type: "string", const: "x".repeat(119_999) } }));
  rejects(object({ a: { type: "string", const: "x".repeat(120_000) } }), /strings limit/);
  const same: JSONSchema7 = { type: "string", const: "x".repeat(59_999) };
  assertNativeParameterProfile(object({ a: same, b: same }));
  rejects(object({ a: same, b: same, c: { type: "null" } }), /strings limit/);
  assertNativeParameterProfile(object({ a: { type: "string", const: "😀".repeat(119_999) } }));
  rejects({ ...object(), $defs: { long: { type: "string", enum: ["x".repeat(119_997)] } } }, /strings limit/);
  assertNativeParameterProfile({ ...object(), title: "x".repeat(120_001), description: "x".repeat(120_001) });
});

test("string enums over 250 values have their own inclusive 15000-character ceiling", () => {
  const values = Array.from({ length: 251 }, (_, index) => String(index).padStart(3, "0") + "x".repeat(56));
  values[0] += "x".repeat(191); // 251 * 59 + 191 = 15000
  assertNativeParameterProfile(object({ value: { type: "string", enum: values } }));
  rejects(object({ value: { type: "string", enum: [...values.slice(0, -1), values[250] + "x"] } }), /15000 characters/);
  const small = Array.from({ length: 250 }, (_, index) => String(index).padStart(3, "0") + "x".repeat(58));
  assertNativeParameterProfile(object({ value: { type: "string", enum: small } })); // 15250 chars, only 250 values
});

function arrays(count: number): JSONSchema7 {
  let schema: JSONSchema7 = { type: "string" };
  for (let index = 0; index < count; index++) schema = { type: "array", items: schema };
  return schema;
}
function chain(count: number, recursive = false): JSONSchema7 {
  const defs: Record<string, JSONSchema7> = {};
  for (let index = 0; index < count; index++) defs[`n${index}`] = object({ next: index < count - 1
    ? { $ref: `#/$defs/n${index + 1}` } : recursive ? { $ref: "#/$defs/n0" } : { type: "null" } });
  return { ...object({ node: { $ref: "#/$defs/n0" } }), $defs: defs };
}

test("depth counts instance containers, not properties/anyOf/$defs wrappers; refs cannot hide deep shapes", () => {
  assertNativeParameterProfile(object({ nested: arrays(9) }));
  rejects(object({ nested: arrays(10) }), /nesting limit/);
  let transparent: JSONSchema7 = object({ value: { type: "string" } });
  for (let index = 0; index < 100; index++) transparent = { anyOf: [transparent] };
  assertNativeParameterProfile(object({ nested: transparent }));
  assertNativeParameterProfile({ ...object(), $defs: { standalone: arrays(10) } });
  assertNativeParameterProfile(chain(9));
  rejects(chain(10), /nesting limit/);
  assertNativeParameterProfile(chain(9, true));
  rejects(chain(10, true), /nesting limit/);
});

test("DAGs have bounded inspection and saturated occurrence counting instead of exponential expansion", () => {
  let huge: JSONSchema7 = { type: "string" };
  for (let index = 0; index < 100; index++) huge = { anyOf: [huge, huge] };
  rejects(object({ huge }), /serialized schema entries limit/);
  const small: JSONSchema7 = { type: "string" };
  assertNativeParameterProfile(object({ small: { anyOf: [small, small] } }));
  let counted: JSONSchema7 = { type: "string", enum: ["x"] };
  for (let index = 0; index < 100; index++) counted = { anyOf: [counted, counted] };
  rejects(object({ counted }), /enums limit/);
  let veryDeep: JSONSchema7 = { type: "null" };
  for (let index = 0; index < 34_000; index++) veryDeep = { anyOf: [veryDeep] };
  rejects(object({ veryDeep }), /inspection budget/);
});

// Relocated construction-profile cases: they no longer gate Runner construction.
const noArguments = { type: "object", properties: {}, required: [], additionalProperties: false };
const root = (property: unknown) => ({ type: "object", properties: { value: property }, required: ["value"], additionalProperties: false });
const outsideProfile = [
  {}, true, { type: "object" },
  { type: "object", properties: {} }, { type: "object", properties: {}, additionalProperties: true },
  { type: "object", properties: { value: { type: "string" } }, additionalProperties: false },
  { ...root({ type: "string" }), required: [] },
  { ...root({ type: "string" }), required: ["value", "other"] },
  { ...noArguments, $ref: "#/$defs/input", $defs: { input: noArguments } },
  { anyOf: [noArguments] },
  { ...noArguments, $async: true },
  { ...noArguments, $id: "urn:synthetic:parameters" },
  ...["default", "examples", "contentEncoding"].map(keyword => root({ type: "string", [keyword]: keyword === "examples" ? ["x"] : "x" })),
  ...["not", "oneOf", "allOf", "if", "then", "else"].map(keyword => root({ type: "string", [keyword]: keyword === "oneOf" || keyword === "allOf" ? [{ type: "string" }] : { type: "string" } })),
  root({ type: "array", items: [{ type: "string" }] }),
  root({ type: "object", properties: {} }),
  { ...noArguments, $defs: { unused: { type: "string", default: "x" } } },
  root({ $ref: "https://example.invalid/schema" }),
  root({ $ref: "#/$defs/missing" }),
  // Ajv ignores this property name; reject at admission rather than accepting an unusable contract.
  JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"}},"required":["__proto__"],"additionalProperties":false}'),
  root(JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"}},"required":["__proto__"],"additionalProperties":false}')),
];
for (const [index, parameters] of outsideProfile.entries()) test(`unsupported generation parameters cannot enable Chat strict (${index})`, () => {
  assert.throws(() => nativeParameters(parameters));
});
