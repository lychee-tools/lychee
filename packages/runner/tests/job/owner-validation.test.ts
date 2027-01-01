/** Generic audit persistence, registered summary sources and sticky recording faults. */
import assert from "node:assert/strict";
import { event, number, payload as auditPayload, text } from "../fixtures/audit-events.ts";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { hangGuardMs } from "../hang-guard.ts";
import { createJobRunner, rebuildJobResults } from "../../index.ts";
import type { ObservedJobs } from "../record-check.ts";

async function root(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "owner-validation-")));
  t.after(() => rm(dir, { recursive: true, force: true })); return dir;
}
async function read<Row extends { type: string }>(history: ObservedJobs<Row>, runId: string) {
  const rows = await Array.fromAsync(history.subscribeRecords({ runId, signal: AbortSignal.timeout(hangGuardMs) }));
  assert.equal(rows.at(-1)?.type, "job.end");
  return rows;
}

test("audit readers accept JSON facts without a Service registration or business interpretation", async t => {
  const recordDirectory = await root(t);
  const payload = { callId: "synthetic", unexpected: { zero: -0 } };
  const llm = { description: "Synthetic scoped test service.", audits: {
    "storage.afterTransaction": event("Recorded a synthetic fact with a reused event name.",
      auditPayload({ callId: text, unexpected: auditPayload({ zero: number }, ["zero"]) }, ["callId", "unexpected"])),
  }, async clientFactory(audit: import("@lychee-tools/contract").AuditCallback) {
    return { async emit() { await audit({ event: "storage.afterTransaction", payload }); }, async [Symbol.asyncDispose]() {} };
  } };
  const runner = createJobRunner({ recordDirectory, services: { llm } });
  const result = await runner.run({ jobId: "opaque", async execute({ llm }) { await llm.emit(); } });
  assert.equal(result.status, "completed");
  const reader = createJobRunner({ recordDirectory, services: {} });
  const rows = await read(reader, result.runId);
  assert.equal(rows.length, 3);
  assert(rows[1].type === "service.audit");
  assert.equal(rows[1].service, "llm");
  assert.deepEqual(rows[1].payload, payload);
  await assert.rejects(rebuildJobResults({ recordDirectory, services: {} }), { code: "INVALID_DATA" });
  await rebuildJobResults({ recordDirectory, services: { llm: { audits: llm.audits } } });
  assert.deepEqual(await reader.getRunResult(result.runId), result);
});
