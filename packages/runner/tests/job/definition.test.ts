/** Real Runner admission reads only required Job data members and supplies no Job receiver. */
import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createJobRunner, type Job } from "../../index.ts";
import { code, fixture, runRecords } from "../fixtures.ts";

for (const nullPrototype of [false, true]) test(`extra metadata remains caller-owned and invisible to execution/records (null prototype=${nullPrototype})`, async t => {
  const f = await fixture(t); let effects = 0, executions = 0, disposals = 0;
  const trap = () => { effects++; throw new Error("metadata must not be touched"); };
  const opaque = new Proxy({}, { get: trap, getPrototypeOf: trap, ownKeys: trap, getOwnPropertyDescriptor: trap, preventExtensions: trap });
  const config = { key: "closure-key" }, metadata = { secret: "PRIVATE_JOB_METADATA", nested: { mutable: true } };
  const client = { async read(input: { key: string }) { assert.equal(this, client); return input.key; }, async [Symbol.asyncDispose]() { assert.equal(this, client); disposals++; } };
  const runner = createJobRunner({ recordDirectory: f.directory, services: { client: { description: "Synthetic scoped test service.", audits: {}, clientFactory: async () => (client) } } });
  const target: Job<{ client: typeof client }> & { config: typeof config; metadata: typeof metadata; opaque: object } = {
    jobId: "metadata-job", config, metadata, opaque,
    async execute(services, logger) {
      executions++; assert.equal(this, undefined); assert.equal(arguments.length, 2);
      assert.throws(() => Reflect.get(this as unknown as object, "config"), TypeError);
      assert.throws(() => Reflect.get(this as unknown as object, "jobId"), TypeError);
      assert.deepEqual(Object.keys(services), ["client"]); assert.deepEqual(Object.keys(logger).sort(), ["error", "info", "warning"]);
      assert.equal(await services.client.read({ key: config.key }), "closure-key");
      await logger.info("closure used");
    },
  };
  Object.defineProperties(target, {
    extra: { enumerable: true, get: trap },
    hidden: { get: trap },
    triggers: { enumerable: true, get: trap },
    toJSON: { enumerable: true, get: trap },
    [Symbol.toPrimitive]: { get: trap },
    [Symbol("opaque")]: { enumerable: true, value: opaque },
  });
  if (nullPrototype) Object.setPrototypeOf(target, null);
  const result = await runner.run(target);
  assert.ok("jobId" in result); assert.equal(result.status, "completed");
  assert.equal(effects, 0); assert.equal(executions, 1); assert.equal(disposals, 1);
  for (const value of [target, config, metadata, metadata.nested]) assert.equal(Object.isFrozen(value), false);
  metadata.nested.mutable = false; config.key = "caller-can-still-change";
  assert.deepEqual(await runner.getRunResult(result.runId), result);
  assert.deepEqual((await runner.listJobs()).map(j => j.jobId), ["metadata-job"]);
  const raw = await readFile(join(f.directory, "jobs", result.jobId, result.runId + ".jsonl"), "utf8");
  assert.doesNotMatch(raw, /PRIVATE_JOB_METADATA|closure-key|config|metadata"|triggers|opaque/);
  assert.deepEqual((await runRecords(runner, result.runId)).map(r => r.type), ["job.start", "job.log", "job.end"]);
});

test("required descriptors and references are captured before IO, independent of later Job mutation", async t => {
  const f = await fixture(t); let calls = 0;
  const target = { jobId: "captured", config: { key: "caller-owned" }, async execute(this: void) { calls++; assert.equal(this, undefined); } };
  const runner = createJobRunner({ recordDirectory: f.directory, services: {  } });
  const running = runner.run(target);
  target.jobId = "replaced"; target.execute = async () => { assert.fail("replacement function must not run"); };
  Object.defineProperty(target, "jobId", { get() { assert.fail("late jobId getter"); } });
  Object.defineProperty(target, "execute", { get() { assert.fail("late execute getter"); } });
  target.config.key = "still mutable";
  const result = await running; assert.ok("jobId" in result); assert.equal(result.jobId, "captured"); assert.equal(result.status, "completed"); assert.equal(calls, 1);
});

test("unsafe roots and required members reject without getters/traps, history IO, factory calls or execution", async t => {
  const f = await fixture(t); let effects = 0, factories = 0, executions = 0;
  const trap = () => { effects++; throw new Error("must not run"); };
  const valid = () => ({ jobId: "valid", async execute() { executions++; } });
  const proxy = (value: object) => new Proxy(value, { get: trap, getPrototypeOf: trap, ownKeys: trap, getOwnPropertyDescriptor: trap });
  const getter = (key: string) => Object.defineProperty(valid(), key, { enumerable: true, get: trap });
  const hidden = (key: string) => Object.defineProperty(valid(), key, { enumerable: false });
  const revoked = Proxy.revocable(valid(), {}); revoked.revoke();
  const runner = createJobRunner({ recordDirectory: f.directory, services: { probe: { description: "Synthetic scoped test service.", audits: {}, clientFactory: async () => { factories++; return { async [Symbol.asyncDispose]() {} }; } } } });
  const invalid = [null, undefined, 1, "job", [], () => {}, new Date(), Object.create(valid()), Object.create(proxy({})), proxy(valid()), revoked.proxy,
    {}, { jobId: "missing-execute" }, { execute: valid().execute }, getter("jobId"), getter("execute"), hidden("jobId"), hidden("execute"),
    ...[undefined, null, "", "BAD", "invalid\n", 1].map(jobId => ({ ...valid(), jobId })),
    ...[undefined, null, 1, {}].map(execute => ({ ...valid(), execute })),
  ];
  for (const target of invalid) await assert.rejects(runner.run(target as never), code("INVALID_ARGUMENT", false));
  assert.equal(effects, 0); assert.equal(factories, 0); assert.equal(executions, 0);
  await assert.rejects(access(f.directory), { code: "ENOENT" });
});

test("frozen Job input is accepted without requiring or modifying metadata", async t => {
  const f = await fixture(t), config = { key: "not-frozen" };
  const target = Object.freeze({ jobId: "frozen-job", config, async execute(this: void) { assert.equal(this, undefined); } });
  const runner = createJobRunner({ recordDirectory: f.directory, services: {  } });
  assert.equal((await runner.run(target)).status, "completed"); assert.equal(Object.isFrozen(config), false);
});

test("a caller-bound function retains its own behavior; Runner neither provides a Job receiver nor scans function bodies", async t => {
  const f = await fixture(t), receiver = { config: "explicit caller binding" }; let seen = false;
  async function configured(this: typeof receiver) { assert.equal(this, receiver); seen = true; }
  const target: Job = { jobId: "caller-bound", execute: configured.bind(receiver) };
  const runner = createJobRunner({ recordDirectory: f.directory, services: {  } });
  assert.equal((await runner.run(target)).status, "completed"); assert.equal(seen, true);
});
