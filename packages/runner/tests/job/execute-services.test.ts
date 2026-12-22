/** Real execution keeps project services, factory auditing and business logging separate. */
import assert from "node:assert/strict";
import { event, number, payload as auditPayload, text } from "../fixtures/audit-events.ts";
import test from "node:test";
import { createJobRunner, type Logger } from "../../index.ts";
import type { AuditCallback } from "@lychee-tools/contract";
import { fixture, code, runRecords } from "../fixtures.ts";

test("factory receives only an identity-bound audit function; execute gets the frozen business Logger", async t => {
  const f = await fixture(t), audits: AuditCallback[] = [], business: Logger[] = [];
  let creates = 0, calls = 0;
  const runner = createJobRunner({ recordDirectory: f.directory, services: { probe: { description: "Synthetic scoped test service.", audits: {
    "factory.created": event("Created a synthetic client.", auditPayload({ creates: number }, ["creates"])),
    "factory.observation": event("Recorded synthetic identity-like fields.",
      auditPayload({ runId: text, sequence: number, type: text, nested: auditPayload({ zero: number }, ["zero"]) }, ["runId", "sequence", "type", "nested"])),
  }, async createClient(this: void, audit) {
    assert.equal(this, undefined); assert.equal(arguments.length, 1); creates++; audits.push(audit);
    assert.equal(typeof audit, "function"); assert.deepEqual(Object.keys(audit), []);
    for (const key of ["info", "warning", "error", "audit"]) assert.equal(key in audit, false);
    await audit({ event: "factory.created", payload: { creates } }); return { async [Symbol.asyncDispose]() {} };
  } } } });
  for (let i = 0; i < 2; i++) {
    const result = await runner.run({ jobId: "separate-parameters", async execute(services, logger) {
      calls++; assert.equal(arguments.length, 2);
      assert.deepEqual(Object.keys(services), ["probe"]); assert.ok(Object.isFrozen(services));
      assert.equal("log" in services, false); assert.equal("messageBuffer" in services, false);
      assert.deepEqual(Object.keys(logger).sort(), ["error", "info", "warning"]); assert.ok(Object.isFrozen(logger));
      assert.equal("audit" in logger, false); assert.notEqual(logger, audits[i]);
      assert.equal(this, undefined);
      if (i) {
        assert.notEqual(logger, business[i - 1]); assert.notEqual(audits[i], audits[i - 1]);
        await assert.rejects(business[i - 1].warning("old handle"), code("CONTEXT_CLOSED", true));
        await assert.rejects(audits[i - 1]({ event: "old.audit" }), code("CONTEXT_CLOSED", true));
      }
      business.push(logger);
      const { info } = logger; await info.call({ runId: "forged" }, "bound to this run", { i });
      const payload = { runId: "forged", sequence: -1, type: "business.type", nested: { zero: -0 } };
      const saved = Reflect.apply(audits[i], { runId: "forged" }, [{ event: "factory.observation", payload }]); payload.type = "mutated"; await saved;
    } });
    assert.ok("jobId" in result); assert.equal(result.status, "completed");
    const rows = await runRecords(runner, result.runId);
    assert.deepEqual(rows.map(row => row.type), ["job.start", "service.audit", "job.log", "service.audit", "job.end"]);
    assert.ok(rows.every((row, index) => row.runId === result.runId && row.sequence === index + 1));
    const observation = rows[3]; assert.ok(observation.type === "service.audit");
    const payload = observation.payload as { type: string; nested: { zero: number } };
    assert.equal(payload.type, "business.type"); assert(Object.is(payload.nested.zero, -0));
    await assert.rejects(business[i].error("late"), error => {
      code("CONTEXT_CLOSED", true)(error); assert.ok(error && typeof error === "object" && "runId" in error); assert.equal(error.runId, result.runId); return true;
    });
    await assert.rejects(audits[i]({ event: "late.audit" }), code("CONTEXT_CLOSED", true));
    assert.deepEqual(await runner.getRunResult(result.runId), result);
  }
  assert.equal(creates, 2); assert.equal(calls, 2);
});

for (const fails of [false, true]) test(`a disposable service named log cannot replace the Logger (Job fails=${fails})`, async t => {
  const f = await fixture(t); let disposed = 0, serviceCalls = 0, retained!: AuditCallback, business!: Logger;
  const runner = createJobRunner({ recordDirectory: f.directory, services: { log: { description: "Synthetic scoped test service.", audits: {
    "custom.response": event("Echoed a synthetic key.", auditPayload({ key: text }, ["key"])),
    "custom.closed": event("Closed the client.", auditPayload({ zero: number }, ["zero"])),
  }, async createClient(audit) {
    retained = audit;
    const client = {
      async info(input: { key: string }): Promise<string> {
        assert.equal(this, client); serviceCalls++; await audit({ event: "custom.response", payload: input }); return input.key;
      },
      async [Symbol.asyncDispose]() {
        assert.equal(this, client); disposed++;
        await assert.rejects(business.info("closed before disposal"), code("CONTEXT_CLOSED", true));
        await audit({ event: "custom.closed", payload: { zero: -0 } });
      },
    };
    return client;
  } } } });
  const result = await runner.run({ jobId: "log-service", async execute(services, logger) {
    business = logger;
    assert.equal(arguments.length, 2); assert.deepEqual(Object.keys(services), ["log"]); assert.ok(Object.isFrozen(services.log)); assert.notEqual(services.log, logger);
    assert.deepEqual(Object.keys(logger).sort(), ["error", "info", "warning"]); assert.equal("audit" in logger, false);
    assert.equal(await services.log.info({ key: "service" }), "service");
    await logger.info("business Logger", { from: "second parameter" });
    if (fails) throw new Error("ORIGINAL_JOB_FAILURE");
  } });
  assert.ok("jobId" in result); assert.equal(result.status, fails ? "failed" : "completed");
  if (result.status === "failed") assert.equal(result.errorCode, "JOB_FAILED");
  assert.equal(disposed, 1); assert.equal(serviceCalls, 1);
  const rows = await runRecords(runner, result.runId);
  assert.equal(rows.filter(row => (row.type === "job.log" && row.level === "info")).length, 1);
  assert.ok(rows.some(row => row.type === "service.audit" && row.event === "custom.response"));
  assert.ok(rows.some(row => row.type === "service.audit" && row.event === "custom.closed"));
  if (fails) assert.match(JSON.stringify(rows), /ORIGINAL_JOB_FAILURE/);
  assert.equal(rows.at(-1)?.type, "job.end"); assert.deepEqual(await runner.getRunResult(result.runId), result);
  await assert.rejects(retained({ event: "after disposal" }), code("CONTEXT_CLOSED", true));
});
