import assert from "node:assert/strict";
import { cp, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createAuditScope, createClient, createService, type AuditCallback, type AuditScope, type Service } from "@lychee-tools/contract";

const audits = { request: { description: "Starting work." }, final: { description: "Finishing work." } } as const;
const noOp = () => Promise.resolve();

test("independent clients share source-bound fault admission but ordinary business failures do not fault", async () => {
  const seen: string[] = [];
  const secret = new Error("private failure");
  const scope = createAuditScope({ record(source, entry) {
    seen.push(`${source}:${entry.event}`);
    if (source === "fault" && entry.event === "request") throw secret;
    return noOp();
  } });
  const finish = Promise.withResolvers<void>();
  let started = 0, signalled = false;
  const service = createService({ description: "business", audits, clientFactory(audit) {
    audit.signal.addEventListener("abort", () => { signalled = true; }, { once: true });
    return Promise.resolve({
      async run(input: { number: number }) {
        started++;
        const { number } = input;
        await finish.promise;
        await audit({ event: "final" });
        return number;
      },
      async fail() { throw new Error("business failure"); },
      async [Symbol.asyncDispose]() { await audit({ event: "final" }); },
    });
  } });
  const trigger = createService({ description: "trigger", audits, async clientFactory(audit) {
    return { async run() {
      try { await audit({ event: "request" }); } catch (cause) { assert.equal(cause, secret); }
      return true;
    } };
  } });
  const left = await createClient({ service, scope, source: "left" });
  const right = await createClient({ service: trigger, scope, source: "fault" });
  await assert.rejects(left.fail(), /business failure/);
  assert.equal(scope.active, true);
  const { run } = left;
  const pending = run({ number: 42 });
  assert.equal(started, 1);
  await assert.rejects(right.run(), { message: "Audit scope acknowledgement failed." });
  assert.ok(signalled);
  assert.deepEqual(scope.auditFailure, { source: "fault", cause: secret });
  await assert.rejects(right.run(), /acknowledgement failed/);
  await assert.rejects(run({ number: 43 }), /acknowledgement failed/);
  await assert.rejects(createClient({ service, scope, source: "not-called" }), /acknowledgement failed/);
  finish.resolve();
  await assert.rejects(pending, /acknowledgement failed/);
  await left[Symbol.asyncDispose](); await right[Symbol.asyncDispose]();
  assert.deepEqual(seen, ["fault:request", "left:final", "left:final"]);
  await assert.rejects(scope[Symbol.asyncDispose](), /acknowledgement failed/);

  await using independent = createAuditScope({ record: noOp });
  await using fresh = await createClient({ service, scope: independent, source: "fresh" });
  assert.equal(await fresh.run({ number: 7 }), 7);
  assert.equal(independent.auditFailure, undefined);
});

for (const phase of ["request", "final"] as const) test(`failed ${phase} ACK neither fakes success nor retries an effect`, async () => {
  let effects = 0;
  const seen: string[] = [];
  const failure = new Error("recorder failure");
  const scope = createAuditScope({ record(_source, entry) {
    seen.push(entry.event);
    return entry.event === phase ? Promise.reject(failure) : noOp();
  } });
  const service = createService({ description: "A side effect between ACKs.", audits, async clientFactory(audit) {
    return { async run() {
      await audit({ event: "request" });
      effects++;
      await audit({ event: "final" });
    } };
  } });
  await using client = await createClient({ service, scope, source: "writer" });
  await assert.rejects(client.run(), error => error === failure);
  await assert.rejects(client.run(), /acknowledgement failed/);
  await client[Symbol.asyncDispose]();
  await assert.rejects(scope[Symbol.asyncDispose](), /acknowledgement failed/);
  assert.equal(effects, phase === "request" ? 0 : 1);
  assert.deepEqual(seen, phase === "request" ? ["request"] : ["request", "final"]);
});

test("client closure gates calls synchronously, starts cleanup, drains work and ACKs, and revokes only its audit", { timeout: 4_000 }, async () => {
  const releaseCall = Promise.withResolvers<void>(), gotFinal = Promise.withResolvers<void>(), ack = Promise.withResolvers<void>();
  await using scope = createAuditScope({ record(source, entry) {
    if (source === "owned" && entry.event === "final") { gotFinal.resolve(); return ack.promise; }
    return noOp();
  } });
  let calls = 0, disposals = 0;
  let escaped: AuditCallback<{ event: keyof typeof audits }> | undefined;
  const service = createService({ description: "independent resource", audits, async clientFactory(audit) {
    escaped = audit;
    const raw = {
      async run(input: { number: number }) {
        assert.equal(this, raw);
        calls++;
        const n = input.number;
        await releaseCall.promise;
        await audit({ event: "request" });
        return n;
      },
      async [Symbol.asyncDispose]() {
        assert.equal(this, raw);
        assert.equal(audit.signal.aborted, false);
        disposals++;
        releaseCall.resolve();
        // Detached from this return value: client close still waits for the pending ACK.
        void audit({ event: "final" });
      },
    };
    return raw;
  } });
  const owned = await createClient({ service, scope, source: "owned" });
  assert.ok(escaped);
  const ownedAudit = escaped;
  const { run } = owned;
  const request = { number: 7 };
  const pending = run(request);
  request.number = 8;
  assert.equal(calls, 1);
  const closing = owned[Symbol.asyncDispose]();
  assert.equal(closing, owned[Symbol.asyncDispose]());
  await assert.rejects(run(request), /client is closed/);
  await gotFinal.promise;
  assert.equal(await pending, 7);
  let settled = false;
  void closing.then(() => { settled = true; });
  await Promise.resolve();
  assert.equal(settled, false);
  ack.resolve();
  await closing;
  assert.equal(disposals, 1);
  assert.equal(Reflect.set(ownedAudit, "signal", new AbortController().signal), false);
  assert.equal(Reflect.deleteProperty(ownedAudit, "signal"), false);
  assert.equal(ownedAudit.signal.aborted, false);
  await assert.rejects(ownedAudit({ event: "final" }), /Client audit is closed/);
  assert.equal(scope.active, true);
  await using sibling = await createClient({ service, scope, source: "sibling" });
  assert.equal(await sibling.run({ number: 3 }), 3);
});

test("premature scope close neither waits for Client work nor releases the client", { timeout: 4_000 }, async () => {
  const gate = Promise.withResolvers<void>();
  const scope = createAuditScope({ record: noOp });
  let released = 0;
  const service = createService({ description: "late operation", audits, async clientFactory(audit) {
    return {
      async run() { await gate.promise; return audit.signal.aborted; },
      async [Symbol.asyncDispose]() { released++; await assert.rejects(audit({ event: "final" }), /scope is closed/); },
    };
  } });
  const client = await createClient({ service, scope, source: "owned" });
  const running = client.run();
  await scope[Symbol.asyncDispose]();
  assert.equal(released, 0);
  await assert.rejects(client.run(), /scope is closed/);
  gate.resolve();
  assert.equal(await running, false);
  await client[Symbol.asyncDispose]();
  assert.equal(released, 1);
});

test("concurrent factory handoffs after scope close are not published and each is released once", { timeout: 4_000 }, async () => {
  const handoff = Promise.withResolvers<void>();
  const released: number[] = [];
  const scope = createAuditScope({ record: noOp });
  let starts = 0;
  const service = createService({ description: "late factory", audits, async clientFactory(audit) {
    const id = ++starts;
    await handoff.promise;
    return { async [Symbol.asyncDispose]() { assert.equal(audit.signal.aborted, false); released.push(id); } };
  } });
  const a = createClient({ service, scope, source: "a" }), b = createClient({ service, scope, source: "b" });
  assert.equal(starts, 2);
  const rejectedA = assert.rejects(a, /scope is closed/), rejectedB = assert.rejects(b, /scope is closed/);
  await scope[Symbol.asyncDispose]();
  assert.deepEqual(released, []);
  await assert.rejects(createClient({ service, scope, source: "never" }), /scope is closed/);
  handoff.resolve();
  await Promise.all([rejectedA, rejectedB]);
  assert.deepEqual(released.sort(), [1, 2]);
  assert.equal(starts, 2);
});

test("a fault during acquisition blocks handoff but waits for final evidence while scope is open", { timeout: 4_000 }, async () => {
  const handoff = Promise.withResolvers<void>(), auditEntered = Promise.withResolvers<void>(), ack = Promise.withResolvers<void>();
  const cause = new Error("failed request"), seen: string[] = [];
  const scope = createAuditScope({ record(source, entry) {
    seen.push(`${source}:${entry.event}`);
    if (entry.event === "request") return Promise.reject(cause);
    auditEntered.resolve();
    return ack.promise;
  } });
  let disposals = 0;
  const service = createService({ description: "cleanup", audits, async clientFactory(audit) {
    try { await audit({ event: "request" }); } catch (caught) { assert.equal(caught, cause); }
    await handoff.promise;
    return { async [Symbol.asyncDispose]() { disposals++; await audit({ event: "final" }); } };
  } });
  const pending = createClient({ service, scope, source: "faulted" });
  const rejection = assert.rejects(pending, /acknowledgement failed/);
  handoff.resolve();
  await auditEntered.promise;
  assert.equal(disposals, 1);
  assert.equal(scope.active, false);
  ack.resolve();
  await rejection;
  assert.deepEqual(seen, ["faulted:request", "faulted:final"]);
  await assert.rejects(scope[Symbol.asyncDispose](), /acknowledgement failed/);
});

test("a disposer recording failure faults siblings without closing their resources", async () => {
  const cause = new Error("disposer ACK failure");
  const seen: string[] = [];
  const scope = createAuditScope({ record(source, entry) {
    seen.push(`${source}:${entry.event}`);
    return source === "failing" ? Promise.reject(cause) : noOp();
  } });
  const service = createService({ description: "disposer audit", audits, async clientFactory(audit) {
    return { async run() {}, [Symbol.asyncDispose]: () => audit({ event: "final" }) };
  } });
  const failing = await createClient({ service, scope, source: "failing" });
  const sibling = await createClient({ service, scope, source: "sibling" });
  const close = failing[Symbol.asyncDispose]();
  await assert.rejects(close, error => error === cause);
  assert.equal(close, failing[Symbol.asyncDispose]());
  await assert.rejects(sibling.run(), { message: "Audit scope acknowledgement failed." });
  assert.deepEqual(seen, ["failing:final"]);
  await sibling[Symbol.asyncDispose]();
  assert.deepEqual(seen, ["failing:final", "sibling:final"]);
  await assert.rejects(scope[Symbol.asyncDispose](), /acknowledgement failed/);
});

test("late handoff retains both admission and cleanup failures", async () => {
  const handoff = Promise.withResolvers<void>();
  const scope = createAuditScope({ record: noOp });
  const service = createService({ description: "late failing cleanup", audits, async clientFactory(audit) {
    await handoff.promise;
    return { async [Symbol.asyncDispose]() { await audit({ event: "final" }); } };
  } });
  const pending = createClient({ service, scope, source: "late" });
  const rejection = assert.rejects(pending, error => error instanceof AggregateError && error.errors.length === 2
    && error.errors.every(cause => cause instanceof Error && cause.message === "Audit scope is closed."));
  await scope[Symbol.asyncDispose]();
  handoff.resolve();
  await rejection;
  assert.equal(scope.auditFailure, undefined);
});

test("ordinary definitions, independent resources, shallow factory snapshots and structural scope adapters", async () => {
  let released = 0, raw: object | undefined;
  const definition = { description: "ordinary service", audits,
    async clientFactory(audit) {
      const root = { async read() { await audit({ event: "request" }); return 7; }, async [Symbol.asyncDispose]() { released++; } };
      raw = root;
      return root;
    },
  } satisfies Service<{ read(): Promise<number>; [Symbol.asyncDispose](): Promise<void> }, typeof audits>;
  const snapshot = createService(definition), variant = createService({ ...definition, description: "variant" });
  assert.equal(snapshot.clientFactory, definition.clientFactory);
  assert.equal(Object.isFrozen(snapshot), true);
  assert.equal(Object.isFrozen(definition), false);
  await using scope = createAuditScope({ record: noOp });
  const structural = { ...scope } satisfies AuditScope;
  // Use a delegating adapter for live state rather than the copied getter values.
  const adapter = { ...structural, get active() { return scope.active; }, get auditFailure() { return scope.auditFailure; } };
  const direct = await definition.clientFactory(scope.createAudit("direct"));
  assert.equal(direct, raw);
  const capturedFactory = snapshot.clientFactory;
  definition.clientFactory = () => { throw new Error("changed"); };
  assert.equal(snapshot.clientFactory, capturedFactory);
  const left = await createClient({ service: snapshot, scope: adapter, source: "left" });
  const right = await createClient({ service: variant, scope, source: "right" });
  assert.notEqual(left, right);
  assert.notEqual(right, raw);
  await left[Symbol.asyncDispose]();
  assert.equal(released, 1);
  assert.equal(await right.read(), 7);
  await right[Symbol.asyncDispose]();
  await scope[Symbol.asyncDispose]();
  assert.equal(released, 2);
  await direct[Symbol.asyncDispose]();
  assert.equal(released, 3);
});

test("managed factories and methods require native Promises and do not invoke arbitrary then getters", async () => {
  await using scope = createAuditScope({ record: noOp });
  const trap = () => assert.fail("Unexpected then read.");
  const hostile = { get then() { return trap(); } };
  const service = createService({ description: "native only", audits: {}, async clientFactory() {
    return { run: (() => hostile) as unknown as () => Promise<never>, throwing(): Promise<void> { throw new Error("sync business throw"); } };
  } });
  for (const fake of [hostile, Object.create(Promise.prototype), new Proxy(Promise.resolve({}), { get: trap })]) {
    const invalid = createService({ description: "Invalid factory result.", audits: {}, clientFactory: () => fake as Promise<object> });
    await assert.rejects(createClient({ service: invalid, scope, source: "invalid" }), TypeError);
  }
  await using client = await createClient({ service, scope, source: "valid" });
  await assert.rejects(client.run(), TypeError);
  await assert.rejects(client.throwing(), /sync business throw/);
  assert.equal(scope.auditFailure, undefined);
});

test("validation avoids ordinary getters and releases malformed client roots with captured disposers", async () => {
  const trap = () => assert.fail("Unexpected getter.");
  let disposed = 0;
  const service = createService({ description: "descriptors", audits: {}, async clientFactory() {
    return { get run() { return trap() as () => Promise<void>; }, async [Symbol.asyncDispose]() { disposed++; } };
  } });
  await using scope = createAuditScope({ record: noOp });
  await assert.rejects(createClient({ service, scope, source: "invalid" }), /Invalid service client method/);
  assert.equal(disposed, 1);
  await assert.rejects(Reflect.apply(createClient, undefined, [{ service: { get clientFactory() { return trap(); } }, scope, source: "getter" }]), /own enumerable clientFactory/);
  await assert.rejects(createClient({ service, scope, source: "" }), /nonempty service source/);
});

test("physical Contract copies interoperate through public objects without a realm registry", async t => {
  const temporary = await mkdtemp(join(tmpdir(), "lychee-contract-copies-"));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const pkg = join(temporary, "node_modules", "@lychee-tools", "contract");
  await mkdir(pkg, { recursive: true });
  await cp(fileURLToPath(new URL("../dist/", import.meta.url)), join(pkg, "dist"), { recursive: true });
  await cp(fileURLToPath(new URL("../package.json", import.meta.url)), join(pkg, "package.json"));
  const entry = join(temporary, "entry.mjs");
  await writeFile(entry, 'export * from "@lychee-tools/contract";');
  const copy: typeof import("@lychee-tools/contract") = await import(pathToFileURL(entry).href);
  assert.notEqual(copy.createClient, createClient);
  const seen: string[] = [];
  const options = { record: (source: string) => { seen.push(source); return noOp(); } };
  await using localScope = createAuditScope(options);
  await using copyScope = copy.createAuditScope(options);
  const definition = {
    description: "Cross-copy audit.", audits,
    async clientFactory(audit: AuditCallback<{ event: keyof typeof audits }>) {
      return { read: () => audit({ event: "request" }) };
    },
  };
  await using localClient = await copy.createClient({ service: createService(definition), scope: localScope, source: "local-scope" });
  await using copyClient = await createClient({ service: copy.createService(definition), scope: copyScope, source: "copy-scope" });
  await localClient.read(); await copyClient.read();
  assert.deepEqual(seen, ["local-scope", "copy-scope"]);
});
