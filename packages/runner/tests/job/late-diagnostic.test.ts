import { fakeClient } from "../fixtures/disposable.ts";
import { readSavedPrefix, jobResult } from "./assertions.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { gmailClient, llmClient } from "../fixtures/services.ts";
import type { LlmClientOptions } from "../fixtures/llm.ts";
import type { GmailClientOptions } from "../fixtures/gmail.ts";
import { audits, fixture, job, request } from "../fixtures.ts";

for (const service of ["llm", "gmail"] as const) {
  test(`Job waits for ${service}[Symbol.asyncDispose] and late response audit before job.end`, async t => {
    const f = await fixture(t), ready = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let pending: Promise<unknown> | undefined, disposals = 0, finished = false;
    if (service === "llm") {
      t.mock.method(llmClient, "create", (options: LlmClientOptions = {}) => {
        const client = fakeClient({
          async generate() {
            const { before, after } = audits("late-call");
            await options.audit?.({ event: "llm.request", payload: before });
            ready.resolve(); await release.promise;
            await options.audit?.({ event: "llm.response", payload: after });
            return { status: "completed" as const, output: {} };
          },
          async search() { throw new Error("unused"); },
        });
        const dispose = client[Symbol.asyncDispose];
        client[Symbol.asyncDispose] = () => { disposals++; return dispose(); };
        return client;
      });
    } else {
      t.mock.method(gmailClient, "create", (account: string, options: GmailClientOptions = {}) => {
        const client = fakeClient({
          async search({ query }: { query: string }) {
            const callId = "late-call";
            await options.audit?.({ event: "gmail.request", payload: { callId, account, operation: "search", request: { query } } });
            ready.resolve(); await release.promise;
            await options.audit?.({ event: "gmail.response", payload: { callId, account, operation: "search", response: { status: "completed", result: [] }, metadata: { elapsedMs: 1 } } });
            return [];
          },
          async thread() { throw new Error("unused"); },
        });
        const dispose = client[Symbol.asyncDispose];
        client[Symbol.asyncDispose] = () => { disposals++; return dispose(); };
        return client;
      });
    }
    const running = f.runner.run(job(async dependencies => {
      pending = service === "llm" ? dependencies.llm.generate(request) : dependencies.gmail.search({ query: "synthetic" });
      await ready.promise;
    }));
    void running.finally(() => { finished = true; }).catch(() => {});
    try {
      await ready.promise;
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(disposals, 1); assert.equal(finished, false);
    } finally { release.resolve(); }
    const run = jobResult(await running);
    await pending;
    assert.equal(run.status, "completed");
    assert.deepEqual(run, jobResult(await f.runner.getRunResult(run.runId)));
    assert.deepEqual((await readSavedPrefix(f.runner, f.directory, run.runId))!.map(entry => entry.type),
      ["job.start", `${service}.request`, `${service}.response`, "job.end"]);
  });
}
