import type { Logger } from "../index.ts";
import { observedLevels } from "./logger.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { createJobRunner } from "../index.ts";
import type { FixtureClients } from "./fixtures.ts";
import { assertJobResult, code, fixture, job, logsOf, runRecords } from "./fixtures.ts";

const malformed: Array<[string, () => unknown]> = [
  ["cycle", () => { const value: Record<string, unknown> = {}; value.self = value; return value; }],
  ["accessor", () => Object.defineProperty({}, "value", { enumerable: true, get() { throw new Error("must not invoke"); } })],
  ["toJSON", () => ({ toJSON() { throw new Error("must not invoke"); } })],
  ["symbol", () => ({ [Symbol("private")]: 1 })],
  ["non-enumerable", () => Object.defineProperty({}, "hidden", { value: 1 })],
  ["sparse-array", () => new Array(3)],
  ["extra-array-field", () => Object.assign([1], { extra: 2 })],
  ["custom-array-prototype", () => Object.setPrototypeOf([1], Object.create(Array.prototype))],
  ["date", () => new Date()],
  ["bigint", () => BigInt(1)],
  ["invalid-unicode", () => "\ud800"],
  ["invalid-key", () => ({ ["\ud800"]: 1 })],
  ["proxy", () => new Proxy({}, { ownKeys() { throw new Error("must not invoke"); } })],
];
for (const [name, build] of malformed) {
  test(`JSON capture rejects ${name} and leaves a queryable failed run`, async t => {
    const f = await fixture(t);
    const result = await f.runner.run(job(async (_services, log) => {
      await assert.rejects(log.info("invalid", build() as never), code("INVALID_ARGUMENT", true));
    }));
    assertJobResult(result); assert.equal(result.status, "failed");
    if (result.status === "failed") assert.equal(result.errorCode, "RECORDING_FAILED");
    assert.equal((await f.runner.getRunResult(result.runId))?.status, "failed");
  });
}

test("JSON capture accepts null prototypes, repeated non-cyclic objects and preserves signed zero", async t => {
  const f = await fixture(t);
  const result = await f.runner.run(job(async (_services, log) => {
    const value = Object.assign(Object.create(null), { n: -0, nested: [true, false, null] });
    await log.info("valid", { values: [value, value] });
  }));
  assertJobResult(result); assert.equal(result.status, "completed");
  assert.equal(((await observedLevels(f.runner, (result).runId)).warning > 0), false);
  assert.deepEqual((await logsOf(f.runner, result.runId))[0].payload, { values: [{ n: -0, nested: [true, false, null] }, { n: -0, nested: [true, false, null] }] });
});

test("runtime return values are never validated as business results", async t => {
  const f = await fixture(t), original = Object.getOwnPropertyDescriptor(Object.prototype, "noop");
  let getterCalls = 0;
  Object.defineProperty(Object.prototype, "noop", { value: true, configurable: true });
  try {
    const execution = await f.runner.run(job((async (_services: FixtureClients, log: Logger) => {
      const returned = Object.defineProperty({}, "secret", { enumerable: true, get() { getterCalls++; throw new Error("must not inspect"); } });
      await log.info("return value ignored");
      return returned;
    }) as unknown as (services: Readonly<FixtureClients>, logger: Logger) => Promise<void>));
    assertJobResult(execution); assert.equal(execution.status, "completed");
    assert.equal(Object.hasOwn(execution, "noop"), false);
    assert.equal(getterCalls, 0);
    assert.equal((await runRecords(f.runner, execution.runId)).some(entry => Object.hasOwn(entry, "result")), false);
  } finally {
    if (original) Object.defineProperty(Object.prototype, "noop", original);
    else Reflect.deleteProperty(Object.prototype, "noop");
  }
});

test("fixed business configuration and extra fields are rejected before IO, regardless of their values", async t => {
  const f = await fixture(t);
  for (const ledgerFile of [undefined, "", "/private/fixture/ledger.yaml", "relative", "/tmp/", "/tmp/bad\0file", "/tmp/\ud800"]) {
    assert.throws(() => createJobRunner({ ...f.options, ledgerFile } as never), code("INVALID_ARGUMENT"));
  }
  for (const ledger of [{}, { read() {}, commit() {} }]) {
    assert.throws(() => createJobRunner({ ...f.options, ledger } as never), code("INVALID_ARGUMENT"));
  }
  assert.throws(() => createJobRunner({ ...f.options, extra: true } as never), code("INVALID_ARGUMENT"));
  assert.throws(() => createJobRunner({ directory: f.directory, dependencies: f.options } as never), code("INVALID_ARGUMENT"));
});

for (const thrown of [null, "PRIVATE_THROWN_STRING", 42, undefined]) {
  test(`non-Error throw ${typeof thrown} is recorded as a job failure`, async t => {
    const f = await fixture(t);
    const result = await f.runner.run(job(async () => { throw thrown; }));
    assertJobResult(result); assert.equal(result.status, "failed");
    if (result.status === "failed") assert.equal(result.errorCode, "JOB_FAILED");
    assert.equal((await f.runner.getRunResult(result.runId))?.status, "failed");
  });
}
