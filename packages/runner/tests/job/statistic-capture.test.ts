/** Definition capability capture is separate from factory execution and unrelated metadata. */
import assert from "node:assert/strict";
import test from "node:test";
import { createJobRunner, rebuildJobResults } from "../../index.ts";
import type { AuditEntry } from "@lychee-tools/contract";
import { fixture, code } from "../fixtures.ts";

for (const kind of ["getter", "proxy", "undefined", "nonfunction"] as const) test(`statistics member ${kind} rejects synchronously with zero caller callbacks`, async t => {
  const f = await fixture(t); let traps = 0;
  const definition: Record<string, unknown> = { description: "Synthetic scoped test service.", audits: {}, clientFactory: async () => ({ async [Symbol.asyncDispose]() {} }) };
  const trap = () => { traps++; throw new Error("must not execute"); };
  if (kind === "getter") Object.defineProperty(definition, "summarizeAudit", { enumerable: true, get: trap });
  else definition.summarizeAudit = kind === "proxy" ? new Proxy(async () => null, { apply: trap, get: trap, ownKeys: trap }) : kind === "undefined" ? undefined : 3;
  assert.throws(() => createJobRunner({ recordDirectory: f.directory, services: { custom: definition } } as never), code("INVALID_ARGUMENT"));
  assert.throws(() => rebuildJobResults({ recordDirectory: f.directory, services: { custom: definition } } as never), code("INVALID_ARGUMENT"));
  assert.equal(traps, 0);
});

test("capabilities are captured once, with unread/unfrozen metadata and no maintenance factory access", async t => {
  const f = await fixture(t); let called = 0, traps = 0, created = 0;
  const trap = () => { traps++; throw new Error("unread metadata"); };
  const metadata = new Proxy({}, { get: trap, ownKeys: trap, getPrototypeOf: trap });
  const definition = { description: "Synthetic scoped test service.", audits: {}, metadata, self: null as object | null,
    clientFactory: async () => { created++; return { async [Symbol.asyncDispose]() {} }; },
    async summarizeAudit(this: void, records: AsyncIterable<AuditEntry>) { called++; assert.equal(this, undefined); assert.equal(arguments.length, 1); assert.deepEqual(await Array.fromAsync(records), []); return { original: -0 }; },
  };
  definition.self = definition;
  Object.defineProperty(definition, "ignored", { enumerable: true, get: trap }); Object.defineProperty(definition, Symbol(), { value: metadata });
  const services = { custom: definition }, runner = createJobRunner({ recordDirectory: f.directory, services });
  const captured = definition.summarizeAudit;
  definition.clientFactory = async () => { throw new Error("replaced factory"); };
  definition.summarizeAudit = async () => { throw new Error("replaced statistic"); };
  const run = await runner.run({ jobId: "capture", async execute() {} }); assert(Object.is(run.summary.custom.original, -0));
  assert.equal(called, 1); assert.equal(created, 1); assert.equal(traps, 0); assert.equal(Object.isFrozen(definition), false);
  const factoryProxy = new Proxy(async () => { throw new Error("never called"); }, { get: trap, getPrototypeOf: trap, apply: trap });
  await rebuildJobResults({ recordDirectory: f.directory, services: {
    custom: { audits: {}, description: "Synthetic scoped test service.", clientFactory: factoryProxy, summarizeAudit: captured, metadata },
    retired: { audits: {}, description: "Synthetic scoped test service.", metadata, get clientFactory(): unknown { return trap(); } },
    opaque: { audits: {}, description: "Synthetic scoped test service.", clientFactory: metadata, otherMetadata: metadata },
    declared: { audits: {}, metadata },
  } });
  assert.equal(called, 2); assert.equal(created, 1); assert.equal(traps, 0); assert.deepEqual(await runner.getRunResult(run.runId), run);
});

test("statistics are sequential in registration order and cannot deliver facts after returning", async t => {
  const f = await fixture(t), order: string[] = [];
  let firstInput: AsyncIterable<AuditEntry> | undefined, firstIterator: AsyncIterator<AuditEntry> | undefined;
  const runner = createJobRunner({ recordDirectory: f.directory, services: {
    first: { description: "Synthetic scoped test service.", audits: {}, clientFactory: async () => ({ async [Symbol.asyncDispose]() {} }), async summarizeAudit(records) {
      firstInput = records; firstIterator = records[Symbol.asyncIterator](); order.push("first"); return 0;
    } },
    second: { description: "Synthetic scoped test service.", audits: {}, clientFactory: async () => ({ async [Symbol.asyncDispose]() {} }), async summarizeAudit() {
      assert.throws(() => firstInput![Symbol.asyncIterator](), { code: "CONTEXT_CLOSED" });
      await assert.rejects(firstIterator!.next(), { code: "CONTEXT_CLOSED" }); order.push("second"); return false;
    } },
  } });
  const run = await runner.run({ jobId: "sequence", async execute() {} }); assert.deepEqual(order, ["first", "second"]); assert.deepEqual(run.summary, { first: 0, second: false });
});
