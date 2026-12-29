/** Operation capture is descriptor-safe and distinct from live Service admission. */
import assert from "node:assert/strict";
import test from "node:test";
import { createService } from "@lychee-tools/contract";
import { captureOperationRegistry } from "../conversation/operations.ts";
import { writeBindingFor, WriteInvocation } from "../conversation/write-binding.ts";
import { captureConversationConfig } from "../conversation/config.ts";
import { createConversationRunner } from "../index.ts";
import type { ToolContext } from "../conversation/tool-types.ts";
import { capturedFixtureTools } from "./conversation/operation-fixtures.ts";
import { createChatService } from "./fixtures/chat.ts";
import { code } from "./fixtures.ts";

const empty = { type: "object", properties: {}, additionalProperties: false } as const;
const read = { description: "Read the synthetic result.", kind: "read", inputSchema: empty, outputSchema: { type: "integer" } as const } as const;
const write = { ...read, kind: "write" } as const;
const definition = { description: " Synthetic description — keep whitespace. ", audits: {}, operations: { read, save: write }, async clientFactory() {
  assert.fail("This factory must not run during capture");
} };

const options = { recordDirectory: "/private/synthetic", instructions: "Synthetic" };
const chat = createChatService();

test("ordered read/write inventory derives names only from the registered keys", async () => {
  const services = {
    zebra: definition,
    writer: { ...definition, operations: { save: write } },
    chat,
    alpha: { ...definition, description: "Another read module", operations: { read } },
  };
  const { tools, declarations } = captureConversationConfig({ ...options, services });
  assert.deepEqual(tools.map(t => [t.name, t.kind]), [["run_code", "read"], ["zebra_save", "write"], ["writer_save", "write"], ["load_api", "read"]]);
  const description = declarations[0].description;
  assert.ok(description.includes(JSON.stringify([
    { name: "zebra", description: definition.description }, { name: "alpha", description: services.alpha.description },
  ])));
  assert.doesNotMatch(description, /"name":"(?:save|writer|chat)"/);
  const { operationSources, auxiliaryServices } = captureConversationConfig({ ...options, services });
  assert(!Object.hasOwn(operationSources, "chat"));
  assert(!Object.hasOwn(auxiliaryServices, "chat"));
  const result = await tools[3].execute({ module: "alpha", methods: ["read"] }, {} as ToolContext);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), { status: "completed", result: { module: "alpha", type: "declarations", methods: [
    { name: "read", description: read.description, kind: "read", parameters: read.inputSchema, resultSchema: read.outputSchema },
  ] } });
});

test("programmatic Services and empty operation maps derive no tools", () => {
  const { description, audits, clientFactory } = definition;
  const services = { chat, "manual-service": { description, audits, clientFactory }, "empty-service": { description, audits, clientFactory, operations: {} } };
  const { declarations } = captureConversationConfig({ ...options, services });
  assert.deepEqual(declarations, []);
  assert.throws(() => createConversationRunner({ ...options, services: { chat, "invalid-prefix": { ...definition, operations: { save: write } } } }), code("INVALID_ARGUMENT"));
});

test("construction rejects removed options and reserved derived write names", () => {
  const services = { chat, archive: { ...definition, operations: { save: write } } };
  const config = { ...options, services };
  assert.throws(() => createConversationRunner({ ...config, ...{ agent: undefined } }), code("INVALID_ARGUMENT"));
  for (const tools of [[], undefined]) {
    assert.throws(() => createConversationRunner({ ...config, ...{ tools } }), code("INVALID_ARGUMENT"));
  }
  assert.doesNotThrow(() => createConversationRunner(config));
  const writer = (method: string) => ({ ...definition, operations: { [method]: write } });
  for (const [service, method] of [["run", "code"], ["load", "api"]]) {
    assert.throws(() => createConversationRunner({ ...options, services: { chat, [service]: writer(method) } }), code("INVALID_ARGUMENT"));
  }
});

test("primary model rejects any operations member without reading it", () => {
  for (const operations of [{ read }, { save: write }, {}, undefined]) {
    assert.throws(() => captureConversationConfig({ ...options, services: { chat: { ...chat, operations } } }), code("INVALID_ARGUMENT"));
  }
  const model = Object.defineProperty({ ...chat }, "operations", { get() { assert.fail("unexpected getter call"); } });
  assert.throws(() => captureConversationConfig({ ...options, services: { chat: model } }), code("INVALID_ARGUMENT"));
});

test("Service and operation descriptions require nonblank well-formed Unicode and never invoke caller traps", () => {
  let traps = 0;
  const trap = () => { traps++; throw new Error("must not run"); };
  const hostile = (value: object) => new Proxy(value, { ownKeys: trap, getOwnPropertyDescriptor: trap, getPrototypeOf: trap, get: trap });
  for (const bad of [undefined, null, "", " \t", "\ud800", hostile({}), { toString: trap }]) {
    assert.throws(() => captureOperationRegistry({ source: { ...definition, description: bad } }), code("INVALID_ARGUMENT"));
    assert.throws(() => captureOperationRegistry({ source: { ...definition, operations: { read: { ...read, description: bad } } } }), code("INVALID_ARGUMENT"));
  }
  for (const bad of [hostile(definition), Object.defineProperty({ ...definition }, "description", { enumerable: true, get: trap }),
    { ...definition, operations: hostile(definition.operations) },
    { ...definition, operations: Object.defineProperty({}, "read", { enumerable: true, get: trap }) },
    { ...definition, operations: { read: Object.defineProperty({ ...read }, "description", { enumerable: true, get: trap }) } }]) {
    assert.throws(() => captureOperationRegistry({ source: bad }), code("INVALID_ARGUMENT"));
  }
  assert.equal(traps, 0);
});

test("write receiver and immutable operation schema survive mutation; one exact scoped attempt", async () => {
  const schema = { type: "object", properties: {}, additionalProperties: false } as const;
  const operation = { ...write, description: String(write.description), inputSchema: schema };
  let calls = 0;
  const receiver = { async save(args: object) { assert.equal(this, receiver); assert.ok(Object.isFrozen(args)); return ++calls; }, async [Symbol.asyncDispose]() {} };
  const service = createService({ description: "Synthetic writer", audits: {}, operations: { save: operation }, async clientFactory() { return receiver; } });
  const [tool] = capturedFixtureTools({ counter: service }).tools, binding = writeBindingFor(tool)!;
  assert.equal(binding.method.authority, operation);
  Reflect.set(schema, "additionalProperties", true); operation.description = "Late change";
  const context = {} as ToolContext;
  await assert.rejects(async () => tool.execute({}, context), code("INVALID_ARGUMENT"));
  const scope = new WriteInvocation(binding, {}, () => {}, async () => {}, async () => {});
  scope.attach(context);
  scope.addTargets("counter", new Map([["save", { owner: binding.owner, authority: operation, receiver, method: receiver.save, invoke: (...args) => Reflect.apply(receiver.save, receiver, args) }]]));
  assert.equal((await tool.execute({}, context)).result, 1);
  await assert.rejects(async () => tool.execute({}, context), code("INVALID_ARGUMENT"));
  assert.equal(calls, 1);
  await assert.rejects(async () => tool.execute({ extra: 1 }, {} as ToolContext), code("INVALID_ARGUMENT"));
});

test("construction rejects malformed operations and tool name collisions but admits ordinary dictionaries", () => {
  for (const operations of [{ [Symbol.asyncDispose]: write }, { save: { ...write, inputSchema: { type: "string" } as const } }, { save: { ...write, outputSchema: null } },
    { save: { ...write, inputSchema: { type: "object", properties: { field: { type: "invalid" } } } } }, { save: { ...write, execute: () => {} } },
    { [Symbol("save")]: write }, { "save\n": write }]) {
    assert.throws(() => captureOperationRegistry({ archive: { ...definition, operations } }), code("INVALID_ARGUMENT"));
  }
  const inputSchema = { type: "object", patternProperties: { ["^.*$"]: { type: "string" } } } as const;
  const { declarations: [dictionary] } = capturedFixtureTools({ archive: { ...definition, operations: { save: { ...write, inputSchema } } } });
  assert.deepEqual(structuredClone(dictionary.parameters), structuredClone(inputSchema));
  assert.equal(dictionary.strict, undefined);
  assert.throws(() => capturedFixtureTools({ foo_bar: { ...definition, operations: { save: write } }, foo: { ...definition, operations: { bar_save: write } } }), code("INVALID_ARGUMENT"));
});
