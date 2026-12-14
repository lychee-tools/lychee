import { fakeClient as withFakeLifecycle } from "../fixtures/disposable.ts";
import { readSavedPrefix } from "./assertions.ts";

import { jobFailure, jobResult } from "./assertions.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { RunnerError } from "../../index.ts";
import { io } from "../../store/files.ts";
import { llmClient } from "../fixtures/services.ts";
import { LlmAuditError } from "../fixtures/llm.ts";
import { audits, code, fixture, job, request } from "../fixtures.ts";

const encoded = (value: unknown) => JSON.stringify(value);

test("ordinary job exceptions preserve native stack and bounded cause evidence in private logs", async t => {
  const f = await fixture(t);
  const run = jobResult(await f.runner.run(job(async () => {
    throw new Error("SYNTHETIC_OUTER", { cause: Object.assign(new Error("SYNTHETIC_ROOT"), { code: "EIO" }) });
  })));
  const entries = (await readSavedPrefix(f.runner, f.directory, run.runId))!;
  const error = entries.find(entry => (entry.type === "runner.log" && entry.level === "error"));
  assert.ok(error && (error.type === "runner.log" && error.level === "error"));
  const text = encoded(error.payload);
  assert.match(text, /SYNTHETIC_OUTER/); assert.match(text, /SYNTHETIC_ROOT/);
  assert.match(text, /"name":"Error"/); assert.match(text, /"stack":/); assert.match(text, /"code":"EIO"/);
  assert.equal(jobFailure(run)?.code, "JOB_FAILED");
  assert.doesNotMatch(encoded(run), /SYNTHETIC|stack|cause/);
  assert.deepEqual(run, jobResult(await f.runner.getRunResult(run.runId)));
});

test("swallowed invalid log data still records a concrete diagnostic before the failed terminal", async t => {
  const f = await fixture(t);
  const run = jobResult(await f.runner.run(job(async (_services, log) => {
    await assert.rejects(log.info("invalid", { value: undefined } as unknown as never), code("INVALID_ARGUMENT", true));
  })));
  const entries = (await readSavedPrefix(f.runner, f.directory, run.runId))!;
  assert.equal(jobFailure(run)?.code, "RECORDING_FAILED");
  const diagnostics = entries.filter(entry => (entry.type === "runner.log" && entry.level === "error"));
  assert.equal(diagnostics.length, 1); assert.ok(diagnostics[0].type === "runner.log");
  assert.equal(diagnostics[0].event, "records.save_failed");
  assert.match(encoded(diagnostics[0].payload), /INVALID_ARGUMENT/);
  assert.match(encoded(diagnostics[0].payload), /"phase":"log"/);
  assert.equal(entries.at(-1)?.type, "job.end");
  assert.deepEqual(run, jobResult(await f.runner.getRunResult(run.runId)));
});

test("throw undefined is a real task failure with diagnostic evidence", async t => {
  const f = await fixture(t), run = jobResult(await f.runner.run(job(async () => { throw undefined; })));
  const entries = (await readSavedPrefix(f.runner, f.directory, run.runId))!;
  assert.equal(jobFailure(run)?.code, "JOB_FAILED");
  assert.ok(entries.some(entry => entry.type === "runner.log" && entry.level === "error" && encoded(entry.payload).includes("undefined")));
});

for (const source of ["job", "recording"] as const) {
  test(`failed diagnostic writes retain both IO and ${source} evidence for the process-log fallback`, async t => {
    const f = await fixture(t), write = io.write;
    t.mock.method(io, "write", async (...args: Parameters<typeof io.write>) => {
      if (args[1].toString().includes('"type":"runner.log"')) {
        throw Object.assign(new Error("SYNTHETIC_DISK_FULL"), { code: "ENOSPC", syscall: "write" });
      }
      return write(...args);
    });
    let captured: RunnerError | undefined;
    await assert.rejects(f.runner.run(job(async (_services, log) => {
      if (source === "job") throw new Error("SYNTHETIC_ORIGINAL_JOB_ERROR");
      await assert.rejects(log.info("invalid", { value: undefined } as unknown as never));
    })), cause => {
      code("IO_FAILED", true)(cause); assert.ok(cause instanceof RunnerError); captured = cause; return true;
    });
    assert.ok(captured?.runId);
    const text = encoded(captured.diagnostic);
    assert.match(text, /ENOSPC/); assert.match(text, /SYNTHETIC_DISK_FULL/);
    assert.match(text, source === "job" ? /SYNTHETIC_ORIGINAL_JOB_ERROR/ : /INVALID_ARGUMENT/);
    const entries = (await readSavedPrefix(f.runner, f.directory, captured.runId))!;
    assert.deepEqual(entries.map(entry => entry.type), ["job.start"]);
    assert.equal(jobResult(await f.runner.getRunResult(captured.runId)), null);
  });
}

test("a swallowed service error survives when its private diagnostic write fails", async t => {
  const f = await fixture(t), write = io.write;
  const original = new LlmAuditError("afterResponse", new Error("SYNTHETIC_SERVICE_ROOT"), audits("retained-call").after);
  const reject = async () => { throw original; };
  t.mock.method(llmClient, "create", () => (withFakeLifecycle({ generate: reject, search: reject } satisfies Pick<import("../fixtures/llm.ts").LlmClient, "generate" | "search">)));
  t.mock.method(io, "write", async (...args: Parameters<typeof io.write>) => {
    if (args[1].toString().includes('"event":"service.call_failed"')) throw Object.assign(new Error("SYNTHETIC_DIAGNOSTIC_IO"), { code: "ENOSPC" });
    return write(...args);
  });
  await assert.rejects(f.runner.run(job(async ({ llm }) => {
    await assert.rejects(llm.generate(request), cause => cause === original);
    original.message = "MUTATED_SERVICE_ERROR";
    Reflect.set(original, "cause", new Error("MUTATED_SERVICE_CAUSE"));
    Reflect.set(original, "phase", "MUTATED_STAGE");
    Reflect.set(original.record, "callId", "MUTATED_CALL");
  })), cause => {
    assert.ok(cause instanceof RunnerError);
    const text = encoded(cause.diagnostic);
    assert.match(text, /SYNTHETIC_SERVICE_ROOT/); assert.match(text, /ENOSPC/);
    assert.match(text, /afterResponse/); assert.match(text, /retained-call/);
    assert.doesNotMatch(text, /MUTATED_/);
    return true;
  });
});

test("primary and cleanup failures both remain available without replaying a job", async t => {
  const f = await fixture(t), write = io.write, close = io.close;
  let executed = 0, terminalFailed = false;
  t.mock.method(io, "write", async (...args: Parameters<typeof io.write>) => {
    if (args[1].toString().includes('"type":"job.end"')) {
      terminalFailed = true;
      throw Object.assign(new Error("SYNTHETIC_APPEND"), { code: "EIO" });
    }
    return write(...args);
  });
  t.mock.method(io, "close", async (...args: Parameters<typeof io.close>) => {
    await close(...args);
    if (terminalFailed) throw Object.assign(new Error("SYNTHETIC_CLOSE"), { code: "EIO" });
  });
  await assert.rejects(f.runner.run(job(async () => { executed++; })), cause => {
    assert.ok(cause instanceof RunnerError);
    assert.equal(cause.code, "IO_FAILED");
    assert.match(encoded(cause.diagnostic), /SYNTHETIC_APPEND/);
    assert.match(encoded(cause.diagnostic), /SYNTHETIC_CLOSE/);
    return true;
  });
  assert.equal(executed, 1);
});
