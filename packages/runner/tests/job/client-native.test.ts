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
