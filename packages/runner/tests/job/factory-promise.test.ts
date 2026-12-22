/** Promise-only factory admission: no implicit object/thenable/Proxy assimilation. */
import assert from "node:assert/strict";
import { event, payload as auditPayload, text } from "../fixtures/audit-events.ts";
import test from "node:test";
import { createJobRunner, RunnerError } from "../../index.ts";
import type { AuditCallback, Service } from "@lychee-tools/contract";
import { fixture, code, runRecords } from "../fixtures.ts";

for (const kind of ["empty-object", "client-object", "thenable", "then-getter", "proxy-object", "proxy-promise", "promise-prototype"] as const) {
  test(`factory rejects ${kind} without assimilating it or executing the Job`, async t => {
    const f = await fixture(t); let traps = 0, executed = 0, disposed = 0, creates = 0;
    const client = { async read() { return "must not run"; }, async [Symbol.asyncDispose]() { disposed++; } };
    const values: Record<typeof kind, unknown> = {
      "empty-object": {}, "client-object": { client },
      "thenable": { then() { traps++; } },
      "then-getter": Object.defineProperty({}, "then", { enumerable: true, get() { traps++; throw new Error("must not execute"); } }),
      "proxy-object": new Proxy({ client }, { get() { traps++; throw new Error("trap"); }, getPrototypeOf() { traps++; throw new Error("trap"); } }),
      "proxy-promise": new Proxy(Promise.resolve({ client }), { get() { traps++; throw new Error("trap"); } }),
      "promise-prototype": Object.create(Promise.prototype),
    };
    const runner = createJobRunner({ recordDirectory: f.directory, services: { client: { description: "Synthetic scoped test service.", audits: {}, createClient: ((audit: AuditCallback) => {
      creates++; assert.equal(typeof audit, "function"); return values[kind];
    }) as Service<object>["createClient"] } } });
    assert.equal(creates, 0, "constructing a handle remains lazy");
    await assert.rejects(runner.run({ jobId: "bad-factory", async execute() { executed++; } }), cause => {
      code("INVALID_ARGUMENT", false)(cause); assert(RunnerError.is(cause)); assert(cause.runId); return true;
    });
    assert.equal(creates, 1); assert.equal(executed, 0); assert.equal(traps, 0); assert.equal(disposed, 0);
    assert.deepEqual(await runner.listRunResults(), []);
  });
}

test("a forwarding factory may return a pending native Promise without adding an async wrapper", async t => {
  const f = await fixture(t), gate = Promise.withResolvers<{ read(input: { key: string }): Promise<string>; [Symbol.asyncDispose](): Promise<void> }>();
  const entered = Promise.withResolvers<void>(); let calls = 0, executed = 0, disposed = 0, audit!: AuditCallback;
  const client = { async read(input: { key: string }) { await audit({ event: "client.response", payload: input }); return input.key; }, async [Symbol.asyncDispose]() { disposed++; await audit({ event: "client.closed" }); } };
  const runner = createJobRunner({ recordDirectory: f.directory, services: { client: { description: "Synthetic scoped test service.", audits: {
    "client.response": event("Read a synthetic key.", auditPayload({ key: text }, ["key"])),
    "client.closed": { description: "Disposed the client." },
  }, createClient: value => {
    calls++; audit = value; entered.resolve(); return gate.promise;
  } } } });
  assert.equal(calls, 0);
  const running = runner.run({ jobId: "pending-factory", async execute({ client }, logger) {
    executed++; assert.equal(await client.read({ key: "typed" }), "typed"); await logger.info("business");
  } });
  await entered.promise; assert.equal(calls, 1); assert.equal(executed, 0);
  gate.resolve(client); const result = await running;
  assert.ok("jobId" in result); assert.equal(result.status, "completed"); assert.equal(executed, 1); assert.equal(disposed, 1);
  const rows = await runRecords(runner, result.runId);
  assert.deepEqual(rows.map(row => row.type), ["job.start", "service.audit", "job.log", "service.audit", "job.end"]);
  assert.deepEqual(await runner.getRunResult(result.runId), result);
  await assert.rejects(audit({ event: "after.close" }), code("CONTEXT_CLOSED", true));
});
