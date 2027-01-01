import assert from "node:assert/strict";
import test from "node:test";
import type { ToolContext } from "../../conversation/tool-types.ts";
import { captureOperationResult } from "../../conversation/operation-result.ts";
import { writeBindingFor, WriteInvocation, methodValue } from "../../conversation/write-binding.ts";
import { capturedFixtureTools } from "./fixtures.ts";

function scoped(save: () => unknown) {
  const receiver = { save, async [Symbol.asyncDispose]() {} }, context = {} as ToolContext;
  const [tool] = capturedFixtureTools({ palette: { description: "Synthetic writer", audits: {}, operations: { save: { description: "Save", kind: "write", inputSchema: { type: "object", properties: {}, additionalProperties: false } as const, outputSchema: {} } }, async clientFactory() { return receiver; } } }).tools;
  const binding = writeBindingFor(tool)!, inv = new WriteInvocation(binding, {}, () => {}, async () => {}, async () => {});
  inv.attach(context);
  inv.addTargets("palette", new Map([["save", { owner: binding.owner, authority: binding.method.authority, receiver, method: save, invoke: () => captureOperationResult(methodValue(receiver, "save").call(receiver)) }]]));
  return async () => { try { return await tool.execute({}, context); } finally { inv.close(); } };
}

test("Native writer snapshots native Promise result before forwarding", async () => {
  const result = await scoped(async () => { const raw = { n: 1 }; queueMicrotask(() => queueMicrotask(() => { raw.n = 99; })); return raw; })();
  assert.deepEqual(structuredClone(result.result), { n: 1 });
});

test("Native writer never assimilates raw synchronous thenables or proxies", async () => {
  let calls = 0;
  const trap = () => { calls++; throw Error("Synthetic trap"); };
  for (const raw of [Object.defineProperty({}, "then", { enumerable: true, get: trap }), { then: trap }, new Proxy({}, { get: trap, ownKeys: trap })])
    await assert.rejects(scoped(() => raw));
  assert.equal(calls, 0);
});
