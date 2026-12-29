/** A pending clientFactory is a real serial barrier, not a concurrent batch or definition-identity cache. */
import assert from "node:assert/strict";
import test from "node:test";
import { createJobRunner } from "../../index.ts";
import type { AuditCallback } from "@lychee-tools/contract";
import { createMessageBus, messageAudits, type MessageBuffer } from "../fixtures/messages.ts";
import { fixture } from "../fixtures.ts";

test("creation awaits and binds each definition in configured key order before starting the next", async t => {
  const f = await fixture(t), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const order: string[] = [];
  t.after(() => release.resolve());
  const runner = createJobRunner({ recordDirectory: f.directory, services: {
    first: { description: "Synthetic scoped test service.", audits: {}, async clientFactory(this: void, audit) {
      assert.equal(this, undefined); assert.equal(arguments.length, 1); assert.equal(typeof audit, "function");
      order.push("first.create"); entered.resolve(); await release.promise; order.push("first.return");
      return { async [Symbol.asyncDispose]() { order.push("first[Symbol.asyncDispose]"); } };
    } },
    second: { description: "Synthetic scoped test service.", audits: {}, async clientFactory(this: void, audit) {
      assert.equal(this, undefined); assert.equal(arguments.length, 1); assert.equal(typeof audit, "function");
      assert.deepEqual(order, ["first.create", "first.return"]); order.push("second.create");
      return { async [Symbol.asyncDispose]() { order.push("second[Symbol.asyncDispose]"); } };
    } },
  } });
  assert.equal(order.length, 0);
  const running = runner.run({ jobId: "serial-definitions", async execute() { order.push("execute"); } });
  await entered.promise; await new Promise(resolve => setImmediate(resolve)); assert.deepEqual(order, ["first.create"]);
  release.resolve(); assert.equal((await running).status, "completed");
  assert.deepEqual(order, ["first.create", "first.return", "second.create", "execute", "first[Symbol.asyncDispose]", "second[Symbol.asyncDispose]"]);
});

test("independently owned Message Clients use original receivers, with failed-Job delivery and idempotent publication", async t => {
  const f = await fixture(t); let disposed = 0, delivered = 0, creates = 0, firstAudit!: AuditCallback;
  let client!: MessageBuffer<"changed">, raw!: MessageBuffer<"changed">;
  const bus = createMessageBus({ messageTypes: ["changed"], handler() { delivered++; } });
  const runner = createJobRunner({ recordDirectory: f.directory, services: {
    first: { description: "Synthetic scoped test service.", audits: messageAudits, async clientFactory(audit) {
      creates++; firstAudit = audit; raw = bus.createMessageBuffer({ audit });
      client = { add: raw.add, [Symbol.asyncDispose]() { assert.equal(this, client); disposed++; return raw[Symbol.asyncDispose](); } };
      return client;
    } },
    alias: { description: "Synthetic scoped test service.", audits: messageAudits, async clientFactory(audit) { creates++; assert.notEqual(audit, firstAudit); return bus.createMessageBuffer({ audit }); } },
  } });
  const result = await runner.run({ jobId: "aliased-buffer", async execute({ first, alias }) {
    assert.notEqual(first, alias); assert.ok(Object.isFrozen(first)); await first.add("changed"); throw new Error("synthetic business failure");
  } });
  assert.ok(result.status === "failed"); assert.equal(result.errorCode, "JOB_FAILED");
  assert.equal(creates, 2); assert.equal(disposed, 1); assert.equal(delivered, 1);
  assert.equal(raw[Symbol.asyncDispose](), bus.publish(raw)); await raw[Symbol.asyncDispose](); assert.equal(delivered, 1);
});
