/** Shared Codex strict schema profile and generation projection; neither validates instance values. */
import { isProxy } from "node:util/types";
import type { JSONSchema7 } from "json-schema";
import { chatParameterLimits } from "@lychee-tools/contract";
import type { ParameterSchema, ParametersSchema } from "./strict-schema-types.ts";
import { captureBoundedJson } from "./bounded-json.ts";
import { supportsStrictPattern } from "./strict-pattern.ts";

// Provider schema quotas (object properties and nesting, enum count, and total string size):
// https://developers.openai.com/api/docs/guides/structured-outputs#supported-schemas
const LIMITS = { properties: 5_000, depth: 10, enums: 1_000, strings: 120_000, entries: 100_000, largeEnumThreshold: 250, largeEnumStrings: 15_000 };
// The serialized entry cap above and this inspection budget are local complexity limits.
const INSPECTION_ENTRIES = 100_000;

type Fields = Map<string, unknown>;
interface Node {
  fields: Fields;
  path: string;
  children: Node[]; // Serialized schema edges, including $defs; never expanded refs.
  values: Node[]; // Value-shape edges, excluding $defs, including resolved refs.
  weight: number; // Object/array value nesting; unions and refs do not add levels.
  own: Counts;
}
interface Counts { properties: number; enums: number; strings: number; entries: number }
const COUNT_KEYS = ["properties", "enums", "strings", "entries"] as const;

const checkerErrors = new WeakSet<object>();
function invalid(path: string, reason: string): never {
  const error = new TypeError(`Invalid parameters schema at ${path}: ${reason}.`);
  checkerErrors.add(error);
  throw error;
}

function text(value: unknown, path: string): string {
  if (typeof value !== "string") invalid(path, "expected a string");
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (character.length === 1 && code >= 0xd800 && code <= 0xdfff) {
      invalid(path, "expected well-formed Unicode");
    }
  }
  return value;
}

function length(value: string): number {
  // JSON Schema string lengths and the string budget use Unicode code points.
  let count = 0;
  for (let index = 0; index < value.length; index++, count++) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) index++;
  }
  return count;
}

function at(path: string, key: string): string { return `${path}[${JSON.stringify(key)}]`; }

/** Only inspect descriptors. Non-enumerable builder annotations stay on the caller. */
class Capture {
  private records = new WeakMap<object, Fields>();
  private lists = new WeakMap<object, unknown[]>();
  private entries = 0;

  private descriptors(value: object, path: string): Fields {
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const fields: Fields = new Map();
    for (const key of Reflect.ownKeys(descriptors)) {
      if (++this.entries > INSPECTION_ENTRIES) invalid(path, "inspection budget exceeded");
      const descriptor = Object.getOwnPropertyDescriptor(descriptors, key)!.value as PropertyDescriptor;
      // Even a hidden accessor/callable hook changes JSON.stringify semantics.
      // Non-callable data is safe, including a property/definition named toJSON.
      if (key === "toJSON" && (!("value" in descriptor) || typeof descriptor.value === "function")) {
        invalid(path, "serialization hooks are unsupported");
      }
      if (!descriptor.enumerable) continue;
      if (typeof key !== "string") invalid(path, "enumerable symbols are not JSON");
      text(key, path);
      if (!("value" in descriptor)) invalid(at(path, key), "accessors are unsupported");
      fields.set(key, descriptor.value);
    }
    return fields;
  }

  record(value: unknown, path: string): Fields {
    if (value === null || typeof value !== "object" || isProxy(value) || Array.isArray(value)) {
      invalid(path, "expected a schema or ordinary object");
    }
    const cached = this.records.get(value);
    if (cached) return cached;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) invalid(path, "expected an ordinary object");
    const fields = this.descriptors(value, path);
    this.records.set(value, fields);
    return fields;
  }

  list(value: unknown, path: string): unknown[] {
    if (isProxy(value) || !Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) {
      invalid(path, "expected an ordinary array");
    }
    const cached = this.lists.get(value);
    if (cached) return cached;
    const size = Object.getOwnPropertyDescriptor(value, "length")?.value as unknown;
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 || size > INSPECTION_ENTRIES) {
      invalid(path, "array exceeds inspection budget");
    }
    const fields = this.descriptors(value, path);
    if (fields.size !== size) invalid(path, "expected a dense array without extra enumerable fields");
    const result: unknown[] = [];
    for (let index = 0; index < size; index++) {
      const key = String(index);
      if (!fields.has(key)) invalid(path, "expected enumerable data array elements");
      result.push(fields.get(key));
    }
    this.lists.set(value, result);
    return result;
  }
}

const COMMON = ["title", "description", "$defs"];
const STRING = ["minLength", "maxLength", "pattern", "format"];
const supportsFormat = (value: unknown): value is "date" | "date-time" => value === "date" || value === "date-time";
const NUMERIC = ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"];

function allowed(fields: Fields, keys: string[], path: string): void {
  const supported = new Set([...COMMON, ...keys]);
  for (const key of fields.keys()) {
    if (!supported.has(key)) invalid(at(path, key), "unsupported keyword or combined schema operators");
  }
}

function finite(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) invalid(path, "expected a finite number");
  return value;
}

function range(fields: Fields, lower: string, upper: string, path: string): void {
  for (const key of [lower, upper]) {
    if (!fields.has(key)) continue;
    const value = finite(fields.get(key), at(path, key));
    if (!Number.isSafeInteger(value) || value < 0) invalid(at(path, key), "expected a nonnegative safe integer");
  }
  if (fields.has(lower) && fields.has(upper) && (fields.get(lower) as number) > (fields.get(upper) as number)) {
    invalid(path, `${lower} exceeds ${upper}`);
  }
}

function numeric(fields: Fields, path: string): void {
  for (const key of NUMERIC) if (fields.has(key)) finite(fields.get(key), at(path, key));
  if (fields.has("multipleOf") && (fields.get("multipleOf") as number) <= 0) {
    invalid(at(path, "multipleOf"), "expected a positive number");
  }
  const lowers = ["minimum", "exclusiveMinimum"].filter(key => fields.has(key));
  const uppers = ["maximum", "exclusiveMaximum"].filter(key => fields.has(key));
  for (const lower of lowers) for (const upper of uppers) {
    const lo = fields.get(lower) as number, hi = fields.get(upper) as number;
    if (lo > hi || (lo === hi && (lower === "exclusiveMinimum" || upper === "exclusiveMaximum"))) {
      invalid(path, "numeric bounds describe an empty interval");
    }
  }
}

function literal(value: unknown, type: unknown, path: string): void {
  switch (type) {
    case "string": text(value, path); return;
    case "number": finite(value, path); return;
    case "integer":
      if (!Number.isInteger(finite(value, path))) invalid(path, "expected an integer literal");
      return;
    case "boolean": if (typeof value === "boolean") return; break;
    case "null": if (value === null) return; break;
  }
  invalid(path, "literal does not match the primitive type");
}

function literals(node: Node, capture: Capture): void {
  const { fields, path } = node;
  if (fields.has("enum") && fields.has("const")) invalid(path, "enum and const are alternatives");
  if (fields.has("enum")) {
    const values = capture.list(fields.get("enum"), at(path, "enum"));
    if (values.length === 0) invalid(path, "enum must be nonempty");
    const seen = new Set<unknown>();
    let characters = 0;
    for (const value of values) {
      literal(value, fields.get("type"), at(path, "enum"));
      if (seen.has(value)) invalid(path, "enum values must be unique");
      seen.add(value);
      if (typeof value === "string") characters += length(value);
    }
    if (fields.get("type") === "string" && values.length > LIMITS.largeEnumThreshold && characters > LIMITS.largeEnumStrings) {
      invalid(path, "string enums with more than 250 values may contain at most 15000 characters");
    }
    node.own.strings += characters;
    node.own.enums += values.length;
    node.own.entries += values.length;
  }
  if (fields.has("const")) {
    const value = fields.get("const");
    literal(value, fields.get("type"), at(path, "const"));
    if (typeof value === "string") node.own.strings += length(value);
  }
}

/** Child-first order, or rejection of a real JS/JSON cycle (not a symbolic $ref). */
function order(nodes: Node[], edges: (node: Node) => Node[], reason: string): Node[] {
  const incoming = new Map<Node, Node[]>(), pending = new Map<Node, number>();
  for (const node of nodes) {
    const children = edges(node);
    pending.set(node, children.length);
    for (const child of children) {
      const parents = incoming.get(child) ?? [];
      parents.push(node);
      incoming.set(child, parents);
    }
  }
  const ready = nodes.filter(node => pending.get(node) === 0);
  for (let index = 0; index < ready.length; index++) {
    for (const parent of incoming.get(ready[index]) ?? []) {
      const remaining = pending.get(parent)! - 1;
      pending.set(parent, remaining);
      if (remaining === 0) ready.push(parent);
    }
  }
  if (ready.length !== nodes.length) invalid(nodes.find(node => pending.get(node)! > 0)!.path, reason);
  return ready;
}

function budgets(nodes: Node[], root: Node): void {
  const counts = new Map<Node, Counts>();
  for (const node of order(nodes, node => node.children, "cyclic JavaScript objects are not JSON; use $ref")) {
    const total = { ...node.own };
    for (const child of node.children) {
      const contribution = counts.get(child)!;
      // Saturation counts serialized DAG occurrences without exponential traversal/overflow.
      for (const key of COUNT_KEYS) {
        total[key] = Math.min(LIMITS[key] + 1, total[key] + contribution[key]);
      }
    }
    counts.set(node, total);
  }
  const total = counts.get(root)!;
  for (const key of COUNT_KEYS) {
    if (total[key] > LIMITS[key]) {
      invalid(root.path, `${key === "entries" ? "serialized schema entries" : key} limit (${LIMITS[key]}) exceeded`);
    }
  }
}

/** Iterative Kosaraju SCCs. Recursive groups count each value container once. */
function depth(nodes: Node[]): void {
  const transparent = nodes.filter(node => node.weight === 0);
  order(transparent, node => node.values.filter(child => child.weight === 0), "unguarded reference/union cycle");

  const seen = new Set<Node>(), finished: Node[] = [], reverse = new Map<Node, Node[]>();
  for (const node of nodes) for (const child of node.values) {
    const parents = reverse.get(child) ?? [];
    parents.push(node);
    reverse.set(child, parents);
  }
  for (const start of nodes) {
    if (seen.has(start)) continue;
    seen.add(start);
    const stack = [{ node: start, index: 0 }];
    while (stack.length) {
      const frame = stack[stack.length - 1];
      if (frame.index === frame.node.values.length) {
        finished.push(frame.node); stack.pop(); continue;
      }
      const next = frame.node.values[frame.index++];
      if (!seen.has(next)) { seen.add(next); stack.push({ node: next, index: 0 }); }
    }
  }
  const groups: Node[] = [], groupOf = new Map<Node, Node>();
  for (let index = finished.length - 1; index >= 0; index--) {
    const start = finished[index];
    if (groupOf.has(start)) continue;
    const group: Node = { fields: new Map(), path: start.path, children: [], values: [], weight: 0,
      own: { properties: 0, enums: 0, strings: 0, entries: 0 } };
    groups.push(group); groupOf.set(start, group);
    const stack = [start];
    while (stack.length) {
      const node = stack.pop()!;
      group.weight += node.weight;
      for (const parent of reverse.get(node) ?? []) {
        if (!groupOf.has(parent)) { groupOf.set(parent, group); stack.push(parent); }
      }
    }
  }
  for (const node of nodes) for (const child of node.values) {
    const group = groupOf.get(node)!, target = groupOf.get(child)!;
    if (group !== target) group.values.push(target);
  }
  const depths = new Map<Node, number>();
  for (const group of order(groups, node => node.values, "internal reference graph cycle")) {
    let height = 0;
    for (const child of group.values) height = Math.max(height, depths.get(child)!);
    height += group.weight;
    if (height > LIMITS.depth) invalid(group.path, `value nesting limit (${LIMITS.depth}) exceeded`);
    depths.set(group, height);
  }
}

function check(value: unknown, projectedFrom?: { root: JSONSchema7; origins: WeakMap<object, JSONSchema7> }): void {
  const capture = new Capture(), byObject = new Map<object, Node>(), nodes: Node[] = [];
  function schema(value: unknown, path: string): Node {
    const fields = capture.record(value, path);
    const object = value as object;
    const known = byObject.get(object);
    if (known) return known;
    const node: Node = { fields, path, children: [], values: [], weight: 0,
      own: { properties: 0, enums: 0, strings: 0, entries: fields.size } };
    byObject.set(object, node); nodes.push(node);
    return node;
  }
  const root = schema(value, "$"), refs: Node[] = [];
  if (root.fields.get("type") !== "object") invalid("$", "root must be an explicit object");
  for (let index = 0; index < nodes.length; index++) {
    const node = nodes[index], { fields, path } = node;
    const child = (value: unknown, path: string, isValue = true) => {
      const next = schema(value, path);
      node.children.push(next);
      if (isValue) node.values.push(next);
    };
    for (const key of ["title", "description"]) if (fields.has(key)) text(fields.get(key), at(path, key));
    if (fields.has("$defs")) {
      const defs = capture.record(fields.get("$defs"), at(path, "$defs"));
      node.own.entries += defs.size;
      for (const [key, definition] of defs) {
        node.own.strings += length(key);
        child(definition, at(at(path, "$defs"), key), false);
      }
    }
    if (fields.has("$ref")) {
      allowed(fields, ["$ref"], path);
      text(fields.get("$ref"), at(path, "$ref")); refs.push(node); continue;
    }
    if (fields.has("anyOf")) {
      allowed(fields, ["anyOf"], path);
      const variants = capture.list(fields.get("anyOf"), at(path, "anyOf"));
      if (!variants.length) invalid(path, "anyOf must be nonempty");
      node.own.entries += variants.length;
      variants.forEach((variant, index) => child(variant, `${at(path, "anyOf")}[${index}]`));
      continue;
    }
    switch (fields.get("type")) {
      case "object": {
        allowed(fields, ["type", "properties", "required", "additionalProperties"], path);
        if (fields.get("additionalProperties") !== false) invalid(path, "objects must set additionalProperties to false");
        const properties = capture.record(fields.get("properties"), at(path, "properties"));
        // Installed Ajv filters this property name when compiling object schemas.
        if (properties.has("__proto__")) {
          invalid(at(at(path, "properties"), "__proto__"), "property name __proto__ is unsupported by the local validator profile");
        }
        const required = fields.has("required") ? capture.list(fields.get("required"), at(path, "required")) : [];
        const keys = new Set<string>();
        for (const value of required) {
          const key = text(value, at(path, "required"));
          if (keys.has(key)) invalid(path, "required keys must be unique");
          if (!properties.has(key)) invalid(path, "required contains an undeclared property");
          keys.add(key);
        }
        if (keys.size !== properties.size) invalid(path, "every property must be required");
        node.own.properties += properties.size;
        node.own.entries += properties.size + required.length;
        for (const [key, property] of properties) {
          node.own.strings += length(key);
          child(property, at(at(path, "properties"), key));
        }
        node.weight = 1; break;
      }
      case "array": {
        allowed(fields, ["type", "items", "minItems", "maxItems"], path);
        range(fields, "minItems", "maxItems", path);
        child(fields.get("items"), at(path, "items")); node.weight = 1; break;
      }
      case "string":
        allowed(fields, ["type", "enum", "const", ...STRING], path);
        if (fields.has("pattern") && !supportsStrictPattern(text(fields.get("pattern"), at(path, "pattern")))) {
          invalid(at(path, "pattern"), "unsupported regex syntax");
        }
        if (fields.has("format") && !supportsFormat(fields.get("format"))) invalid(at(path, "format"), "unsupported string format");
        range(fields, "minLength", "maxLength", path); literals(node, capture); break;
      case "number": case "integer":
        allowed(fields, ["type", "enum", "const", ...NUMERIC], path);
        numeric(fields, path); literals(node, capture); break;
      case "boolean": case "null":
        allowed(fields, ["type", "enum", "const"], path); literals(node, capture); break;
      default: invalid(path, "expected a supported explicit type, anyOf, or local $ref");
    }
  }
  for (const node of refs) {
    const reference = node.fields.get("$ref") as string;
    let pointer: string;
    try {
      if (!reference.startsWith("#")) invalid(node.path, "only local JSON Pointer references are supported");
      pointer = decodeURIComponent(reference.slice(1));
    } catch { invalid(node.path, "invalid local reference encoding"); }
    let target: unknown = value, originalTarget: unknown = projectedFrom?.root;
    if (pointer !== "") {
      if (!pointer.startsWith("/")) invalid(node.path, "only local JSON Pointer references are supported");
      for (const token of pointer.slice(1).split("/")) {
        if (/~(?:[^01]|$)/u.test(token)) invalid(node.path, "invalid JSON Pointer escape");
        const key = token.replace(/~1/g, "/").replace(/~0/g, "~");
        originalTarget = originalTarget && typeof originalTarget === "object" && Object.hasOwn(originalTarget, key)
          ? Reflect.get(originalTarget, key) : undefined;
        if (Array.isArray(target)) {
          if (!/^(0|[1-9][0-9]*)$/u.test(key)) invalid(node.path, "invalid array reference index");
          const list = capture.list(target, node.path);
          const index = Number(key);
          if (!Number.isSafeInteger(index) || index >= list.length) invalid(node.path, "unresolved local reference");
          target = list[index];
        } else {
          const fields = capture.record(target, node.path);
          if (!fields.has(key)) invalid(node.path, "unresolved local reference");
          target = fields.get(key);
        }
      }
    }
    if (target === null || typeof target !== "object" || !byObject.has(target)) {
      invalid(node.path, "reference must target a schema node");
    }
    if (projectedFrom && projectedFrom.origins.get(target) !== originalTarget) {
      invalid(node.path, "projection must preserve the reference target");
    }
    node.values.push(byObject.get(target)!);
  }
  budgets(nodes, root);
  depth(nodes);
}

/** Check a generation schema; this is not a validator of argument/business values. */
export function assertNativeParameterProfile(value: unknown): asserts value is ParametersSchema {
  try { check(value); }
  catch (error) {
    // Do not inspect arbitrary thrown values: even instanceof/message can invoke traps.
    if (typeof error === "object" && error !== null && checkerErrors.has(error)) throw error;
    invalid("$", "unable to inspect ordinary JSON data");
  }
}

const common = ["$schema", ...COMMON];
const constraints = {
  string: STRING,
  number: NUMERIC,
  integer: NUMERIC,
  boolean: [], null: [], object: ["properties", "required", "additionalProperties", "if", "then"],
  array: ["items", "minItems", "maxItems", "uniqueItems"],
} as const;
/** Admit a finite partial-object implication as a domain-only constraint. The projection
 * recognizes schema structure, not entity field names or duplicated business predicates. */
function partialObject(value: unknown): JSONSchema7 {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Unsupported domain generation conditional.");
  const schema = value as JSONSchema7;
  if (schema.type !== "object" || !schema.properties || typeof schema.properties !== "object" || Array.isArray(schema.properties) || !Array.isArray(schema.required)
    || Object.keys(schema).some(key => !["type", "properties", "required"].includes(key))
    || schema.required.length !== Object.keys(schema.properties).length || new Set(schema.required).size !== schema.required.length
    || schema.required.some(key => typeof key !== "string" || !Object.hasOwn(schema.properties!, key))) throw new TypeError("Unsupported domain generation conditional.");
  return schema;
}
function conditional(condition: unknown, consequence: unknown): void {
  const before = partialObject(condition), after = partialObject(consequence);
  for (const field of Object.values(before.properties!)) {
    if (!field || typeof field !== "object" || Object.keys(field).length !== 1 || !Object.hasOwn(field, "not")
      || !field.not || typeof field.not !== "object" || Object.keys(field.not).length !== 1 || !Object.hasOwn(field.not, "const")) throw new TypeError("Unsupported domain generation conditional.");
    const value = field.not.const;
    if (value !== null && !(typeof value === "string" && value.isWellFormed()) && typeof value !== "boolean"
      && !(typeof value === "number" && Number.isFinite(value))) throw new TypeError("Unsupported domain generation conditional.");
  }
  for (const field of Object.values(after.properties!)) {
    if (!field || typeof field !== "object") throw new TypeError("Unsupported domain generation conditional.");
    generation(field, new WeakMap()); // Admit the finite supported constraint vocabulary; keep the original rule local.
  }
}
const scalarTypes = ["string", "number", "integer", "boolean", "null"] as const;
type ScalarType = typeof scalarTypes[number];
function scalarType(type: unknown): type is ScalarType { return scalarTypes.some(value => value === type); }
function matchesLiteral(type: ScalarType, value: unknown): boolean {
  if (type === "null") return value === null;
  if (type === "integer") return typeof value === "number" && Number.isInteger(value);
  return typeof value === type;
}

function scalarUnion(schema: JSONSchema7, types: unknown[], origins: WeakMap<object, JSONSchema7>): ParameterSchema[] {
  if (!types.length || !types.every(scalarType) || new Set(types).size !== types.length
    || (Object.hasOwn(schema, "enum") && (!Array.isArray(schema.enum) || !schema.enum.length || new Set(schema.enum).size !== schema.enum.length))
    || (Object.hasOwn(schema, "enum") && Object.hasOwn(schema, "const"))) {
    throw new TypeError("Unsupported scalar type array.");
  }
  const branches = types.flatMap(type => {
    if (Object.hasOwn(schema, "const") && !matchesLiteral(type, schema.const)) return [];
    const values = schema.enum?.filter(value => matchesLiteral(type, value));
    if (values?.length === 0) return [];
    const branch: JSONSchema7 = { type };
    if (values) branch.enum = values;
    if (Object.hasOwn(schema, "const")) branch.const = schema.const;
    for (const key of constraints[type]) if (Object.hasOwn(schema, key)) Object.assign(branch, { [key]: Reflect.get(schema, key) });
    return [generation(branch, origins)];
  });
  if (!branches.length) throw new TypeError("Scalar type array has no supported branch.");
  return branches;
}

function generation(schema: JSONSchema7, origins: WeakMap<object, JSONSchema7>): ParameterSchema {
  const result = projectNode(schema, origins);
  origins.set(result, schema);
  return result;
}

function projectNode(schema: JSONSchema7, origins: WeakMap<object, JSONSchema7>): ParameterSchema {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) throw new TypeError("Generation requires a schema object.");
  const literal = Object.hasOwn(schema, "const") ? schema.const : schema.enum?.[0];
  const type = schema.type ?? (literal === null ? "null" : literal !== undefined ? typeof literal : undefined);
  const allowed: readonly string[] = Object.hasOwn(schema, "$ref") ? ["$ref"]
    : Object.hasOwn(schema, "anyOf") ? ["anyOf"]
    : Array.isArray(type) ? ["type", "enum", "const", ...new Set(type.filter(scalarType).flatMap(t => constraints[t]))]
    : typeof type === "string" && Object.hasOwn(constraints, type) ? ["type", ...constraints[type as keyof typeof constraints], ...(["object", "array"].includes(type) ? [] : ["enum", "const"])] : [];
  if (!allowed.length || Object.keys(schema).some(key => !common.includes(key) && !allowed.includes(key))) throw new TypeError("Unsupported domain generation variant.");
  const annotations = { ...(schema.description === undefined ? {} : { description: schema.description }),
    ...(schema.title === undefined ? {} : { title: schema.title }),
    ...(!Object.hasOwn(schema, "$defs") ? {} : { $defs: projectDefinitions(Reflect.get(schema, "$defs"), origins) }) };
  if (Object.hasOwn(schema, "$ref")) {
    if (typeof schema.$ref !== "string") throw new TypeError("Unsupported domain reference.");
    return { ...annotations, $ref: schema.$ref };
  }
  if (Array.isArray(type)) return { ...annotations, anyOf: scalarUnion(schema, type, origins) };
  if (schema.anyOf) return { ...annotations, anyOf: schema.anyOf.map(branch => {
    if (typeof branch !== "object") throw new TypeError("Unsupported domain generation branch.");
    return generation(branch, origins);
  }) };
  if (type === "object") {
    const properties = schema.properties === undefined ? {} : schema.properties;
    if (!properties || typeof properties !== "object" || Array.isArray(properties) || schema.additionalProperties !== false) throw new TypeError("Generation requires closed objects.");
    const keys = Object.keys(properties), required = schema.required === undefined ? [] : schema.required;
    if (!Array.isArray(required) || new Set(required).size !== required.length || required.some(key => typeof key !== "string" || !Object.hasOwn(properties, key))) throw new TypeError("Unsupported domain generation required fields.");
    // Permit a single optional field per object; bound the omission variants before admission.
    if (keys.filter(key => !required.includes(key)).length > 1) throw new TypeError("Unsupported domain generation optional variants.");
    if (schema.if !== undefined || schema.then !== undefined) conditional(schema.if, schema.then);
    const projected = Object.entries(properties).map(([name, field]) => {
      if (typeof field !== "object") throw new TypeError("Unsupported domain generation property.");
      return [name, generation(field, origins)] as const;
    });
    const branch = (entries: typeof projected) => ({ type: "object" as const, properties: Object.fromEntries(entries),
      required: entries.map(([name]) => name), additionalProperties: false as const });
    const present = branch(projected);
    if (keys.length === required.length) return { ...annotations, ...present };
    // Explicit omitted/present object branches, not nullable substitution.
    return { ...annotations, anyOf: [branch(projected.filter(([name]) => required.includes(name))), present] };
  }
  if (type === "array") {
    if (!schema.items || typeof schema.items !== "object" || Array.isArray(schema.items)) throw new TypeError("Unsupported domain generation array.");
    return { ...annotations, type, items: generation(schema.items, origins), ...(schema.minItems === undefined ? {} : { minItems: schema.minItems }), ...(schema.maxItems === undefined ? {} : { maxItems: schema.maxItems }) };
  }
  if (typeof type !== "string") throw new TypeError("Unsupported domain generation scalar.");
  const output: Record<string, unknown> = { ...annotations, type };
  for (const key of ["enum", "const", ...constraints[type as ScalarType]]) {
    if (!Object.hasOwn(schema, key)) continue;
    const value: unknown = Reflect.get(schema, key);
    if (key === "pattern" && (typeof value !== "string" || !supportsStrictPattern(value))) continue;
    if (key === "format" && !supportsFormat(value)) continue;
    output[key] = value;
  }
  return output as unknown as ParameterSchema;
}

function projectDefinitions(value: unknown, origins: WeakMap<object, JSONSchema7>): Record<string, ParameterSchema> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Unsupported schema definitions.");
  return Object.fromEntries(Object.entries(value).map(([name, schema]) => [name, generation(schema as JSONSchema7, origins)]));
}

/** Keep the bytes of schemas already in profile. The projection is for generation only. */
export function nativeParameters(schema: unknown): ParametersSchema {
  try { assertNativeParameterProfile(schema); return schema; }
  catch (cause) { if (!(cause instanceof TypeError)) throw cause; }
  // The fallback walks schema values, so first take a bounded descriptor-safe snapshot.
  const root = captureBoundedJson(schema, "INVALID_REQUEST", chatParameterLimits) as JSONSchema7;
  const origins = new WeakMap<object, JSONSchema7>();
  const projected = generation(root, origins);
  check(projected, { root, origins });
  return projected as ParametersSchema;
}

/** The caller decides how to handle a schema that cannot be projected. */
export function projectStrictParameters(schema: unknown): ParametersSchema | undefined {
  try { return nativeParameters(schema); }
  catch { return undefined; }
}
