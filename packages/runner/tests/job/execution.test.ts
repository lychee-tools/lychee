import type { Logger } from "../../index.ts";
import { observedLevels } from "../logger.ts";
import { liveRun, prefixLogs, readSavedPrefix } from "./assertions.ts";

import { jobFailure, jobResult, jobResults } from "./assertions.ts";
import assert from "node:assert/strict";
import { access, readdir, stat, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createJobRunner } from "../../index.ts";
import type { FixtureClients } from "../fixtures.ts";
import type { Job } from "../../index.ts";
import { code, fixture, job, records } from "../fixtures.ts";

test("complete configuration creates a lazy handle; invalid options and jobs never create history", async t => {
  const f = await fixture(t);
  const runner = createJobRunner({ ...f.options, services: {  } });
  assert.deepEqual(jobResults(await runner.listRunResults()), []);
  assert.equal(jobResult(await runner.getRunResult("missing")), null);
  await assert.rejects(readSavedPrefix(runner, f.directory, "missing"), code("NOT_FOUND"));
  assert.deepEqual(await runner.listJobs(), []);
  for (const key of ["recordDirectory", "services"] as const) {
    const options: Partial<typeof f.options> = { ...f.options }; delete options[key];
    assert.throws(() => createJobRunner(options as never), code("INVALID_ARGUMENT"));
  }
  await assert.rejects(f.runner.run(job(async () => {}, "../escape")), code("INVALID_ARGUMENT", false));
  await assert.rejects(access(f.directory), { code: "ENOENT" });
});

test("a run publishes start before execution and stores all output in exactly one JSONL", async t => {
  const f = await fixture(t);
  let retainedLog!: Logger;
  const payload = { count: 2, nested: { value: 1 } };
  const result = jobResult(await f.runner.run(job(async (deps, log) => {
    retainedLog = log;
    assert.ok(Object.isFrozen(deps));
    const live = await liveRun(f.directory);
    assert.equal(jobResult(await f.runner.getRunResult(live.runId)), null);
    assert.equal((await f.runner.listJobs())[0].runCount, 0);
    assert.deepEqual((await readSavedPrefix(f.runner, f.directory, live.runId))?.map(entry => entry.type), ["job.start"]);
    assert.deepEqual(await deps.storage.read({}), { procurements: [], transactions: [], fulfillments: [] });
    await log.info("First", { count: 1 });
    await log.info("Second");
    await log.info("No payload");
    await log.warning("Business fact", payload);
  })));
  assert.equal(result.status, "completed");
  const rows = await records(f.directory, "example", result.runId);
  assert.deepEqual(rows.map(r => r.type), ["job.start", "storage.read.request", "storage.read.response", "job.log", "job.log", "job.log", "job.log", "job.end"]);
  assert.deepEqual(rows.map(r => r.sequence), Array.from({ length: 8 }, (_, i) => i + 1));
  assert.deepEqual(rows.at(-1), { type: "job.end", runId: result.runId, sequence: 8, at: rows.at(-1)!.at, status: "completed" });
  assert.deepEqual(rows[6].payload, payload);
  assert.equal(rows[6].type, "job.log"); assert.equal(Object.hasOwn(rows[6], "attention"), false);
  assert.ok(rows.every(row => !Object.hasOwn(row, "schemaVersion") && !Object.hasOwn(row, "result")));
  assert.ok(rows.every(row => row.runId === result.runId));
  assert.deepEqual(await readdir(join(f.directory, "jobs", "example")), [`${result.runId}.jsonl`]);
  assert.equal((await stat(f.directory)).mode & 0o777, 0o700);
  assert.equal((await stat(join(f.directory, "jobs", "example", `${result.runId}.jsonl`))).mode & 0o777, 0o600);
  payload.count = 999; payload.nested.value = 999;
  const savedLogs = (await prefixLogs(f.runner, f.directory, result.runId)).filter(row => row.type === "job.log");
  assert.deepEqual(savedLogs.at(-1)?.payload, { count: 2, nested: { value: 1 } });
  const queried = jobResult(await f.runner.getRunResult(result.runId));
  assert.deepEqual(queried, result);
  assert.equal(((await observedLevels(f.runner, (queried).runId)).warning > 0), true);
  await assert.rejects(retainedLog.info("too late"), code("CONTEXT_CLOSED", true));
});

test("jobs receive registered services and a separate logger bound to its original run", async t => {
  const f = await fixture(t);
  let firstLog!: Logger;
  const first = jobResult(await f.runner.run({ jobId: "first", async execute(deps, log) {
    assert.equal(arguments.length, 2);
    assert.deepEqual(Object.keys(deps).sort(), ["gmail", "ledger", "llm", "messageBuffer", "receipts", "storage"]);
    assert.equal("runId" in deps, false); assert.ok(Object.isFrozen(deps));
    firstLog = log;
    await log.warning.call({ runId: "not-the-real-run" }, "first evidence", { value: 1 });
  } }));
  const before = await records(f.directory, "first", first.runId);
  const second = jobResult(await f.runner.run({ jobId: "second", async execute(_services, log) {
    assert.notEqual(log, firstLog);
    await assert.rejects(firstLog.info("late evidence"), error => {
      code("CONTEXT_CLOSED", true)(error);
      assert.equal((error as { runId: string }).runId, first.runId);
      return true;
    });
    await log.warning("second evidence", { value: false });
  } }));
  assert.equal(first.status, "completed"); assert.equal(second.status, "completed");
  assert.deepEqual(await records(f.directory, "first", first.runId), before);
  const logs = await prefixLogs(f.runner, f.directory, second.runId);
  assert.equal(logs.length, 1); assert.equal(logs[0].runId, second.runId); assert.ok(logs[0].type === "job.log"); assert.deepEqual(logs[0].payload, { value: false }); assert.equal(logs[0].level === "warning" || logs[0].level === "error", true);
  assert.throws(() => createJobRunner({ ...f.options, log: firstLog } as never), code("INVALID_ARGUMENT"));
});

test("logs capture values before yielding, preserve null/special keys, and drain forgotten awaits in order", async t => {
  const f = await fixture(t);
  const result = jobResult(await f.runner.run(job(async (_services, log) => {
    const data = JSON.parse('{"__proto__":{"value":1},"constructor":2}');
    void log.info("captured", data);
    data.__proto__.value = 99;
    for (let i = 0; i < 20; i++) void log.info(`message-${i}`, { i });
  })));
  const logs = (await prefixLogs(f.runner, f.directory, result.runId)).filter(l => l.type === "job.log");
  assert.equal(logs.length, 21);
  assert.deepEqual(logs.map(l => l.event), ["captured", ...Array.from({ length: 20 }, (_, i) => `message-${i}`)]);
  assert.deepEqual(logs[0].payload, JSON.parse('{"__proto__":{"value":1},"constructor":2}'));
});

test("job throws are recorded, use fixed failure text, and do not prevent subsequent jobs", async t => {
  const f = await fixture(t);
  let calls = 0;
  const first = jobResult(await f.runner.run(job(async (_services, log) => {
    calls++;
    await log.warning("applied earlier item", { written: true });
    throw new Error("PRIVATE_STACK_DETAIL");
  })));
  assert.equal(first.status, "failed");
  if (first.status === "failed") { assert.ok(jobFailure(first)); assert.equal(jobFailure(first).code, "JOB_FAILED"); assert.doesNotMatch(jobFailure(first).message, /PRIVATE/); }
  assert.equal(calls, 1);
  const values = await records(f.directory, "example", first.runId);
  assert.ok(JSON.stringify(values).includes("PRIVATE_STACK_DETAIL"));
  assert.equal((jobResult(await f.runner.getRunResult(first.runId)))?.status, "failed");
  const next = jobResult(await f.runner.run(job(async () => {}, "next")));
  assert.equal(next.status, "completed");
});

test("runtime return values are ignored, including non-JSON objects and accessors", async t => {
  const f = await fixture(t);
  let getterCalls = 0;
  const returned = Object.defineProperty({ circular: null as unknown }, "secret", { enumerable: true, get() { getterCalls++; throw new Error("must not inspect"); } });
  returned.circular = returned;
  const result = jobResult(await f.runner.run(job((async (_services: FixtureClients, log: Logger) => {
    await log.info("business facts only", { ok: true });
    return returned;
  }) as unknown as (services: Readonly<FixtureClients>, logger: Logger) => Promise<void>)));
  assert.equal(result.status, "completed");
  assert.equal(((await observedLevels(f.runner, (result).runId)).warning > 0), false);
  assert.equal(getterCalls, 0);
  assert.equal(JSON.stringify(await readSavedPrefix(f.runner, f.directory, result.runId)).includes("secret"), false);
  assert.deepEqual(jobResult(await f.runner.getRunResult(result.runId)), result);
});

test("invalid or swallowed log errors mark a run failed without poisoning subsequent runs", async t => {
  const f = await fixture(t);
  let getters = 0;
  const result = jobResult(await f.runner.run(job(async (_services, log) => {
    const getter = Object.defineProperty({}, "secret", { enumerable: true, get() { getters++; return 1; } });
    await assert.rejects(log.info("unsafe", getter), code("INVALID_ARGUMENT", true));
    void log.info("   ");
    await log.info("still a valid fact");
  })));
  assert.equal(getters, 0);
  assert.equal(result.status, "failed");
  if (result.status === "failed") assert.equal(jobFailure(result)?.code, "RECORDING_FAILED");
  assert.equal(jobFailure((jobResult(await f.runner.getRunResult(result.runId))))?.code, "RECORDING_FAILED");
  assert.equal((jobResults(await f.runner.listRunResults())).length, 1);
  assert.equal((jobResult(await f.runner.run(job(async () => {})))).status, "completed");
});

test("dependencies and job definitions are captured before async work; getters and proxies are rejected", async t => {
  const f = await fixture(t), options = { ...f.options };
  let getterCalls = 0;
  assert.throws(() => createJobRunner({ ...options, get recordDirectory() { getterCalls++; return f.directory; } }), code("INVALID_ARGUMENT"));
  assert.throws(() => createJobRunner(new Proxy(options, { get() { getterCalls++; } })), code("INVALID_ARGUMENT"));
  const runner = createJobRunner(options);
  options.services = {} as typeof options.services;
  options.recordDirectory = join(f.parent, "unused-logs");
  const target = job(async (dependencies, log) => {
    assert.deepEqual(await dependencies.storage.read({}), { procurements: [], transactions: [], fulfillments: [] });
    await log.warning("uses captured dependencies", { original: true });
  });
  const pending = runner.run(target);
  target.jobId = "replaced";
  target.execute = async () => { throw new Error("wrong function"); };
  const done = jobResult(await pending);
  assert.equal(done.status, "completed");
  assert.equal((jobResult(await runner.getRunResult(done.runId)))?.jobId, "example");
  await assert.rejects(access(options.recordDirectory), { code: "ENOENT" });
  await assert.rejects(runner.run(Object.defineProperty({ jobId: "bad" }, "execute", { enumerable: true, get() { getterCalls++; return () => {}; } }) as Job), code("INVALID_ARGUMENT", false));
  assert.equal(getterCalls, 0);
});

test("queries can execute while a job holds the run lock; another handle receives RUN_BUSY", async t => {
  const f = await fixture(t);
  let enter!: () => void, finish!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const hold = new Promise<void>(resolve => { finish = resolve; });
  const first = f.runner.run(job(async () => { enter(); await hold; }));
  await entered;
  const runId = (await liveRun(f.directory)).runId;
  const other = createJobRunner(f.options);
  await assert.rejects(other.run(job(async () => { throw new Error("must not run"); })), code("RUN_BUSY", false));
  assert.equal(jobResult(await other.getRunResult(runId)), null);
  assert.equal((jobResults(await other.listRunResults())).length, 0);
  finish(); jobResult(await first);
  assert.equal((jobResult(await other.run(job(async (_services, log) => { await log.warning("review", undefined); })))).status, "completed");
});

test("separate directories can run concurrently and same-name definitions execute the supplied object", async t => {
  const f = await fixture(t);
  const second = createJobRunner({ ...f.options, recordDirectory: join(f.parent, "other") });
  const first = jobResult(await f.runner.run(job(async (_services, log) => {
    const nested = jobResult(await second.run(job(async (_services, nestedLog) => { await nestedLog.warning("nested", { value: 2 }); })));
    assert.equal(nested.status, "completed");
    await log.warning("outer", { value: 1 });
  })));
  const next = jobResult(await f.runner.run(job(async (_services, log) => { await log.warning("next", { value: 3 }); })));
  assert.notEqual(first.runId, next.runId);
  const nextLog = (await prefixLogs(f.runner, f.directory, next.runId)).find(row => row.type === "job.log");
  assert.ok(nextLog?.type === "job.log"); assert.deepEqual(nextLog.payload, { value: 3 });
  assert.equal((jobResults(await f.runner.listRunResults())).length, 2);
  assert.ok((await readFile(join(f.directory, "jobs", "example", `${first.runId}.jsonl`), "utf8")).endsWith("\n"));
});
