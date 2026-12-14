import { observedLevels } from "../logger.ts";
import { readSavedPrefix } from "./assertions.ts";

import { jobFailure, jobResult } from "./assertions.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { checkFixtureRecord as checkRunRecord } from "../record-check.ts";
import { fixtureWire } from "../record-view.ts";
import { code, fixture, job, rawRecords, saveRun } from "../fixtures.ts";

test("explicit business errors and attention are independent of natural-language text and terminal status", async t => {
  const f = await fixture(t);
  const run = jobResult(await f.runner.run(job(async (_services, log) => {
    await log.info("job.execution_failed", { event: "receipt_failed", attention: true });
    await log.error("optional step", { reason: "fixture" });
    await log.error("needs review");
  })));
  const entries = (await readSavedPrefix(f.runner, f.directory, run.runId))!;
  assert.equal(run.status, "completed"); assert.equal((await observedLevels(f.runner, run.runId)).error, 2);
  assert.deepEqual(entries.map(e => e.type), ["job.start", "job.log", "job.log", "job.log", "job.end"]);
  assert.equal(Object.hasOwn(entries[1], "attention"), false);
  assert.equal(Object.hasOwn(entries[2], "attention"), false);
  assert.equal(entries[3].type === "job.log" && (entries[3].level === "warning" || entries[3].level === "error"), true);
  assert(entries.every(entry => checkRunRecord(fixtureWire(entry))));
  await f.runner.rebuildJobResults(); assert.deepEqual(jobResult(await f.runner.getRunResult(run.runId)), run);
});

test("log kind options are safely captured and constrained to business errors", async t => {
  const f = await fixture(t); let getters = 0;
  for (const options of [{ type: "runner.error" }, { type: "llm.response" }, { type: "job.log", level: "error", attention: false },
    { get type() { getters++; return "job.log"; } }]) {
    const run = jobResult(await f.runner.run(job(async (_services, log) => {
      await assert.rejects(Reflect.apply(log.info, undefined, ["invalid", undefined, options]), code("INVALID_ARGUMENT", true));
    })));
    assert.equal(jobFailure(run)?.code, "RECORDING_FAILED");
    assert(!(await readSavedPrefix(f.runner, f.directory, run.runId))!.some(e => (e.type === "job.log" && e.level === "error")));
  }
  assert.equal(getters, 0);
});

test("native transaction UUID and duration survive the envelope adaptation with one identity location", async t => {
  const f = await fixture(t);
  const run = jobResult(await f.runner.run(job(async ({ storage }) => {
    await storage.read({});
    await storage.applyChanges({ changes: [] });
  })));
  const entries = (await readSavedPrefix(f.runner, f.directory, run.runId))!;
  const audits = entries.filter(e => ["storage.beforeTransaction", "storage.beforeCommit", "storage.afterTransaction"].includes(e.type));
  assert.equal(audits.length, 3);
  assert.equal(new Set(audits.map(e => e.callId)).size, 1);
  assert.match(audits[0].callId!, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  for (const entry of entries) {
    assert(checkRunRecord(fixtureWire(entry))); assert(!Object.hasOwn(entry, "elapsedMs"));
    if (entry.callId !== undefined) { assert.ok(entry.data && typeof entry.data === "object"); assert(!Object.hasOwn(entry.data, "callId")); }
  }
  const outcome = audits.at(-1)!;
  assert(outcome.type === "storage.afterTransaction");
  assert.equal(typeof outcome.data.elapsedMs, "number");
});

test("model source links must also be parseable HTTP URLs, including valid port ranges", () => {
  const entry = (url: string) => ({ runId: "rfixture", sequence: 1, at: "2026-01-01T00:00:00Z", type: "llm.response", callId: "c1",
    data: { operation: "search", metadata: { elapsedMs: 1 }, response: { status: "completed", output: null, sources: [{ title: "fixture", url }] } } });
  assert(checkRunRecord(fixtureWire(entry("https://example.test:443/"))));
  assert(checkRunRecord(fixtureWire(entry("https://example.test:99999/"))));
});

test("wall-clock rollback does not change record order or invent a duration", async t => {
  const f = await fixture(t), raw = rawRecords("clock-back");
  raw.push({ type: "job.log", level: "info", event: "later sequence, earlier clock" });
  raw.result[1].at = "2025-12-31T23:59:59Z";
  raw.push({ type: "job.end", status: "completed" });
  raw.result[2].at = "2025-12-31T23:59:59Z";
  await saveRun(f.directory, "clock-back", raw.result);
  assert.deepEqual(await readSavedPrefix(f.runner, f.directory, "clock-back"), raw.result);
  await f.runner.rebuildJobResults();
  assert.equal((jobResult(await f.runner.getRunResult("clock-back")))?.status, "completed");
  await f.runner.rebuildJobResults();
});

test("the reader rejects the former envelope rather than interpreting both formats", async t => {
  const f = await fixture(t);
  await saveRun(f.directory, "old-envelope", [{ runId: "old-envelope", sequence: 1, at: "2026-01-01T00:00:00Z",
    type: "job.start", jobId: "example", elapsedMs: 0 }]);
  await assert.rejects(readSavedPrefix(f.runner, f.directory, "old-envelope"), code("INVALID_DATA"));
  assert.equal(await f.runner.getRunResult("old-envelope"), null);
});
