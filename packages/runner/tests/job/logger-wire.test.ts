/** New wire shells are observed through the public SDK, without semantic test projections. */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, realpath } from "node:fs/promises";
import { createMessageBus } from "../fixtures/messages.ts";
import { createJobRunner } from "../../index.ts";
import { captureAuditDeclaration } from "../../audit-definitions.ts";
import { event, payload, text } from "../fixtures/audit-events.ts";
import { Writer } from "../../job/writer.ts";
import { fixture, job } from "../fixtures.ts";

test("business methods capture root event/payload, preserve nested type/-0, and cannot choose lifecycle or audit", async t => {
  const f = await fixture(t); let retained: import("../../index.ts").Logger;
  const run = await f.runner.run(job(async ({ ledger }, log) => {
    retained = log; assert.deepEqual(Object.keys(log).sort(), ["error", "info", "warning"]);
    const payload = { runId: "forged", sequence: -1, at: "not a timestamp", type: "job.end", nested: { type: "runner.log", zero: -0 } };
    const saved = log.info("llm.response", payload); payload.type = "mutated"; await saved;
    await log.warning("job.end"); await log.error("runner.log", { value: false });
    await ledger.sumAmounts({ amounts: [1, 2] });
  }));
  assert.ok("jobId" in run); assert.equal(run.status, "completed"); assert.equal(Object.hasOwn(run, "attention"), false);
  const controller = new AbortController(), rows: import("../../index.ts").JobRecord[] = [];
  const reader = createJobRunner({ recordDirectory: f.directory, services: {} });
  try { for await (const row of reader.subscribeRecords({ runId: run.runId, signal: controller.signal })) rows.push(row); }
  finally { controller.abort(); }
  assert.equal(rows.at(-1)?.type, "job.end");
  const info = rows[1]; assert.ok((info.type === "job.log" && info.level === "info") && info.payload && typeof info.payload === "object" && !Array.isArray(info.payload));
  assert.equal(info.event, "llm.response"); assert.equal(info.runId, run.runId); assert.equal(info.sequence, 2);
  assert.equal(info.payload.type, "job.end"); const nested = info.payload.nested;
  assert.ok(nested && typeof nested === "object" && !Array.isArray(nested)); assert.equal(nested.type, "runner.log"); assert.equal(Object.is(nested.zero, -0), true);
  assert.ok(rows[2].type === "job.log" && rows[2].level === "warning"); assert.ok(rows[3].type === "job.log" && rows[3].level === "error");
  const audits = rows.filter(row => row.type === "service.audit"); assert.equal(audits.length, 2);
  for (const audit of audits) {
    assert.equal(Object.hasOwn(audit, "callId"), false); assert.equal(Object.hasOwn(audit, "data"), false);
    assert.ok(audit.payload && typeof audit.payload === "object" && !Array.isArray(audit.payload)); assert.equal(typeof audit.payload.callId, "string");
  }
  await assert.rejects(retained!.info("old binding"), { code: "CONTEXT_CLOSED" });
});

test("opaque audit names and message observations never become lifecycle, model history or delivery", async t => {
  const f = await fixture(t); let delivered = 0;
  const bus = createMessageBus({ messageTypes: ["synthetic.changed"], handler() { delivered++; } });
  const options = f.withMessages(bus);
  const services = { ...options.services, counter: { description: "Synthetic scoped test service.", audits: {
    "job.end": event("Recorded an opaque test status.", payload({ status: text, type: text }, ["status", "type"])),
    "runner.log": { description: "Recorded a payload-free test event." },
  }, async clientFactory() { return { async [Symbol.asyncDispose]() {} }; } } };
  const reader = createJobRunner({ ...options, services });
  await mkdir(f.directory, { recursive: true, mode: 0o700 });
  const counter = captureAuditDeclaration(services.counter).validateAudit, messages = captureAuditDeclaration(services.messageBuffer).validateAudit;
  const writer = await Writer.create(await realpath(f.directory), "example", "opaque-run");
  try {
    await writer.audit("counter", { event: "job.end", payload: { status: "failed", type: "preserved" } }, counter);
    await writer.audit("counter", { event: "runner.log" }, counter);
    await writer.audit("messageBuffer", { event: "message.response", payload: { callId: "original-call", message: "synthetic.changed", outcome: "buffered" } }, messages);
    await writer.append({ type: "job.end", status: "completed" }); await writer.drain();
  } finally { await writer.close(); }
  await reader.rebuildJobResults(); const result = await reader.getRunResult("opaque-run"); assert.ok(result);
  assert.equal(result.status, "completed"); assert.equal(result.summary.llm.tokenUsage.requests, 0); assert.equal(delivered, 0);
  const controller = new AbortController(), types: string[] = [];
  try { for await (const row of reader.subscribeRecords({ runId: "opaque-run", signal: controller.signal })) types.push(row.type); }
  finally { controller.abort(); }
  assert.deepEqual(types, ["job.start", "service.audit", "service.audit", "service.audit", "job.end"]);
});
