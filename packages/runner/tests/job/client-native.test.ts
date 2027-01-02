/** Injection preserves native Promise results, original receivers and exception identity. */
import assert from "node:assert/strict";
import test from "node:test";
import { createJobRunner } from "../../index.ts";
import { fixture, runRecords } from "../fixtures.ts";

test("Client starts synchronously and rejects with the original error; diagnostics capture before mutation and dispose uses the captured receiver", async t => {
  const f = await fixture(t), original = new Error("synchronous-original"); let disposed = 0, started = 0;
  const client = {
    async read(input: { key: string }) { assert.equal(this, client); started++; return { value: input.key }; },
    fail(): Promise<never> { assert.equal(this, client); throw original; },
    async [Symbol.asyncDispose]() { assert.equal(this, client); disposed++; },
  };
  const runner = createJobRunner({ recordDirectory: f.directory, services: { client: { description: "Synthetic scoped test service.", audits: {}, clientFactory: async () => client } } });
  const result = await runner.run({ jobId: "native-client", async execute({ client: injected }) {
    const { read, fail } = injected;
    const pending: Promise<{ value: string }> = read({ key: "native" });
    assert.equal(started, 1); assert.deepEqual(await pending, { value: "native" });
    await assert.rejects(fail(), cause => cause === original);
    original.message = "mutated-after-throw";
    client.read = async () => ({ value: "replaced" }); assert.deepEqual(await read({ key: "captured" }), { value: "captured" });
    client[Symbol.asyncDispose] = async () => { assert.fail("dispose replacement must not be used"); };
  } });
  assert.equal(result.status, "completed"); assert.equal(disposed, 1);
  const records = JSON.stringify(await runRecords(runner, result.runId));
  assert.match(records, /synchronous-original/); assert.doesNotMatch(records, /mutated-after-throw/);
});

test("structurally registered Job methods cannot pass off synchronous values or thenables as native Promises", async t => {
  const f = await fixture(t);
  let thenReads = 0;
  const runner = createJobRunner({ recordDirectory: f.directory, services: { data: {
    description: "A dynamically supplied client.", audits: {}, async clientFactory(): Promise<object> { return {
      sync: () => 7,
      thenable: () => ({ get then() { thenReads++; throw new Error("unexpected getter"); } }),
    }; },
  } } });
  const result = await runner.run({ jobId: "native-promises", async execute({ data }) {
    const client = data as Record<"sync" | "thenable", () => Promise<unknown>>;
    for (const method of [client.sync, client.thenable]) {
      const call = method(); assert.ok(call instanceof Promise);
      await assert.rejects(call, TypeError);
    }
  } });
  assert.equal(result.status, "completed");
  assert.equal(thenReads, 0);
});

for (const mode of ["throw", "reject"] as const) test(`Job snapshots at native ${mode} but keeps rejection identity`, async t => {
  const f = await fixture(t), original = new TypeError("at native boundary");
  const runner = createJobRunner({ recordDirectory: f.directory, services: { data: {
    description: "A native failure.", audits: {}, async clientFactory() { return {
      fail(): Promise<never> {
        const mutate = () => { original.message = "mutated during forwarding"; };
        if (mode === "throw") { queueMicrotask(mutate); throw original; }
        const rejection = Promise.reject(original);
        queueMicrotask(() => queueMicrotask(mutate));
        return rejection;
      },
    }; },
  } } });
  const run = await runner.run({ jobId: "native-failure", async execute({ data }) {
    await assert.rejects(data.fail(), cause => cause === original);
    assert.equal(original.message, "mutated during forwarding");
  } });
  assert.equal(run.status, "completed");
  const rows = await Array.fromAsync(runner.subscribeRecords({ runId: run.runId, signal: AbortSignal.timeout(4_000) }));
  const log = rows.find(row => row.type === "runner.log" && row.event === "service.call_failed");
  assert.ok(log?.type === "runner.log");
  assert.equal(log.payload?.message, "at native boundary");
});
