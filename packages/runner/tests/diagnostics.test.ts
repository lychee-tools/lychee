import { observedLevels } from "./logger.ts";
import { fakeClient as withFakeLifecycle } from "./fixtures/disposable.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { gmailClient, llmClient } from "./fixtures/services.ts";
import { io } from "../store/files.ts";
import { assertJobResult, code, fixture, job, logsOf, prefixRecords, request } from "./fixtures.ts";
import { RunnerError } from "../errors.ts";

function rejectBeforeAudit(t: Parameters<typeof fixture>[0], error: Error) {
  const reject = async () => { throw error; };
  t.mock.method(llmClient, "create", () => (withFakeLifecycle({ generate: reject, search: reject } satisfies Pick<import("./fixtures/llm.ts").LlmClient, "generate" | "search">)));
  t.mock.method(gmailClient, "create", () => (withFakeLifecycle({ search: reject, thread: reject } satisfies Pick<import("./fixtures/gmail.ts").GmailClient, "search" | "thread">)));
}

test("caught unexpected service rejections preserve identity and raw diagnostic evidence", async t => {
  const f = await fixture(t), original = new Error("PRIVATE_SERVICE_FAILURE");
  rejectBeforeAudit(t, original);
  const run = await f.runner.run(job(async ({ gmail, llm }, log) => {
    for (const call of [() => llm.generate(request), () => llm.search({ query: "fixture", outputSchema: {} }),
      () => gmail.search({ query: "fixture" }), () => gmail.thread({ thread_id: "fixture" })]) {
      await assert.rejects(call(), cause => cause === original);
    }
    await log.info("Handled exceptions", { attention: false, noop: true });
  }));
  assertJobResult(run); assert.equal(run.status, "completed"); assert.equal(((await observedLevels(f.runner, (run).runId)).warning > 0), false);
  assert.equal((await logsOf(f.runner, run.runId)).filter(entry => (entry.type === "runner.log" && entry.level === "error")).length, 4);
  assert.deepEqual(run, await f.runner.getRunResult(run.runId));
  assert.doesNotMatch(JSON.stringify(await f.runner.listRunResults()), /PRIVATE_SERVICE_FAILURE/);
  assert.match(JSON.stringify(await logsOf(f.runner, run.runId)), /PRIVATE_SERVICE_FAILURE/);
});

test("failure to save a caught-service diagnostic still fails the run and preserves the client's rejection", async t => {
  const f = await fixture(t), original = new Error("PRIVATE_SERVICE_FAILURE");
  rejectBeforeAudit(t, original);
  const write = io.write;
  t.mock.method(io, "write", async (...args: Parameters<typeof io.write>) => {
    if (args[1].toString().includes('"event":"service.call_failed"')) throw new Error("PRIVATE_DIAGNOSTIC_IO");
    return write(...args);
  });
  let runId: string | undefined;
  await assert.rejects(f.runner.run(job(async ({ llm }) => {
    await assert.rejects(llm.generate(request), cause => cause === original);
  })), cause => {
    code("IO_FAILED", true)(cause); assert.ok(RunnerError.is(cause)); runId = cause.runId; return true;
  });
  assert.ok(runId);
  assert.equal(await f.runner.getRunResult(runId), null);
  assert.deepEqual(await f.runner.listRunResults(), []);
  assert.deepEqual((await prefixRecords(f.runner, runId, 1)).map(entry => entry.type), ["job.start"]);
});
