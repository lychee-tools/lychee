import type { FixtureRunSummary } from "../fixtures.ts";
import { recordsJsonl } from "../record-view.ts";
import { observedLevels } from "../logger.ts";
import { readSavedPrefix } from "./assertions.ts";

import { jobFailure, jobResult, jobResults } from "./assertions.ts";
import { auditEntry } from "../fixtures.ts";
import assert from "node:assert/strict";
import { recordView } from "../record-view.ts";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import test from "node:test";
import { audits, code, fixture, job, llmAudit, rawRecords, records, saveRun } from "../fixtures.ts";
import type { FixtureRecord as RunRecord } from "../record-check.ts";
import type { JobRunResult as RunResult } from "../../index.ts";

test("subscribeRecords replays the complete file, with business facts in job logs and a minimal end", async t => {
  const f = await fixture(t);
  const execution = jobResult(await f.runner.run(job(async (_services, log) => {
    await log.info("one", { original: true });
    await log.info("two");
    await log.info("three");
    await log.warning("four");
  })));
  const raw = await records(f.directory, "example", execution.runId);
  const entries = (await readSavedPrefix(f.runner, f.directory, execution.runId))!;
  assert.deepEqual(entries, raw);
  assert.deepEqual(entries.map(row => row.sequence), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(entries.map(row => row.type), ["job.start", "job.log", "job.log", "job.log", "job.log", "job.end"]);
  assert.ok(entries.every(entry => !Object.hasOwn(entry, "hasData") && !Object.hasOwn(entry, "schemaVersion")));
  const end = entries.at(-1)!;
  assert.deepEqual(end, raw.at(-1));
  assert.equal(Reflect.get(end, "type"), "job.end");
  assert.equal(Reflect.get(end, "status"), "completed");
  assert.ok(!Object.hasOwn(end, "result") && !Object.hasOwn(end, "failure"));
  const summary = (jobResult(await f.runner.getRunResult(execution.runId)))!;
  assert.equal(summary.status, "completed");
  assert.equal(((await observedLevels(f.runner, (summary).runId)).warning > 0), true);
  assert.equal(Object.hasOwn(summary, "noop"), false);
  assert.ok(!Object.hasOwn(summary, "result") && !Object.hasOwn(summary, "entries") && !Object.hasOwn(summary, "schemaVersion"));
});

test("valid raw fixtures cover every closed entry type with direct service data", async t => {
  const f = await fixture(t), raw = rawRecords("all-types"), llm = audits("shared-call");
  raw.push({ type: "job.log", level: "info", event: "ordinary", payload: { type: "log", source: "job", stage: "request", record: null } });
  raw.push({ type: "runner.log", level: "info", event: "diagnostic", payload: { source: "runner", attention: true } });
  raw.push(llmAudit(llm.before, "request"));
  raw.push(llmAudit(llm.after, "response"));
  raw.push({ ...auditEntry("gmail.request", { callId: "gmail-call", account: f.gmailAccount, operation: "search", request: { query: "fixture" } }) });
  raw.push({ ...auditEntry("gmail.response", { callId: "gmail-call", account: f.gmailAccount, operation: "search", response: { status: "completed", result: [] }, metadata: { elapsedMs: 1 } }) });
  raw.push({ ...auditEntry("storage.beforeTransaction", { callId: "storage-call", filePath: f.ledgerFile }) });
  raw.push({ ...auditEntry("storage.beforeCommit", { callId: "storage-call", filePath: f.ledgerFile, changed: false, sha256: "a".repeat(64) }) });
  raw.push({ ...auditEntry("storage.afterTransaction", { callId: "storage-call", filePath: f.ledgerFile, outcome: "unchanged", elapsedMs: 7 }) });
  raw.push({ type: "job.end", status: "completed" });
  await saveRun(f.directory, "all-types", raw.result);
  const entries = (await readSavedPrefix(f.runner, f.directory, "all-types"))!;
  assert.deepEqual(entries.map(entry => entry.type), ["job.start", "job.log", "runner.log", "llm.request", "llm.response", "gmail.request", "gmail.response", "storage.beforeTransaction", "storage.beforeCommit", "storage.afterTransaction", "job.end"]);
  assert.equal(Object.hasOwn(entries[9], "elapsedMs"), false);
  assert.equal((entries[9] as unknown as { data: { elapsedMs: number } }).data.elapsedMs, 7);
  await f.runner.rebuildJobResults();
  assert.equal((jobResult(await f.runner.getRunResult("all-types")))?.summary.storage.writeStats.commits, 0);
});

test("lists and raw entries return all matches beyond 200 rows, without pagination or payloads in summaries", async t => {
  const f = await fixture(t);
  for (let i = 0; i < 205; i++) {
    const raw = rawRecords(`run-${i}`);
    raw.push({ type: "job.log", level: "warning", event: "business issue" });
    raw.push({ type: "job.end", status: "completed" });
    await saveRun(f.directory, `run-${i}`, raw.result);
  }
  const raw = rawRecords("large");
  for (let i = 0; i < 203; i++) raw.push({ type: "job.log", level: "info", event: `row-${i}`, payload: { text: "x".repeat(1000) } });
  raw.push({ type: "job.log", level: "warning", event: "business detail", payload: { large: "y".repeat(10000) } });
  raw.push({ type: "job.end", status: "completed" });
  await saveRun(f.directory, "large", raw.result);
  const entries = (await readSavedPrefix(f.runner, f.directory, "large"))!;
  assert.equal(entries.length, 206);
  assert.deepEqual(entries, raw.result);
  await f.runner.rebuildJobResults();
  const runs = jobResults(await f.runner.listRunResults());
  assert.equal(runs.length, 206);
  assert.ok(runs.every(run => !("entries" in run) && !("result" in run)));
  await f.runner.rebuildJobResults();
  const jobs = await f.runner.listJobs();
  assert.equal(jobs[0].runCount, 206);
  assert.ok(jobs[0].latestResult && !("entries" in jobs[0].latestResult));
});

test("raw records retain original fields and time text, while summaries normalize time and copies remain independent", async t => {
  const f = await fixture(t), raw = rawRecords("original", "example", "2026-01-01T00:00:00Z");
  const special = JSON.parse('{"__proto__":{"value":1},"zero":0,"null":null,"false":false}');
  raw.push({ type: "job.log", level: "info", event: "original\nmessage", payload: special });
  raw.push({ type: "job.log", level: "warning", event: "attention marker", payload: { special } });
  raw.push({ type: "job.end", status: "completed" });
  const path = await saveRun(f.directory, "original", raw.result), before = await readFile(path);
  const entries = (await readSavedPrefix(f.runner, f.directory, "original"))!;
  assert.deepEqual(entries, raw.result);
  assert.equal(entries[0].at, "2026-01-01T00:00:00Z");
  await f.runner.rebuildJobResults();
  assert.equal((jobResult(await f.runner.getRunResult("original")))?.startedAt, "2026-01-01T00:00:00.000Z");
  entries[0].at = "changed";
  if (entries[1].type === "job.log") entries[1].payload = { changed: "local" };
  if (entries[2].type === "job.log") { entries[2].event = "changed locally"; entries[2].payload = { changed: "local" }; }
  assert.deepEqual(await readSavedPrefix(f.runner, f.directory, "original"), raw.result);
  await f.runner.rebuildJobResults();
  assert.equal(((await observedLevels(f.runner, (jobResult(await f.runner.getRunResult("original"))!).runId)).warning > 0), true);
  assert.deepEqual(await readFile(path), before);
});

test("raw queries preserve signed zero exactly as decoded from valid JSONL", async t => {
  const f = await fixture(t), raw = rawRecords("numbers");
  raw.push({ type: "job.log", level: "info", event: "numbers", payload: { signed: "NEGATIVE_ZERO", zero: 0, values: ["NEGATIVE_ZERO", 0, null, false] } });
  raw.push({ type: "job.end", status: "completed" });
  const path = await saveRun(f.directory, "numbers", raw.result);
  const text = (await readFile(path, "utf8")).replaceAll('"NEGATIVE_ZERO"', "-0");
  await writeFile(path, text);
  const decoded = text.trimEnd().split("\n").map(line => JSON.parse(line));
  assert.ok(Object.is(decoded[1].payload.signed, -0));
  assert.ok(Object.is(decoded[1].payload.values[0], -0));
  assert.deepEqual(await readSavedPrefix(f.runner, f.directory, "numbers"), decoded.map(recordView));
  await f.runner.rebuildJobResults();
  assert.equal(((await observedLevels(f.runner, (jobResult(await f.runner.getRunResult("numbers"))!).runId)).warning > 0), false);
  assert.deepEqual(await readFile(path, "utf8"), text);
});

test("the actual writer persists signed zero in nested business data and subscriptions preserve it", async t => {
  const f = await fixture(t);
  const result = jobResult(await f.runner.run(job(async (_services, log) => {
    await log.info("signed zero", { signed: -0, zero: 0, nested: [-0, { signed: -0 }] });
  })));
  const persisted = await records(f.directory, "example", result.runId);
  const delivered = await readSavedPrefix(f.runner, f.directory, result.runId);
  for (const row of [persisted[1], delivered[1]]) {
    assert.ok((row.type === "job.log" && row.level === "info"));
    const data = row.payload as { signed: number; zero: number; nested: [number, { signed: number }] };
    assert.ok(Object.is(data.signed, -0)); assert.ok(Object.is(data.zero, 0));
    assert.ok(Object.is(data.nested[0], -0)); assert.ok(Object.is(data.nested[1].signed, -0));
  }
});

test("failed runs expose failure in end and no business result", async t => {
  const f = await fixture(t);
  const execution = jobResult(await f.runner.run(job(async (_services, log) => { await log.info("before error"); throw new Error("PRIVATE_ERROR"); })));
  const entries = (await readSavedPrefix(f.runner, f.directory, execution.runId))!;
  assert.equal(entries[0].type, "job.start");
  const end = entries.at(-1)!;
  assert.ok(end.type === "job.end" && end.status === "failed");
  assert.equal(end.errorCode, "JOB_FAILED");
  assert.ok(!Object.hasOwn(end, "result"));
  const summary = (jobResult(await f.runner.getRunResult(execution.runId)))!;
  assert.equal(summary.status, "failed"); assert.equal(Object.hasOwn(summary, "noop"), false);
  assert.deepEqual(jobFailure(summary), (({ errorCode, errorMessage }) => ({ code: errorCode, message: errorMessage }))(end));
  assert.deepEqual(entries, await records(f.directory, "example", execution.runId));
});

test("an interrupted log remains absent until its entire line is observed", async t => {
  const f = await fixture(t), raw = rawRecords("partial");
  const path = await saveRun(f.directory, "partial", raw.result, "example", '{"type":"job.log"');
  assert.deepEqual(await readSavedPrefix(f.runner, f.directory, "partial"), raw.result);
  raw.push({ type: "job.log", level: "info", event: "completed line" });
  await writeFile(path, recordsJsonl(raw.result), { mode: 0o600 });
  assert.deepEqual(await readSavedPrefix(f.runner, f.directory, "partial"), raw.result);
  await f.runner.rebuildJobResults();
  assert.equal(jobResult(await f.runner.getRunResult("partial")), null);
  raw.push({ type: "job.end", status: "completed" });
  await appendFile(path, JSON.stringify(raw.result.at(-1)) + "\n");
  assert.equal(jobResult(await f.runner.getRunResult("partial")), null);
  await f.runner.rebuildJobResults();
  assert.equal(jobResult(await f.runner.getRunResult("partial"))?.status, "completed");
  await appendFile(path, "x");
  await assert.rejects(readSavedPrefix(f.runner, f.directory, "partial"), code("INVALID_DATA"));
  await assert.rejects(f.runner.rebuildJobResults(), code("INVALID_DATA"));
});

for (const status of ["completed", "failed"] as const) {
  test(`every truncated ${status} end keeps terminal status unobserved`, async t => {
    const f = await fixture(t), raw = rawRecords("terminal");
    raw.push({ type: "job.log", level: "info", event: "saved evidence" });
    const prefix = [...raw.result];
    raw.push(status === "completed"
      ? { type: "job.end", status }
      : { type: "job.end", status, errorCode: "JOB_FAILED", errorMessage: "Job failure" });
    const bytes = Buffer.from(JSON.stringify(raw.result.at(-1)) + "\n");
    const path = await saveRun(f.directory, "terminal", prefix);
    await f.runner.rebuildJobResults();
    const saved = Buffer.from(recordsJsonl(prefix));
    for (let length = 0; length < bytes.length; length++) {
      await writeFile(path, Buffer.concat([saved, bytes.subarray(0, length)]));
      assert.deepEqual(await readSavedPrefix(f.runner, f.directory, "terminal"), prefix, `prefix length ${length}`);
      assert.equal(jobResult(await f.runner.getRunResult("terminal")), null);
    }
    await writeFile(path, Buffer.concat([saved, bytes]));
    assert.deepEqual(await readSavedPrefix(f.runner, f.directory, "terminal"), raw.result);
    await f.runner.rebuildJobResults();
    const summary = (jobResult(await f.runner.getRunResult("terminal")))!;
    assert.equal(summary.status, status === "completed" ? "completed" : "failed"); assert.equal(Object.hasOwn(summary, "noop"), false);
  });
}

function typeContract(summary: RunResult<FixtureRunSummary>, entry: RunRecord) {
  if ("jobId" in summary) {
    // @ts-expect-error Runner results contain execution facts, not a Web attention policy
    void summary.attention;
  }
  // @ts-expect-error summaries expose explicit facts, not a noop classification
  void summary.noop;
  // @ts-expect-error summaries do not contain raw entries
  void summary.entries;
  // @ts-expect-error summaries do not contain the business result
  void summary.result;
  // @ts-expect-error the protocol has no version field
  void summary.schemaVersion;
  if (entry.type === "job.end" && entry.status === "completed") {
    entry.status satisfies "completed";
    // @ts-expect-error a successful end carries no business result
    void entry.result;
    // @ts-expect-error a successful end carries no failure
    void entry.data.failure;
  }
  if (entry.type === "job.end" && entry.status === "failed") {
    void (entry.errorCode satisfies string);
    // @ts-expect-error a failed end carries failure, not result
    void entry.result;
  }
}
void typeContract;
