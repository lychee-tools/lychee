import assert from "node:assert/strict";
import test from "node:test";
import { createStore } from "../fixtures/storage.ts";
import { createMessageBus } from "../fixtures/messages.ts";
import { createJobRunner, RunnerError } from "../../index.ts";
import { createAuditScope, createClient } from "@lychee-tools/contract";
import { disposeServices } from "../../services.ts";
import { fixture, job, audits, request, runRecords } from "../fixtures.ts";
import { llmClient, gmailClient, storageClient } from "../fixtures/services.ts";
import { fakeClient } from "../fixtures/disposable.ts";
import type { FixtureClients } from "../fixtures.ts";
const messageJob = (execute: import("../../index.ts").Job<FixtureClients<"fixture.changed">>["execute"]) => ({ jobId: "example", execute });
import type { LlmClientOptions } from "../fixtures/llm.ts";

test("resource-free client fixtures also register before a method requests disposal", async () => {
  const gate = Promise.withResolvers<void>(); let closing: Promise<void> | undefined, disposed = false, calls = 0;
  const client = fakeClient({ read() { calls++; closing = client[Symbol.asyncDispose](); void closing.then(() => { disposed = true; }); return gate.promise; } });
  const operation = client.read(); assert.equal(calls, 1); assert.equal(closing, client[Symbol.asyncDispose]());
  try { await new Promise(resolve => setImmediate(resolve)); assert.equal(disposed, false); }
  finally { gate.resolve(); }
  await operation; await closing; assert.equal(client[Symbol.asyncDispose](), closing);
});
test("disposal invokes independent roots once, tries sync/async failures and waits every result", async () => {
  const gate = Promise.withResolvers<void>(); let calls = 0, last = false;
  await using scope = createAuditScope({ record: async () => {} });
  const client = (source: string, dispose: () => Promise<void>) => createClient({ scope, source, service: {
    description: "Managed disposal fixture", audits: {}, async clientFactory() { return { [Symbol.asyncDispose]: dispose }; },
  } });
  const alias = await client("alias", async () => { calls++; await gate.promise; });
  const sync = await client("sync", () => { throw new Error("sync"); });
  const asyncFailure = await client("async", async () => { throw new Error("async"); });
  const tail = await client("tail", async () => { last = true; });
  let finished = false;
  const closing = disposeServices([alias, sync, alias, asyncFailure, tail]).finally(() => { finished = true; });
  const rejected = assert.rejects(closing, error => error instanceof AggregateError && error.errors.length === 2);
  await Promise.resolve();
  assert.equal(calls, 1); assert.equal(last, true); assert.equal(finished, false);
  gate.resolve(); await rejected;
});
test("partial Job client construction waits disposal and preserves creation plus cleanup failures", async t => {
  const f = await fixture(t), gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>(); let disposed = 0;
  t.mock.method(storageClient, "create", (...args: Parameters<typeof createStore>) => {
    const store = createStore(...args), dispose = store[Symbol.asyncDispose];
    store[Symbol.asyncDispose] = async () => { disposed++; entered.resolve(); await gate.promise; await dispose(); throw new Error("fixture cleanup"); };
    return store;
  });
  t.mock.method(llmClient, "create", () => { throw new Error("fixture construction"); });
  let finished = false;
  const running = f.runner.run(job(async () => assert.fail("execute must not begin")));
  const rejected = assert.rejects(running, error => RunnerError.is(error) && error.jobStarted === false && JSON.stringify(error.diagnostic).includes("fixture construction"));
  void running.then(() => { finished = true; }, () => { finished = true; });
  await entered.promise; assert.equal(disposed, 1); assert.equal(finished, false);
  gate.resolve(); await rejected;
});
for (const mode of ["normal", "failure", "promise-all"] as const) test(`Job ${mode} drains an unawaited client and publishes accepted messages`, async t => {
  const f = await fixture(t), entered = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
  let disposals = 0, delivered = 0, completed = false;
  t.mock.method(llmClient, "create", (options: LlmClientOptions = {}) => {
    const client = fakeClient({
      async generate() {
        const { before, after } = audits("dispose-call"); await options.audit?.({ event: "llm.request", payload: before });
        entered.resolve(); await gate.promise; await options.audit?.({ event: "llm.response", payload: after });
        return { status: "completed" as const, output: {} };
      }, async search() { throw new Error("unused"); }, async chat() { throw new Error("unused"); },
    });
    const dispose = client[Symbol.asyncDispose]; client[Symbol.asyncDispose] = () => { disposals++; return dispose(); }; return client;
  });
  const messageBus = createMessageBus({ messageTypes: ["fixture.changed"], handler() { delivered++; } });
  const runner = createJobRunner(f.withMessages(messageBus));
  const running = runner.run(messageJob(async ({ llm, messageBuffer }) => {
    await messageBuffer.add("fixture.changed");
    const pending = llm.generate(request); await entered.promise;
    if (mode === "promise-all") await Promise.all([Promise.reject(new Error("early failure")), pending]);
    else if (mode === "failure") throw new Error("fixture job failure");
  }));
  void running.then(() => { completed = true; });
  await entered.promise; await new Promise(resolve => setImmediate(resolve));
  assert.equal(disposals, 1); assert.equal(completed, false); assert.equal(delivered, 1);
  gate.resolve(); const result = await running;
  assert.equal(result.status, mode === "normal" ? "completed" : "failed");
  assert.ok("jobId" in result);
  assert.equal((await runRecords(runner, result.runId)).at(-1)?.type, "job.end");
});
test("Job cleanup failures do not skip other clients, message publication or jobs-lock release", async t => {
  const f = await fixture(t); let models = 0, mails = 0, delivered = 0;
  t.mock.method(llmClient, "create", () => ({
    async generate() { throw new Error("unused"); }, async search() { throw new Error("unused"); }, async chat() { throw new Error("unused"); },
    [Symbol.asyncDispose]() { models++; throw new Error("fixture model cleanup"); },
  }));
  t.mock.method(gmailClient, "create", () => ({
    async search() { return []; }, async thread() { return []; }, async [Symbol.asyncDispose]() { mails++; throw new Error("fixture mail cleanup"); },
  }));
  const runner = createJobRunner(f.withMessages(createMessageBus({ messageTypes: ["fixture.changed"], handler() { delivered++; } })));
  for (let n = 1; n <= 2; n++) {
    const result = await runner.run(messageJob(async ({ messageBuffer }) => { await messageBuffer.add("fixture.changed"); }));
    assert.ok("jobId" in result && result.status === "failed"); assert.equal(result.errorCode, "JOB_FAILED");
    const evidence = JSON.stringify(await runRecords(runner, result.runId));
    assert.match(evidence, /fixture mail cleanup/); assert.match(evidence, /fixture model cleanup/);
    assert.deepEqual(await runner.getRunResult(result.runId), result);
    assert.equal(models, n); assert.equal(mails, n); assert.equal(delivered, n);
  }
});
