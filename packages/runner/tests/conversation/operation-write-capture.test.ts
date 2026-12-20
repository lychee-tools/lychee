import assert from "node:assert/strict";
import test from "node:test";
import { Type } from "typebox";
import type { ConversationToolContext } from "../../index.ts";
import { writeBindingFor, WriteInvocation, methodValue } from "../../conversation/write-binding.ts";
import { capturedFixtureTools } from "./fixtures.ts";

function scoped(save: () => unknown) {
  const receiver = { save, async [Symbol.asyncDispose]() {} }, context = {} as ConversationToolContext;
  const [tool] = capturedFixtureTools({ palette: { description: "Synthetic writer", operations: { save: { description: "Save", kind: "write", inputSchema: Type.Object({}, { additionalProperties: false }), outputSchema: Type.Unknown() } }, async createClient() { return receiver; } } }).tools;
  const binding = writeBindingFor(tool)!, inv = new WriteInvocation(binding, {}, () => {}, async () => {}, async () => {});
  inv.attach(context);
  inv.addTargets("palette", new Map([["save", { owner: binding.owner, authority: binding.method.authority, method: methodValue(receiver, "save"), receiver }]]));
  return async () => { try { return await tool.execute({}, context); } finally { inv.close(); } };
}

test("Native writer snapshots synchronous result before microtask", async () => {
  const result = await scoped(() => { const raw = { n: 1 }; queueMicrotask(() => { raw.n = 99; }); return raw; })();
  assert.deepEqual(structuredClone(result.result), { n: 1 });
});

test("Native writer never assimilates raw synchronous thenables or proxies", async () => {
  let calls = 0;
  const trap = () => { calls++; throw Error("Synthetic trap"); };
  for (const raw of [Object.defineProperty({}, "then", { enumerable: true, get: trap }), { then: trap }, new Proxy({}, { get: trap, ownKeys: trap })])
    await assert.rejects(scoped(() => raw));
  assert.equal(calls, 0);
});
