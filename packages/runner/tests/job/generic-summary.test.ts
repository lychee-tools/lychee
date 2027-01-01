/** Service-owned pure reductions, independent maintenance and hostile finite-reader boundaries. */
import assert from "node:assert/strict";
import { event, number, payload as auditPayload } from "../fixtures/audit-events.ts";
import test from "node:test";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createJobRunner, rebuildJobResults, RunnerError } from "../../index.ts";
import type { AuditEntry, JsonValue, SummarizeAudit } from "@lychee-tools/contract";
import { fixture, code, rawRecords, saveRun } from "../fixtures.ts";
import { summaryLimits } from "../../result-summary.ts";
import { io } from "../../store/files.ts";
const clientFactory = async () => ({ async [Symbol.asyncDispose]() {} });
const service = <T extends JsonValue>(summarizeAudit: SummarizeAudit<T>) => ({ description: "Synthetic scoped test service.", audits: {}, clientFactory, summarizeAudit });
const opaque = { description: "Disposed the synthetic client." };
const markerAudits = { marker: event("Marked a test run.", auditPayload({ id: { type: "string" } }, ["id"])) };
const runJob = { jobId: "generic", async execute() {} };
const pathOf = (directory: string, runId: string) => join(directory, "jobs", "generic", runId + ".jsonl");

test("owner-filtered frozen narrow stream includes dispose audit, arbitrary names/keys, null, empty and absent functions", async t => {
  const f = await fixture(t); let called = 0;
  const original = JSON.parse('{"__proto__":{"polluted":true},"type":"business","nested":{"count":0},"constructor":{"failure":false}}'); original.nested.count = -0;
  const definitions = {
    "custom.model": { description: "Synthetic scoped test service.", audits: { "opaque.closed": event("Closed the client.", auditPayload({ nested: { type: "array", items: number } }, ["nested"])) }, clientFactory: async (audit: import("@lychee-tools/contract").AuditCallback) => ({ async [Symbol.asyncDispose]() { await audit({ event: "opaque.closed", payload: { nested: [-0] } }); } }),
      async summarizeAudit(this: void, records: AsyncIterable<AuditEntry>) {
        called++; assert.equal(this, undefined); assert.equal(arguments.length, 1);
        const seen = await Array.fromAsync(records); assert.equal(seen.length, 1);
        assert.deepEqual(Object.keys(seen[0]).sort(), ["event", "payload"]); assert.equal(seen[0].event, "opaque.closed");
        assert(Object.isFrozen(seen[0]) && Object.isFrozen(seen[0].payload));
        return original as JsonValue;
      } },
    empty: service(async records => { assert.deepEqual(await Array.fromAsync(records), []); return { zero: 0 }; }),
    nullable: service(async () => null),
    noStatistics: { description: "Synthetic scoped test service.", audits: {}, clientFactory },
  };
  const runner = createJobRunner({ recordDirectory: f.directory, services: definitions });
  const run = await runner.run(runJob);
  assert.deepEqual(Object.keys(run.summary), ["custom.model", "empty", "nullable"]); assert.equal(run.summary.nullable, null);
  assert(Object.is((run.summary["custom.model"] as { nested: { count: number } }).nested.count, -0));
  original.nested.count = 99; assert.notDeepEqual(run.summary["custom.model"], original); assert.equal(({} as { polluted?: boolean }).polluted, undefined);
  assert.deepEqual(await runner.getRunResult(run.runId), run); await runner.listJobs(); assert.equal(called, 1);
  const raw = await readFile(pathOf(f.directory, run.runId));
  assert.equal(JSON.parse(raw.toString().trim().split("\n").at(-1)!).type, "job.end");
  let factoryReads = 0;
  const maintenance = { ...definitions, "custom.model": { audits: definitions["custom.model"].audits, summarizeAudit: definitions["custom.model"].summarizeAudit,
    get clientFactory(): never { factoryReads++; throw new Error("must not inspect clientFactory"); } } };
  original.nested.count = -0;
  await rebuildJobResults({ recordDirectory: f.directory, services: maintenance });
  assert.equal(factoryReads, 0); assert.deepEqual(await runner.getRunResult(run.runId), run); assert.deepEqual(await readFile(pathOf(f.directory, run.runId)), raw);
});

test("all legal JSON scalar/array statistic values survive under their service key", async t => {
  const f = await fixture(t);
  for (const value of [null, -0, false, "", [], [3, null, { outcome: "business" }]] satisfies JsonValue[]) {
    const runner = createJobRunner({ recordDirectory: f.directory, services: { custom: service(async () => value) } });
    const result = await runner.run(runJob); assert.deepEqual(result.summary, { custom: value });
    assert.deepEqual(await runner.getRunResult(result.runId), result);
    await runner.rebuildJobResults(); assert.deepEqual(await runner.getRunResult(result.runId), result);
  }
});

for (const mode of ["empty", "early", "throw", "open-iterator", "break", "repeat"] as const) test(`statistics ${mode}: finite readers and cleanup, original terminal retained`, async t => {
  const f = await fixture(t); let retained: AsyncIterable<AuditEntry> | undefined, iterator: AsyncIterator<AuditEntry> | undefined;
  const runner = createJobRunner({ recordDirectory: f.directory, services: { custom: { description: "Synthetic scoped test service.", audits: { opaque }, clientFactory: async audit => ({ async [Symbol.asyncDispose]() { await audit({ event: "opaque" }); } }),
    async summarizeAudit(records: AsyncIterable<AuditEntry>) {
      retained = records;
      if (mode === "early" || mode === "break") for await (const fact of records) { assert.equal(fact.event, "opaque"); break; }
      if (mode === "open-iterator") { iterator = records[Symbol.asyncIterator](); await iterator.next(); }
      if (mode === "repeat") for (let pass = 0; pass < 16; pass++) assert.equal((await Array.fromAsync(records)).length, 1);
      if (mode === "throw") throw new Error("synthetic summary failure");
      return { independent: 2.5 };
    } } } });
  let runId = "";
  if (mode === "throw") await assert.rejects(runner.run(runJob), cause => { assert(RunnerError.is(cause)); assert.equal(cause.phase, "summarize_run"); runId = cause.runId!; return true; });
  else runId = (await runner.run(runJob)).runId;
  assert.throws(() => retained![Symbol.asyncIterator](), { code: "CONTEXT_CLOSED" });
  if (iterator) await assert.rejects(iterator.next(), { code: "CONTEXT_CLOSED" });
  const raw = await readFile(pathOf(f.directory, runId)); assert.equal(JSON.parse(raw.toString().trim().split("\n").at(-1)!).status, "completed");
  await rebuildJobResults({ recordDirectory: f.directory, services: { custom: { audits: { opaque }, summarizeAudit: async () => ({ repaired: true }) } } });
  assert.deepEqual(await readFile(pathOf(f.directory, runId)), raw);
});

const cyclic: Record<string, unknown> = {}; cyclic.self = cyclic;
let traps = 0;
const getter = Object.defineProperty({}, "value", { enumerable: true, get() { traps++; return 1; } });
const proxy = new Proxy({}, { ownKeys() { traps++; return []; } });
for (const [name, value] of Object.entries({ cyclic, function: { value() {} }, bigint: { value: BigInt(1) }, getter, proxy,
  infinite: Infinity, nan: NaN, sparse: Array(2), undefined: undefined, symbol: Symbol(),
  large: "x".repeat(summaryLimits.bytes), nodes: Array(summaryLimits.nodes).fill(0), unicode: "\ud800", deep: Array.from({ length: 129 }).reduce<unknown>(value => [value], 1) })) {
  test(`invalid statistic ${name} publishes no partial result and leaves original terminal/previous collection`, async t => {
    const f = await fixture(t); let broken = false, executes = 0, calls = 0;
    const runner = createJobRunner({ recordDirectory: f.directory, services: {
      first: service(async () => { calls++; return { valid: true }; }), second: service(async () => broken ? value as JsonValue : null),
    } });
    const job = { ...runJob, async execute() { executes++; } };
    const prior = await runner.run(job); const resultPath = join(f.directory, "results", "jobs", "generic.jsonl"), saved = await readFile(resultPath);
    broken = true; let runId = "";
    await assert.rejects(runner.run(job), cause => { assert(RunnerError.is(cause)); runId = cause.runId!; return true; });
    assert.deepEqual(await readFile(resultPath), saved); assert.equal(await runner.getRunResult(runId), null); assert.equal(executes, 2);
    const raw = await readFile(pathOf(f.directory, runId)); assert.equal(JSON.parse(raw.toString().trim().split("\n").at(-1)!).status, "completed");
    await assert.rejects(runner.rebuildJobResults()); assert.deepEqual(await readFile(resultPath), saved); assert.equal(executes, 2);
    broken = false; await runner.rebuildJobResults(); assert.equal((await runner.listRunResults()).length, 2);
    assert.deepEqual(await runner.getRunResult(prior.runId), prior); assert.deepEqual(await readFile(pathOf(f.directory, runId)), raw); assert.equal(traps, 0); assert(calls >= 4);
  });
}

test("whole mapping shares byte/node/depth budgets, including arbitrary service keys", async t => {
  const f = await fixture(t);
  const mappings: { first: ReturnType<typeof service>; second?: ReturnType<typeof service> }[] = [
    { first: service(async () => "a".repeat(500_000)), second: service(async () => "b".repeat(500_000)) },
    { first: service(async () => Array(50_000).fill(0)), second: service(async () => Array(50_000).fill(0)) },
    { first: service(async () => Array.from({ length: 128 }).reduce<JsonValue>(value => [value], 0)) },
  ];
  for (const definitions of mappings) {
    await assert.rejects(createJobRunner({ recordDirectory: f.directory, services: definitions }).run(runJob));
  }
  const name = "__proto__", definitions = Object.fromEntries([[name, service(async () => ({ constructor: { prototype: { safe: true } } }))]]);
  const runner = createJobRunner({ recordDirectory: f.directory, services: definitions }), run = await runner.run(runJob);
  assert(Object.hasOwn(run.summary, name)); assert.equal(Object.getPrototypeOf(run.summary), Object.prototype); assert.deepEqual(await runner.getRunResult(run.runId), run);
});

for (const corruption of ["bad-line", "terminal-suffix", "duplicate-end", "wrong-job", "unregistered"] as const) test(`prevalidation rejects ${corruption} before any statistics`, async t => {
  const f = await fixture(t), raw = rawRecords("synthetic", "generic");
  if (corruption === "unregistered") raw.push({ type: "service.audit", service: "retired", event: "opaque", payload: { type: "job.end" } });
  raw.push({ type: "job.end", status: "completed" });
  const path = await saveRun(f.directory, "synthetic", raw.result, "generic");
  if (corruption === "bad-line") await writeFile(path, "not json\n", { mode: 0o600 });
  if (corruption === "terminal-suffix") await appendFile(path, "partial");
  if (corruption === "duplicate-end") await appendFile(path, JSON.stringify({ ...raw.result[1], sequence: 3 }) + "\n");
  if (corruption === "wrong-job") await writeFile(path, (await readFile(path, "utf8")).replace('"generic"', '"other"'));
  let calls = 0;
  await assert.rejects(rebuildJobResults({ recordDirectory: f.directory, services: { custom: { audits: {}, summarizeAudit: async () => { calls++; return {}; } } } }), code("INVALID_DATA"));
  assert.equal(calls, 0);
  if (corruption === "unregistered") await rebuildJobResults({ recordDirectory: f.directory, services: { retired: { audits: { opaque: event("Recorded a test marker.", auditPayload({ type: { const: "job.end" } }, ["type"])) } } } });
});

test("a later run's statistic cannot mutate an earlier source before per-Job publication", async t => {
  const f = await fixture(t);
  for (const runId of ["a-first", "b-second"]) {
    const raw = rawRecords(runId, "generic");
    raw.push({ type: "service.audit", service: "custom", event: "marker", payload: { id: runId } });
    raw.push({ type: "job.end", status: "completed" }); await saveRun(f.directory, runId, raw.result, "generic");
  }
  const base = { recordDirectory: f.directory, services: { custom: { audits: markerAudits, summarizeAudit: async () => ({ valid: true }) } } };
  await rebuildJobResults(base); const resultPath = join(f.directory, "results", "jobs", "generic.jsonl"), saved = await readFile(resultPath);
  const readdir = io.readdir;
  t.mock.method(io, "readdir", async (...args: Parameters<typeof readdir>) => (await readdir(...args)).sort());
  const seen: string[] = [];
  await assert.rejects(rebuildJobResults({ recordDirectory: f.directory, services: { custom: { audits: markerAudits, async summarizeAudit(records: AsyncIterable<AuditEntry>) {
    for await (const fact of records) {
      const payload = fact.payload as { id: string }; seen.push(payload.id);
      if (payload.id === "b-second") await appendFile(pathOf(f.directory, "a-first"), " ");
    }
    return { valid: true };
  } } } }), code("IO_FAILED"));
  assert.deepEqual(seen, ["a-first", "b-second"]); assert.deepEqual(await readFile(resultPath), saved);
});

for (const mode of ["swallowed-read", "concurrent-iterators", "concurrent-next", "too-many-passes", "source-change", "close-failure", "non-promise", "proxy-promise"] as const) test(`hostile statistics ${mode} fail safely`, async t => {
  const f = await fixture(t); let caught = false;
  const callback: SummarizeAudit = mode === "non-promise" ? (() => ({})) as unknown as SummarizeAudit
    : mode === "proxy-promise" ? () => new Proxy(Promise.resolve({}), {}) : async records => {
    if (mode === "swallowed-read") t.mock.method(io, "read", async () => { throw new Error("SYNTHETIC_SUMMARY_READ"); });
    if (mode === "close-failure") { const close = io.close; t.mock.method(io, "close", async (handle: Parameters<typeof close>[0]) => { await close(handle); throw new Error("SYNTHETIC_SUMMARY_CLOSE"); }); }
    if (mode === "source-change") { const paths = await import("../../store/catalog.ts"); const [file] = await paths.runFiles(f.directory); await appendFile(file.path, " "); }
    try {
      if (mode === "concurrent-iterators") { records[Symbol.asyncIterator](); records[Symbol.asyncIterator](); }
      else if (mode === "concurrent-next") { const it = records[Symbol.asyncIterator](); await Promise.allSettled([it.next(), it.next()]); }
      else for (let pass = 0; pass < (mode === "too-many-passes" ? 17 : 1); pass++) await Array.fromAsync(records);
    } catch { caught = true; }
    return {};
  };
  const runner = createJobRunner({ recordDirectory: f.directory, services: { custom: service(callback) } });
  await assert.rejects(runner.run(runJob)); t.mock.restoreAll();
  if (mode === "swallowed-read" || mode === "concurrent-iterators" || mode === "too-many-passes") assert(caught);
});
