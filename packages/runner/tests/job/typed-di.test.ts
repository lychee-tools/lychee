/** Service creation, safe capture, client ownership and run-local binding through real persistent execution. */
import assert from "node:assert/strict";
import { boolean, event, payload as auditPayload, text } from "../fixtures/audit-events.ts";
import test from "node:test";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJobRunner, RunnerError } from "../../index.ts";
import type { AuditCallback, Service } from "@lychee-tools/contract";
import { createMessageBus, createMessageBufferService } from "../fixtures/messages.ts";
import { createGmailService } from "../fixtures/gmail.ts";
import { fakeClient } from "../fixtures/disposable.ts";
import { code } from "../fixtures.ts";
async function directory(t: test.TestContext) {
  const path = await mkdtemp(join(tmpdir(), "runner-di-"));
  t.after(() => rm(path, { recursive: true, force: true })); return path;
}
async function rows<Row>(runner: { subscribeRecords(input: { runId: string; signal: AbortSignal }): AsyncIterable<Row> }, runId: string) {
  return Array.fromAsync(runner.subscribeRecords({ runId, signal: new AbortController().signal }));
}

test("ordered definitions are captured without clients or metadata traversal; aliases create independently every round", async t => {
  const recordDirectory = await directory(t), audits: AuditCallback[] = [], order: string[] = [], instances: object[] = [];
  let disposals = 0, traps = 0, retained!: { read(key: string): Promise<string> };
  const shared = { description: "Synthetic scoped test service.", audits: { created: { description: "Created the client." }, disposed: { description: "Disposed the client." } }, clientFactory: async (audit: AuditCallback) => {
    audits.push(audit); await audit({ event: "created" });
    const client = { async read(key: string) { assert.equal(this, client); return key; }, async [Symbol.asyncDispose]() { assert.equal(this, client); disposals++; await audit({ event: "disposed" }); } };
    instances.push(client); return client;
  }, metadata: {} as object };
  shared.metadata = shared;
  Object.defineProperty(shared, "ignored", { get() { traps++; throw new Error("metadata"); } });
  Object.defineProperty(shared, Symbol(), { value: new Proxy({}, { ownKeys() { traps++; throw new Error("metadata proxy"); } }) });
  const original = shared.clientFactory;
  shared.clientFactory = function(this: void, audit) { assert.equal(this, undefined); assert.equal(arguments.length, 1); order.push("shared"); return original(audit); };
  const mapping = Object.assign(Object.create(null), { first: shared, second: shared });
  const input = { recordDirectory, services: mapping as { first: typeof shared; second: typeof shared } };
  const runner = createJobRunner(input);
  assert.equal(instances.length, 0); assert.equal(Object.isFrozen(shared), false); assert.equal(traps, 0);
  shared.clientFactory = async () => { throw new Error("replaced definition"); }; input.services = {} as typeof input.services;
  for (let round = 0; round < 2; round++) {
    const result = await runner.run({ jobId: "ordered", async execute({ first, second }, log) {
      assert.notEqual(first, second); assert.ok(Object.isFrozen(first)); assert.ok(Object.isFrozen(log));
      assert.equal("info" in audits[round * 2], false);
      if (round) await assert.rejects(Promise.resolve().then(() => retained.read("old")), code("CONTEXT_CLOSED"));
      const { read } = first; assert.equal(await read("native"), "native"); retained = first;
    } });
    assert.equal(result.status, "completed"); await assert.rejects(audits[round * 2]({ event: "late" }), /closed/i);
  }
  assert.deepEqual(order, ["shared", "shared", "shared", "shared"]); assert.equal(disposals, 4); assert.equal(traps, 0);
  assert.equal(new Set(instances).size, 4); assert.notEqual(audits[0], audits[2]); assert.notEqual(audits[0], audits[1]);
});

test("different definitions returning the same client fail before execution and retain one original-receiver disposal", async t => {
  let disposed = 0, created = 0;
  const client = { async read() { assert.equal(this, client); return 1; }, async [Symbol.asyncDispose]() { assert.equal(this, client); disposed++; } };
  const define = () => ({ description: "Synthetic scoped test service.", audits: {}, clientFactory: async () => { created++; return client; } });
  const runner = createJobRunner({ recordDirectory: await directory(t), services: { one: define(), two: define() } });
  await assert.rejects(runner.run({ jobId: "alias", async execute() { assert.fail("shared root admitted"); } }), code("INVALID_ARGUMENT", false));
  assert.equal(created, 2); assert.equal(disposed, 1);
});

test("mapping entries and required factories reject getters/Proxy without callbacks; legacy configuration rejects", async t => {
  let traps = 0;
  const factory = async () => ({ async [Symbol.asyncDispose]() {} }); const base = { recordDirectory: await directory(t) };
  const getter = { enumerable: true, get() { traps++; throw new Error("getter"); } };
  const proxy = (value: object) => new Proxy(value, { ownKeys() { traps++; throw new Error("proxy"); }, getPrototypeOf() { traps++; throw new Error("proxy"); } });
  for (const services of [proxy({ x: { description: "Synthetic scoped test service.", audits: {}, clientFactory: factory } }), Object.defineProperty({}, "x", getter), { [Symbol()]: { description: "Synthetic scoped test service.", audits: {}, clientFactory: factory } },
    { x: proxy({ description: "Synthetic scoped test service.", audits: {}, clientFactory: factory }) }, { x: Object.defineProperty({}, "clientFactory", getter) }, { x: { description: "Synthetic scoped test service.", audits: {}, clientFactory: new Proxy(factory, {}) } }, { x: {} }, { x: undefined }, undefined]) {
    assert.throws(() => createJobRunner({ ...base, services } as never), code("INVALID_ARGUMENT"));
  }
  assert.throws(() => createJobRunner({ ...base, createServices: factory } as never), code("INVALID_ARGUMENT"));
  assert.throws(() => createJobRunner({ ...base, services: {}, createServices: factory } as never), code("INVALID_ARGUMENT"));
  assert.equal(traps, 0);
});

test("queries, subscriptions and summary rebuild never create clients or change saved original bytes", async t => {
  const recordDirectory = await directory(t); let creates = 0;
  const runner = createJobRunner({ recordDirectory, services: { never: { description: "Synthetic scoped test service.", audits: {}, clientFactory: async (): Promise<object> => { creates++; assert.fail("read-only construction"); } } } });
  assert.deepEqual(await runner.listJobs(), []); assert.deepEqual(await runner.listRunResults(), []); assert.equal(await runner.getRunResult("missing"), null);
  await assert.rejects(rows(runner, "missing"), code("NOT_FOUND")); await runner.rebuildJobResults();
  const owner = createJobRunner({ recordDirectory, services: {} });
  const result = await owner.run({ jobId: "saved", async execute() {} });
  const path = join(recordDirectory, "jobs", "saved", result.runId + ".jsonl"), before = await readFile(path);
  assert.deepEqual(await runner.getRunResult(result.runId), result); assert.equal((await rows(runner, result.runId)).length, 2);
  await runner.listJobs(); await runner.listRunResults(); await runner.rebuildJobResults(); assert.equal(creates, 0); assert.deepEqual(await readFile(path), before);
});

for (const kind of ["proxy", "getter-method", "getter-dispose", "undefined", "inherited", "symbol", "nonfunction", "proxy-method"] as const) {
  test(`invalid client ${kind}: own only safely disposable ordinary roots, stop subsequent creation`, async t => {
    let traps = 0, disposed = 0, later = 0;
    const client = { async [Symbol.asyncDispose]() { disposed++; } };
    const getter = { enumerable: true, get() { traps++; throw new Error("getter"); } };
    const values: Record<typeof kind, unknown> = {
      proxy: new Proxy(client, { ownKeys() { traps++; throw new Error("proxy"); }, getPrototypeOf() { traps++; throw new Error("proxy"); } }),
      "getter-method": Object.defineProperty({ ...client }, "read", getter), "getter-dispose": Object.defineProperty({}, Symbol.asyncDispose, getter),
      undefined: undefined, inherited: Object.create(client), symbol: { ...client, [Symbol()]: 1 }, nonfunction: { ...client, read: 1 },
      "proxy-method": { ...client, read: new Proxy(() => {}, { apply() { traps++; throw new Error("proxy method"); } }) },
    };
    const runner = createJobRunner({ recordDirectory: await directory(t), services: {
      first: { description: "Synthetic scoped test service.", audits: {}, clientFactory: async () => ({ async [Symbol.asyncDispose]() { disposed++; } }) },
      invalid: { description: "Synthetic scoped test service.", audits: {}, clientFactory: async () => values[kind] } as Service<object>,
      later: { description: "Synthetic scoped test service.", audits: {}, clientFactory: async () => { later++; return client; } },
    } });
    await assert.rejects(runner.run({ jobId: "invalid", async execute() { assert.fail("execute"); } }), code("INVALID_ARGUMENT", false));
    assert.equal(traps, 0); assert.equal(later, 0); assert.equal(disposed, ["getter-method", "symbol", "nonfunction", "proxy-method"].includes(kind) ? 2 : 1);
  });
}

for (const kind of ["nonfunction", "getter", "hidden", "symbol", "faulted-handoff"] as const) test(`invalid ${kind} member does not serialize sibling cleanup`, { timeout: 4_000 }, async t => {
  const first = Promise.withResolvers<void>(), second = Promise.withResolvers<void>();
  let earlierCalls = 0, invalidCalls = 0, getterCalls = 0;
  const invalid = { async [Symbol.asyncDispose]() { invalidCalls++; second.resolve(); await first.promise; } };
  if (kind === "nonfunction") Object.defineProperty(invalid, "read", { enumerable: true, value: 1 });
  else if (kind === "getter") Object.defineProperty(invalid, "read", { enumerable: true, get() { getterCalls++; } });
  else if (kind === "hidden") Object.defineProperty(invalid, "read", { value: async () => 1 });
  else Object.defineProperty(invalid, Symbol("read"), { enumerable: true, value: async () => 1 });
  const runner = createJobRunner({ recordDirectory: await directory(t), services: {
    first: { description: "Earlier client.", audits: {}, async clientFactory() { return {
      async [Symbol.asyncDispose]() { earlierCalls++; first.resolve(); await second.promise; },
    }; } },
    invalid: { description: "Malformed client.", audits: {}, async clientFactory(audit) {
      if (kind === "faulted-handoff") await assert.rejects(audit({ event: "undeclared" }));
      return invalid;
    } },
  } });
  const outcome = assert.rejects(runner.run({ jobId: "invalid-handoff", async execute() { assert.fail("business executed"); } }),
    cause => RunnerError.is(cause) && !cause.jobStarted && cause.code === "INVALID_ARGUMENT");
  try {
    const signal = AbortSignal.timeout(750);
    await Promise.race([outcome, new Promise<never>((_, reject) => signal.addEventListener("abort",
      () => reject(new Error("Disposers could not start together.")), { once: true }))]);
    assert.deepEqual([earlierCalls, invalidCalls, getterCalls], [1, 1, 0]);
  } finally {
    first.resolve(); second.resolve(); await outcome;
  }
});

test("optional disposal skips missing disposal while accepting a non-enumerable async disposer", async t => {
  let disposals = 0;
  const withNonEnumerable = Object.defineProperty({}, Symbol.asyncDispose, {
    configurable: true, value: async function(this: object) { assert.equal(this, withNonEnumerable); disposals++; },
  });
  const runner = createJobRunner({ recordDirectory: await directory(t), services: {
    missing: { description: "Resource-free Service.", audits: {}, clientFactory: async () => ({ async read() { return 7; } }) },
    nonenumerable: { description: "Non-enumerable disposer Service.", audits: {}, clientFactory: async () => withNonEnumerable },
  } });
  const result = await runner.run({ jobId: "optional", async execute({ missing }) {
    assert.equal(await missing.read(), 7);
  } });
  assert.equal(result.status, "completed"); assert.equal(disposals, 1);
});

for (const failure of ["throw", "reject", "invalid-bind"] as const) test(`partial creation ${failure} starts all cleanup and preserves every reason`, async t => {
  const gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>(); let later = 0, settled = false;
  const runner = createJobRunner({ recordDirectory: await directory(t), services: {
    one: { description: "Synthetic scoped test service.", audits: {}, clientFactory: async () => ({ [Symbol.asyncDispose](): Promise<void> { throw new Error("cleanup-one"); } }) },
    two: { description: "Synthetic scoped test service.", audits: {}, clientFactory: async () => ({ async [Symbol.asyncDispose]() { entered.resolve(); await gate.promise; throw new Error("cleanup-two"); } }) },
    broken: { description: "Synthetic scoped test service.", audits: {}, clientFactory: () => {
      if (failure === "throw") throw new Error("creation-primary");
      if (failure === "reject") return Promise.reject(new Error("creation-primary"));
      return Promise.resolve({ async [Symbol.asyncDispose]() { throw new Error("cleanup-broken"); }, invalid: 1 });
    } },
    later: { description: "Synthetic scoped test service.", audits: {}, clientFactory: async () => { later++; return { async [Symbol.asyncDispose]() {} }; } },
  } });
  const outcome = runner.run({ jobId: "partial", async execute() { assert.fail("execute"); } }).then(value => ({ value }), error => ({ error: error as unknown }));
  void outcome.then(() => { settled = true; }); await entered.promise; await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false); assert.equal(later, 0); gate.resolve(); const result = await outcome;
  assert.ok("error" in result && RunnerError.is(result.error)); assert.equal(result.error.jobStarted, false);
  const diagnostic = JSON.stringify(result.error.diagnostic); assert.match(diagnostic, /cleanup-one/); assert.match(diagnostic, /cleanup-two/);
  assert.match(diagnostic, failure === "invalid-bind" ? /cleanup-broken/ : /creation-primary/);
});

test("Gmail-only real definition preserves native local validation and closed view", async t => {
  const runner = createJobRunner({ recordDirectory: await directory(t), services: { gmail: createGmailService("fixture@example.test") } });
  let retained!: { search(input: { query: string }): Promise<unknown> };
  const result = await runner.run({ jobId: "gmail-only", async execute({ gmail }) {
    retained = gmail; await assert.rejects(gmail.search({ query: "" }), e => (e as { code: string }).code === "INVALID_REQUEST");
  } });
  assert.equal(result.status, "completed"); assert.ok((await rows(runner, result.runId)).some(row => row.type === "service.audit" && row.event === "gmail.response"));
  await assert.rejects(retained.search({ query: "old" }), code("CONTEXT_CLOSED"));
});

test("sticky recording failure blocks new calls while accepted client outcomes and buffered delivery drain", async t => {
  const gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>(); let audit!: AuditCallback, actions = 0, delivered = 0, finished = false;
  const bus = createMessageBus({ messageTypes: ["changed"], handler() { delivered++; } });
  const runner = createJobRunner({ recordDirectory: await directory(t), services: {
    messageBuffer: createMessageBufferService(bus), other: { description: "Synthetic scoped test service.", audits: {
      "other.request": event("Started the synthetic request.", auditPayload({ callId: text }, ["callId"])),
      "other.response": event("Finished the synthetic request.", auditPayload({ callId: text, ok: boolean }, ["callId", "ok"])),
      "job.end": event("Drained synthetic work after the failure.", auditPayload({ callId: text, status: text }, ["callId", "status"])),
    }, clientFactory: async value => {
      audit = value; return fakeClient({ async work() { actions++; await audit({ event: "other.request", payload: { callId: "admitted" } }); entered.resolve(); await gate.promise; await audit({ event: "other.response", payload: { callId: "admitted", ok: true } }); } });
    } },
  } });
  const running = runner.run({ jobId: "sticky", async execute({ other, messageBuffer }, log) {
    await messageBuffer.add("changed"); void other.work(); await entered.promise;
    await assert.rejects(audit({ event: "invalid", payload: { unsupported: Infinity } })); await assert.rejects(other.work()); await assert.rejects(log.info("blocked"));
    await assert.rejects(messageBuffer.add("changed")); await assert.rejects(audit({ event: "opaque", payload: {} }));
    await audit({ event: "job.end", payload: { callId: "admitted", status: "finished" } });
  } });
  void running.then(() => { finished = true; }); await entered.promise; await new Promise(resolve => setTimeout(resolve, 30)); assert.equal(finished, false);
  gate.resolve(); const result = await running; assert.equal(actions, 1); assert.equal(delivered, 1); assert.ok(result.status === "failed"); assert.equal(result.errorCode, "RECORDING_FAILED");
  const records = await rows(runner, result.runId); assert.ok(records.some(row => row.type === "service.audit" && row.event === "other.response")); assert.equal(records.at(-1)?.type, "job.end");
});
