/** Operation capture is descriptor-safe and distinct from live Service admission. */
import assert from "node:assert/strict";
import test from "node:test";
import { Type } from "typebox";
import { defineService } from "@lychee-tools/contract";
import { captureOperationRegistry } from "../conversation/operations.ts";
import { agentBindingFor, AgentInvocation } from "../conversation/agent-binding.ts";
import type { ConversationToolContext } from "../index.ts";
import { capturedFixtureTools, fixtureAgent } from "./conversation/fixtures.ts";
import { code } from "./fixtures.ts";

const empty = Type.Object({}, { additionalProperties: false });
const read = { description: "Read the synthetic result.", kind: "read", inputSchema: empty, outputSchema: Type.Integer() } as const;
const write = { ...read, kind: "write" } as const;
const definition = { description: " Synthetic description — keep whitespace. ", operations: { read, save: write }, async createClient() {
  assert.fail("This factory must not run during capture");
} };

test("ordered read/write inventory derives names only from the registered keys", async () => {
  const { tools, declarations } = capturedFixtureTools({ archive: definition });
  assert.deepEqual(tools.map(t => [t.name, t.kind]), [["query", "read"], ["archive_save", "write"], ["load_api", "read"]]);
  assert.ok(declarations[0].description.includes(JSON.stringify(definition.description)));
  assert.doesNotMatch(declarations[0].description, /"name":"save"/);
  const result = await tools[2].execute({ module: "archive", methods: ["read"] }, {} as ConversationToolContext);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), { status: "completed", result: { module: "archive", type: "declarations", methods: [
    { name: "read", description: read.description, kind: "read", parameters: read.inputSchema, resultSchema: read.outputSchema },
  ] } });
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
    assert.throws(() => captureOperationRegistry({ source: bad }, fixtureAgent(["source"])), code("INVALID_ARGUMENT"));
  }
  assert.equal(traps, 0);
});

test("write receiver and immutable operation schema survive mutation; one exact scoped attempt", async () => {
  const schema = Type.Object({}, { additionalProperties: false });
  const operation = { ...write, description: String(write.description), inputSchema: schema };
  let calls = 0;
  const receiver = { save(args: object) { assert.equal(this, receiver); assert.ok(Object.isFrozen(args)); return ++calls; }, async [Symbol.asyncDispose]() {} };
  const service = defineService({ description: "Synthetic writer", operations: { save: operation }, async createClient() { return receiver; } });
  const [tool] = capturedFixtureTools({ counter: service }).tools, binding = agentBindingFor(tool)!;
  assert.equal(binding.method.authority, operation);
  Reflect.set(schema, "additionalProperties", true); operation.description = "Late change";
  const context = {} as ConversationToolContext;
  await assert.rejects(async () => tool.execute({}, context), code("INVALID_ARGUMENT"));
  const scope = new AgentInvocation(binding, {}, () => {}, async () => {}, async () => {});
  scope.attach(context);
  scope.addTargets("counter", new Map([["save", { owner: binding.owner, authority: operation, receiver, method: receiver.save as (...args: unknown[]) => unknown }]]));
  assert.equal((await tool.execute({}, context)).result, 1);
  await assert.rejects(async () => tool.execute({}, context), code("INVALID_ARGUMENT"));
  assert.equal(calls, 1);
  await assert.rejects(async () => tool.execute({ extra: 1 }, {} as ConversationToolContext), code("INVALID_ARGUMENT"));
});

test("construction rejects malformed operations and tool name collisions but admits ordinary dictionaries", () => {
  for (const operations of [{ [Symbol.asyncDispose]: write }, { save: { ...write, inputSchema: Type.String() } }, { save: { ...write, outputSchema: null } },
    { save: { ...write, inputSchema: Type.Unsafe({ type: "object", properties: { field: { type: "invalid" } } }) } }, { save: { ...write, execute: () => {} } },
    { [Symbol("save")]: write }, { "save\n": write }]) {
    assert.throws(() => captureOperationRegistry({ archive: { ...definition, operations } }, fixtureAgent(["archive"])), code("INVALID_ARGUMENT"));
  }
  const inputSchema = Type.Record(Type.String(), Type.String());
  const { declarations: [dictionary] } = capturedFixtureTools({ archive: { ...definition, operations: { save: { ...write, inputSchema } } } });
  assert.deepEqual(structuredClone(dictionary.parameters), structuredClone(inputSchema));
  assert.equal(dictionary.strict, undefined);
  for (const options of [fixtureAgent(["wrong"]), fixtureAgent(["archive", "archive"]), fixtureAgent(["archive"], { name: "archive_save" }), fixtureAgent(["archive"], { name: "load_api" })]) {
    assert.throws(() => capturedFixtureTools({ archive: definition }, options), code("INVALID_ARGUMENT"));
  }
  assert.throws(() => capturedFixtureTools({ foo_bar: { ...definition, operations: { save: write } }, foo: { ...definition, operations: { bar_save: write } } }), code("INVALID_ARGUMENT"));
});
