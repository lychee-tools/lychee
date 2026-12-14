import { observedLevels } from "../logger.ts";
import { liveRun, prefixFacts, prefixLogs, readSavedPrefix } from "./assertions.ts";

import { jobFailure, jobResult, jobResults } from "./assertions.ts";
import assert from "node:assert/strict";
import type { FileHandle } from "node:fs/promises";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { testGuardMs } from "../hang-guard.ts";
import { llmClient } from "../fixtures/services.ts";
import { io } from "../../store/files.ts";
import { code, fakeFactory, fixture, job, rawRecords, records, request, saveRun, isRawJobPath } from "../fixtures.ts";

for (const mechanism of ["stringify", "buffer"]) {
  test(`synchronous log encoding failure (${mechanism}) blocks later logs and leaves continuous, queryable failure history`, async t => {
    const f = await fixture(t);
    let armed = false;
    if (mechanism === "stringify") {
      const stringify = JSON.stringify;
      t.mock.method(JSON, "stringify", (value: unknown, ...args: unknown[]) => {
        if (armed && value && typeof value === "object" && "type" in value && value.type === "job.log" && "level" in value && value.level === "info"
          && "event" in value && value.event === "encoding fails") throw new RangeError("PRIVATE_SERIALIZATION_LIMIT");
        return Reflect.apply(stringify, JSON, [value, ...args]);
      });
    } else {
      const from = Buffer.from;
      t.mock.method(Buffer, "from", (...args: unknown[]) => {
        if (armed && typeof args[0] === "string" && args[0].includes('"event":"encoding fails"')) throw new RangeError("PRIVATE_BUFFER_LIMIT");
        return Reflect.apply(from, Buffer, args);
      });
    }
    const result = jobResult(await f.runner.run(job(async (_services, log) => {
      armed = true;
      let originalFailure: unknown;
      await assert.rejects(log.info("encoding fails", { ordinary: "valid JSON" }), cause => {
        code("INVALID_ARGUMENT", true)(cause); originalFailure = cause; return true;
      });
      await assert.rejects(log.info("later valid evidence"), cause => cause === originalFailure);
    })));
    assert.equal(result.status, "failed");
    if (result.status === "failed") assert.equal(jobFailure(result)?.code, "RECORDING_FAILED");
    const lines = await records(f.directory, "example", result.runId);
    assert.deepEqual(lines.map(r => r.sequence), [1, 2, 3]);
    assert.deepEqual(lines.map(r => r.type), ["job.start", "runner.log", "job.end"]);
    assert.ok(lines[1].type === "runner.log"); assert.equal(lines[1].event, "records.save_failed");
    assert.match(JSON.stringify(lines[1].payload), /PRIVATE_SERIALIZATION_LIMIT|PRIVATE_BUFFER_LIMIT/);
    assert.equal((jobResult(await f.runner.getRunResult(result.runId)))?.status, "failed");
    assert.equal((jobResults(await f.runner.listRunResults())).length, 1);
    assert.equal((await f.runner.listJobs({ jobId: "example" }))[0].latestResult!.summary.llm.tokenUsage.requests, 0);
    assert.ok((await prefixLogs(f.runner, f.directory, result.runId)).every(entry => entry.type !== "job.log"));
    assert.doesNotMatch(JSON.stringify(lines), /later valid evidence/);
  });
}

for (const mechanism of ["stringify", "buffer"]) {
  test(`end encoding failure (${mechanism}) retains evidence but exposes neither result nor terminal state`, async t => {
    const f = await fixture(t), stringify = JSON.stringify, from = Buffer.from;
    let runId = "", calls = 0;
    const mock = mechanism === "stringify"
      ? t.mock.method(JSON, "stringify", (value: unknown, ...args: unknown[]) => {
        if (value && typeof value === "object" && "type" in value && value.type === "job.end") throw new RangeError("PRIVATE_END_ENCODING");
        return Reflect.apply(stringify, JSON, [value, ...args]);
      })
      : t.mock.method(Buffer, "from", (...args: unknown[]) => {
        if (typeof args[0] === "string" && args[0].includes('"type":"job.end"')) throw new RangeError("PRIVATE_END_BUFFER");
        return Reflect.apply(from, Buffer, args);
      });
    await assert.rejects(f.runner.run(job(async (_services, log) => {
      runId = (await liveRun(f.directory)).runId; calls++;
      await log.info("saved evidence");
    })), code("IO_FAILED", true));
    mock.mock.restore();
    assert.equal(calls, 1);
    const entries = (await readSavedPrefix(f.runner, f.directory, runId))!;
    assert.deepEqual(entries.map(entry => entry.type), ["job.start", "job.log"]);
    assert.deepEqual(entries.map(entry => entry.sequence), [1, 2]);
    assert.doesNotMatch(JSON.stringify(entries), /PRIVATE_RESULT/);
    assert.equal(jobResult(await f.runner.getRunResult(runId)), null);
    assert.equal((jobResult(await f.runner.run(job(async () => {})))).status, "completed");
  });
}

test("log payloads are captured before draining pending log IO", { timeout: testGuardMs }, async t => {
  const f = await fixture(t), write = io.write;
  let entered!: () => void, release!: () => void;
  const blocked = new Promise<void>(resolve => { entered = resolve; });
  const hold = new Promise<void>(resolve => { release = resolve; });
  t.after(() => release());
  t.mock.method(io, "write", async (handle: FileHandle, bytes: Buffer) => {
    if (bytes.toString().includes('"event":"pending log"')) { entered(); await hold; }
    return write(handle, bytes);
  });
  const value = { nested: { count: 1 } };
  const pending = f.runner.run(job(async (_services, log) => { void log.warning("pending log", value); }));
  await blocked;
  await new Promise<void>(resolve => setImmediate(resolve));
  value.nested.count = 99;
  release();
  const execution = jobResult(await pending);
  assert.ok(execution.status === "completed");
  const saved = (await prefixLogs(f.runner, f.directory, execution.runId)).find(row => row.type === "job.log");
  assert.ok(saved?.type === "job.log"); assert.deepEqual(saved.payload, { nested: { count: 1 } });
  assert.deepEqual(jobResult(await f.runner.getRunResult(execution.runId)), execution);
});

for (const stage of ["request", "response"] as const) {
  for (const operation of ["write", "sync"] as const) {
    test(`LLM ${stage} audit ${operation} failure prevents replay and remains fatal when swallowed`, async t => {
      const f = await fixture(t), state = { factories: 0, sends: 0 }, write = io.write, sync = io.sync;
      t.mock.method(llmClient, "create", fakeFactory(state, { inputTokens: 30, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 }));
      const runner = f.runner;
      let syncFd: number | undefined, failures = 0;
      const writes = t.mock.method(io, "write", async (handle: FileHandle, bytes: Buffer) => {
        if (bytes.toString().includes(`"event":"llm.${stage}"`)) {
          if (operation === "write") { failures++; throw new Error("PRIVATE_AUDIT_WRITE"); }
          syncFd = handle.fd;
        }
        return write(handle, bytes);
      });
      const syncs = t.mock.method(io, "sync", async (handle: FileHandle) => {
        if (handle.fd === syncFd) { failures++; throw new Error("PRIVATE_AUDIT_SYNC"); }
        return sync(handle);
      });
      let runId = "";
      await assert.rejects(runner.run(job(async ({ llm }) => {
        runId = (await liveRun(f.directory)).runId;
        await assert.rejects(llm.generate(request), code("IO_FAILED", true));
      })), code("IO_FAILED", true));
      assert.equal(failures, 1);
      assert.equal(state.sends, stage === "request" ? 0 : 1);
      writes.mock.restore(); syncs.mock.restore();
      const saved = jobResult(await runner.getRunResult(runId));
      assert.equal(saved, null);
      assert.ok(!(await readFile(join(f.directory, "jobs", "example", `${runId}.jsonl`), "utf8")).includes('"type":"job.end"'));
      if (stage === "response" && operation === "sync") assert.deepEqual((await prefixFacts(runner, f.directory, runId)).tokenUsage, { requests: 1, incompleteRequests: 0, inputTokens: 30, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 });
      assert.equal((jobResult(await runner.run(job(async () => {})))).status, "completed");
    });
  }
}

for (const target of ["writer", "lock"]) {
  test(`${target} close acknowledgement failure reports IO while preserving committed facts and releasing resources`, async t => {
    const f = await fixture(t), open = io.open, close = io.close, handles = new Map<number, string>();
    const opens = t.mock.method(io, "open", async (...args: Parameters<typeof io.open>) => {
      const handle = await open(...args); handles.set(handle.fd, String(args[0])); return handle;
    });
    let injected = false;
    const closes = t.mock.method(io, "close", async (handle: FileHandle) => {
      const path = handles.get(handle.fd)!;
      await close(handle);
      if (!injected && (target === "writer" ? isRawJobPath(path) && path.endsWith(".tmp") : path.endsWith("jobs.lock"))) {
        injected = true;
        throw new Error("PRIVATE_CLOSE_ACKNOWLEDGEMENT");
      }
    });
    let runId = "";
    await assert.rejects(f.runner.run(job(async (_services, log) => { runId = (await liveRun(f.directory)).runId; await log.warning("committed fact", undefined); })), code("IO_FAILED", true));
    assert.equal(injected, true);
    opens.mock.restore(); closes.mock.restore();
    const summary = jobResult(await f.runner.getRunResult(runId));
    assert.equal(summary?.status, "completed"); assert.equal(((await observedLevels(f.runner, (summary).runId)).warning > 0), true);
    assert.equal((jobResult(await f.runner.run(job(async () => {})))).status, "completed");
  });
}

test("zero-match time filtering still validates and closes the result reader; close errors are observable", async t => {
  const f = await fixture(t), raw = rawRecords("old", "example", "2020-01-01T00:00:00.000Z");
  await saveRun(f.directory, "old", raw.result);
  await f.runner.rebuildJobResults();
  const open = io.open, close = io.close, reads = new Set<number>();
  t.mock.method(io, "open", async (...args: Parameters<typeof io.open>) => {
    const handle = await open(...args);
    if (String(args[0]).endsWith("/results/jobs/example.jsonl")) reads.add(handle.fd);
    return handle;
  });
  let fail = false, closed = 0;
  t.mock.method(io, "close", async (handle: FileHandle) => {
    const isRead = reads.delete(handle.fd);
    await close(handle);
    if (isRead) { closed++; if (fail) throw new Error("PRIVATE_QUERY_CLOSE"); }
  });
  assert.equal((jobResults(await f.runner.listRunResults({ from: "2025-01-01T00:00:00Z" }))).length, 0);
  assert.equal(closed, 1); assert.equal(reads.size, 0);
  fail = true;
  await assert.rejects(f.runner.listRunResults({ from: "2025-01-01T00:00:00Z" }), code("IO_FAILED"));
  assert.equal(closed, 2); assert.equal(reads.size, 0);
});
