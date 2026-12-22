/** Injection preserves synchronous native values, original receivers and exception identity. */
import assert from "node:assert/strict";
import test from "node:test";
import { createJobRunner } from "../../index.ts";
import { fixture, runRecords } from "../fixtures.ts";

test("synchronous Client returns and throws remain native; diagnostics capture before mutation and dispose uses the captured receiver", async t => {
  const f = await fixture(t), original = new Error("synchronous-original"); let disposed = 0;
  const client = {
    read(input: { key: string }) { assert.equal(this, client); return { value: input.key }; },
    fail(): never { assert.equal(this, client); throw original; },
    async [Symbol.asyncDispose]() { assert.equal(this, client); disposed++; },
  };
  const runner = createJobRunner({ recordDirectory: f.directory, services: { client: { description: "Synthetic scoped test service.", audits: {}, createClient: async () => client } } });
  const result = await runner.run({ jobId: "native-client", async execute({ client: injected }) {
    const { read, fail } = injected;
    const result: { value: string } = read({ key: "native" }); assert.deepEqual(result, { value: "native" });
    assert.equal(result instanceof Promise, false); assert.throws(() => fail(), cause => cause === original);
    original.message = "mutated-after-throw";
    client.read = () => ({ value: "replaced" }); assert.deepEqual(read({ key: "captured" }), { value: "captured" });
    client[Symbol.asyncDispose] = async () => { assert.fail("dispose replacement must not be used"); };
  } });
  assert.equal(result.status, "completed"); assert.equal(disposed, 1);
  const records = JSON.stringify(await runRecords(runner, result.runId));
  assert.match(records, /synchronous-original/); assert.doesNotMatch(records, /mutated-after-throw/);
});
