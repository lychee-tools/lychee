import assert from "node:assert/strict";
import { cp, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createAuditScope, createService, isService, type Audit, type AuditCallback, type ServiceDefinition } from "@lychee-tools/contract";

const audits = { request: { description: "Starting work." }, response: { description: "Finishing work." } } as const;
const noOp = () => Promise.resolve();

test("audit scopes require record and never look up the old audit option", async () => {
  const legacy = { get audit() { throw new Error("The legacy option must not be read."); } };
  for (const args of [[], [{}], [{ record: null }], [{ audit: noOp }], [legacy]]) {
    assert.throws(() => Reflect.apply(createAuditScope, undefined, args), {
      name: "TypeError", message: "createAuditScope requires a record(source, entry) callback.",
    });
  }
  const options = Object.defineProperty({ record: noOp }, "audit", Object.getOwnPropertyDescriptor(legacy, "audit")!);
  await using scope = createAuditScope(options);
  assert.equal(scope.auditFailure, undefined);
});

test("direct scopes isolate failures, prevent caught ACK errors from reporting success, and drain final evidence", async () => {
  const secret = new Error("private sink details");
  const seen: string[] = [];
  const scope = createAuditScope({ record(source, entry) {
    seen.push(`${source}:${entry.event}`);
    if (source === "fault" && entry.event === "request") throw secret;
    return noOp();
  } });
  const gate = Promise.withResolvers<void>();
  let released = 0, started = 0, signalled = false;
  let firstSignal: AbortSignal | undefined;
  const business = createService({ description: "Business operations.", audits, clientFactory(audit) {
    if (firstSignal) {
      assert.notEqual(audit.signal, firstSignal);
      assert.equal(audit.signal.aborted, false);
    } else firstSignal = audit.signal;
    audit.signal.addEventListener("abort", () => { signalled = true; }, { once: true });
    return Promise.resolve({
      run(request: { number: number }) {
        started++; const { number } = request;
        return gate.promise.then(async () => { await audit({ event: "response" }); return number; });
      },
      reject() { return Promise.reject(new Error("ordinary business failure")); },
      async [Symbol.asyncDispose]() { released++; },
    });
  } });
  const trigger = createService({ description: "Audit gate.", audits, async clientFactory(audit) {
    assert.equal(audit.signal, firstSignal);
    return { async run() {
      try { await audit({ event: "request" }); }
      catch (cause) { assert.equal(cause, secret); }
      return true;
    } };
  } });
  const sibling = await business.createClient(scope, "sibling");
  const fault = await trigger.createClient(scope, "fault");
  await assert.rejects(sibling.reject(), /ordinary business failure/);
  assert.equal(scope.auditFailure, undefined);
  const run = sibling.run;
  const admitted = run({ number: 42 });
  assert.ok(admitted instanceof Promise);
  assert.equal(started, 1);
  await assert.rejects(fault.run(), { message: "Audit scope acknowledgement failed." });
  assert.ok(signalled);
  assert.deepEqual(scope.auditFailure, { source: "fault", cause: secret });
  await assert.rejects(run({ number: 43 }), { message: "Audit scope acknowledgement failed." });
  await assert.rejects(business.createClient(scope, "not-started"), /acknowledgement failed/);
  assert.equal(started, 1);
  const close = scope[Symbol.asyncDispose]();
  assert.equal(close, scope[Symbol.asyncDispose]());
  gate.resolve();
  await assert.rejects(admitted, /acknowledgement failed/);
  await assert.rejects(close, /acknowledgement failed/);
  assert.deepEqual(seen, ["fault:request", "sibling:response"]);
  assert.equal(released, 1);

  {
    await using independent = createAuditScope({ record: noOp });
    const client = await business.createClient(independent, "fresh");
    const request = { number: 7 };
    const read = client.run(request);
    request.number = 8;
    assert.equal(await read, 7);
    assert.equal(independent.auditFailure, undefined);
  }
  assert.equal(released, 2);
});

test("an issued audit is a directly passable function with an immutable signal", async () => {
  const seen: string[] = [];
  const scope = createAuditScope({ async record(this: void, source, entry) {
    assert.equal(this, undefined);
    seen.push(`${source}:${entry.event}`);
  } });
  let issued: Audit<{ event: keyof typeof audits }> | undefined;
  const service = createService({ description: "Callable audit.", audits, async clientFactory(audit) {
    issued = audit;
    assert.equal(typeof audit, "function");
    assert.ok(audit.signal instanceof AbortSignal);
    assert.equal(Reflect.set(audit, "signal", new AbortController().signal), false);
    assert.equal(Reflect.deleteProperty(audit, "signal"), false);
    assert.throws(() => Object.defineProperty(audit, "signal", { value: undefined }), TypeError);
    assert.equal("abort" in audit, false);
    assert.equal("abort" in audit.signal, false);
    assert.equal("auditFailure" in audit, false);
    const emit: AuditCallback<{ event: "request" }> = audit;
    const ack = emit({ event: "request" });
    assert.ok(ack instanceof Promise);
    await ack;
    await assert.rejects(Reflect.apply(audit, undefined, []), /exactly one entry/);
    await assert.rejects(Reflect.apply(audit, undefined, [{ event: "request" }, "other"]), /exactly one entry/);
    return {};
  } });
  await service.createClient(scope, "origin");
  assert.deepEqual(seen, ["origin:request"]);
  assert.equal(scope.auditFailure, undefined);
  await scope[Symbol.asyncDispose]();
  assert.ok(issued);
  assert.equal(issued.signal.aborted, false);
  await assert.rejects(issued({ event: "response" }), /closed/);
  assert.deepEqual(seen, ["origin:request"]);
});

test("source aliases keep the factory audit binding, raw receiver, and one client lifetime", async () => {
  let released = 0, raw: { run(): Promise<void>; [Symbol.asyncDispose](): Promise<void> } | undefined;
  const seen: string[] = [];
  const factory = async function (this: void, audit: Audit<{ event: keyof typeof audits }>) {
    assert.equal(this, undefined);
    await audit({ event: "request" });
    return raw ??= {
      run() { assert.equal(this, raw); return audit({ event: "response" }); },
      async [Symbol.asyncDispose]() { assert.equal(this, raw); assert.equal(audit.signal.aborted, false); released++; },
    };
  };
  const definition = { description: "Aliased roots.", audits, clientFactory: factory };
  const service = createService(definition);
  definition.clientFactory = () => { throw new Error("Factory snapshot changed."); };
  await using scope = createAuditScope({ record(source, entry) { seen.push(`${source}:${entry.event}`); return noOp(); } });
  const first = await service.createClient(scope, "owner"), second = await service.createClient(scope, "alias");
  assert.equal(first, second);
  assert.notEqual(first, raw);
  assert.notEqual(first.run, raw!.run);
  const { run } = second;
  await run();
  const dispose = first[Symbol.asyncDispose]();
  assert.equal(dispose, second[Symbol.asyncDispose]());
  await dispose;
  await assert.rejects(run(), /closed/);
  await assert.rejects(service.createClient(scope, "late"), /closed/);
  assert.deepEqual(seen, ["owner:request", "alias:request", "owner:response", "late:request"]);
  await scope[Symbol.asyncDispose]();
  assert.equal(released, 1);
});

test("a raw typed definition can be reused and can supply a test variant", async () => {
  type Client = { read(): Promise<number> };
  const events = { read: { description: "Read the counter." } } as const;
  const definition = {
    description: "Counter",
    audits: events,
    async clientFactory(audit) {
      return { async read() { await audit({ event: "read" }); return 1; } };
    },
  } as const satisfies ServiceDefinition<Client, typeof events>;
  const original = createService(definition);
  const reused = createService(definition);
  const variant = createService({
    ...definition,
    async clientFactory(audit) {
      return { async read() { await audit({ event: "read" }); return 2; } };
    },
  });

  assert.notEqual(original, reused);
  assert.ok(!isService(definition));
  const seen: string[] = [];
  await using scope = createAuditScope({ record(source, entry) {
    seen.push(`${source}:${entry.event}`); return noOp();
  } });
  for (const [service, source, result] of [[original, "original", 1], [reused, "reused", 1], [variant, "variant", 2]] as const) {
    const client = await service.createClient(scope, source);
    assert.equal(await client.read(), result);
  }
  assert.deepEqual(seen, ["original:read", "reused:read", "variant:read"]);
});

test("close waits on late factories, drains disposer audit, and never reissues a client", { timeout: 4_000 }, async () => {
  const handoff = Promise.withResolvers<void>(), disposed = Promise.withResolvers<void>();
  const auditEntered = Promise.withResolvers<void>(), ack = Promise.withResolvers<void>();
  let released = 0;
  const scope = createAuditScope({ record() { auditEntered.resolve(); return ack.promise; } });
  const delayed = createService({ description: "Slow creation.", audits, async clientFactory(audit) {
    await handoff.promise;
    return { async [Symbol.asyncDispose]() {
      released++; await audit({ event: "response" }); disposed.resolve(); assert.equal(audit.signal.aborted, false);
    } };
  } });
  const waitsForCleanup = createService({ description: "Independent creation.", audits: {}, async clientFactory() {
    await disposed.promise;
    return {};
  } });
  const first = delayed.createClient(scope, "late"), second = waitsForCleanup.createClient(scope, "second");
  const close = scope[Symbol.asyncDispose]();
  handoff.resolve();
  await auditEntered.promise;
  const refusal = assert.rejects(first, /closed/);
  await assert.rejects(delayed.createClient(scope, "late"), /closed/);
  assert.equal(released, 1);
  let closed = false;
  void close.then(() => { closed = true; });
  assert.equal(await Promise.race([close.then(() => "closed"), Promise.resolve("pending")]), "pending");
  assert.equal(closed, false);
  ack.resolve();
  await Promise.all([refusal, assert.rejects(second, /closed/), close]);
  assert.equal(scope.auditFailure, undefined);
});

test("healthy scope close drains an admitted method and its audit without aborting", async () => {
  const finish = Promise.withResolvers<void>();
  const seen: string[] = [];
  const scope = createAuditScope({ record(source, entry) {
    seen.push(`${source}:${entry.event}`); return noOp();
  } });
  const service = createService({ description: "Drain an active call.", audits, async clientFactory(audit) {
    return { async run() {
      await finish.promise;
      assert.equal(audit.signal.aborted, false);
      await audit({ event: "response" });
      return 7;
    } };
  } });
  const client = await service.createClient(scope, "active");
  const active = client.run();
  const close = scope[Symbol.asyncDispose]();
  await assert.rejects(client.run(), /closed/);
  assert.equal(await Promise.race([close.then(() => "closed"), Promise.resolve("pending")]), "pending");
  finish.resolve();
  assert.equal(await active, 7);
  await close;
  assert.deepEqual(seen, ["active:response"]);
  assert.equal(scope.auditFailure, undefined);
});

test("first rejected ACK wins a race and subsequent sink errors do not reveal their cause", async () => {
  const a = Promise.withResolvers<void>(), b = Promise.withResolvers<void>();
  const scope = createAuditScope({ record: source => source === "a" ? a.promise : b.promise });
  const service = createService({ description: "Collect ACKs.", audits, async clientFactory(audit) {
    return { audit: () => audit({ event: "request" }) };
  } });
  const ca = await service.createClient(scope, "a"), cb = await service.createClient(scope, "b");
  const one = ca.audit(), two = cb.audit(), close = scope[Symbol.asyncDispose]();
  const bad = new Error("first private reason"), late = new Error("second private reason");
  b.reject(bad);
  await assert.rejects(two, cause => cause === bad);
  a.reject(late);
  await assert.rejects(one, { message: "Audit scope acknowledgement failed." });
  await assert.rejects(close, { message: "Audit scope acknowledgement failed." });
  assert.deepEqual(scope.auditFailure, { source: "b", cause: bad });
});

for (const phase of ["request", "response"] as const) test(`failed ${phase} ACK neither fakes success nor retries an uncertain effect`, async () => {
  let effects = 0;
  const seen: string[] = [];
  const secret = new Error("private recorder failure");
  const scope = createAuditScope({ record(_source, entry) {
    seen.push(entry.event);
    return entry.event === phase ? Promise.reject(secret) : noOp();
  } });
  const service = createService({ description: "A side effect between ACKs.", audits, async clientFactory(audit) {
    return {
      cancel: () => Promise.reject(new DOMException("Cancelled by a caller", "AbortError")),
      async apply() {
        await audit({ event: "request" });
        effects++;
        try { await audit({ event: "response" }); }
        catch (cause) {
          assert.equal(cause, secret);
          assert.equal(audit.signal.reason.message, "Audit scope acknowledgement failed.");
          assert.equal(audit.signal.reason.cause, undefined);
          throw new Error("Effect took place but recording failed.");
        }
      },
    };
  } });
  const client = await service.createClient(scope, "writer");
  await assert.rejects(client.cancel(), { name: "AbortError" });
  assert.equal(scope.auditFailure, undefined);
  await assert.rejects(client.apply(), phase === "request" ? cause => cause === secret : /Effect took place/);
  await assert.rejects(client.apply(), /acknowledgement failed/);
  await assert.rejects(scope[Symbol.asyncDispose](), /acknowledgement failed/);
  assert.equal(effects, phase === "request" ? 0 : 1);
  assert.deepEqual(seen, phase === "request" ? ["request"] : ["request", "response"]);
});

test("client disposal does not close siblings, but a real disposer ACK failure faults their scope", async () => {
  const secret = new Error("final record failed");
  const scope = createAuditScope({ record: () => Promise.reject(secret) });
  const silent = createService({ description: "No audit events.", audits: {}, async clientFactory(audit) {
    return { read() { return Promise.resolve(audit.signal.aborted); } };
  } });
  const resource = createService({ description: "Final record.", audits, async clientFactory(audit) {
    return { [Symbol.asyncDispose]: () => audit({ event: "response" }) };
  } });
  const a = await silent.createClient(scope, "a"), b = await silent.createClient(scope, "b");
  await a[Symbol.asyncDispose]();
  await assert.rejects(a.read(), /closed/);
  assert.equal(await b.read(), false);
  const client = await resource.createClient(scope, "resource");
  await assert.rejects(client[Symbol.asyncDispose](), error => error === secret);
  await assert.rejects(b.read(), { message: "Audit scope acknowledgement failed." });
  await assert.rejects(scope[Symbol.asyncDispose](), AggregateError);
  assert.deepEqual(scope.auditFailure, { source: "resource", cause: secret });
});

test("rejected factory audit blocks handoff even when caught; acquired resources still close", async () => {
  const scope = createAuditScope({ record: () => Promise.reject(new Error("failed request")) });
  let disposed = 0;
  const service = createService({ description: "Catches factory ACK rejection.", audits, async clientFactory(audit) {
    try { await audit({ event: "request" }); } catch { /* Mimic a business path translating failure. */ }
    return { async [Symbol.asyncDispose]() { disposed++; } };
  } });
  await assert.rejects(service.createClient(scope, "factory"), /acknowledgement failed/);
  await assert.rejects(scope[Symbol.asyncDispose](), /acknowledgement failed/);
  assert.equal(disposed, 1);
});

test("acquisition rejects lookalike scopes and invalid sources without exposing the factory", async () => {
  await using scope = createAuditScope({ record: noOp });
  let calls = 0, traps = 0;
  const trap = () => { traps++; throw new Error("Unexpected access."); };
  const service = createService({ description: "Acquisition validation.", audits: {}, async clientFactory() {
    calls++;
    return {};
  } });
  for (const fake of [null, () => noOp(), {}, { ...scope }, { createClient: trap }, new Proxy(scope, { get: trap, getOwnPropertyDescriptor: trap })]) {
    const result = Reflect.apply(service.createClient, undefined, [fake, "service"]);
    assert.ok(result instanceof Promise);
    await assert.rejects(result, { name: "TypeError", message: "Pass a scope from createAuditScope to createClient." });
  }
  for (const args of [[scope], [scope, ""], [scope, 0], [scope, { toString: trap }]]) {
    const result = Reflect.apply(service.createClient, undefined, args);
    assert.ok(result instanceof Promise);
    await assert.rejects(result, { name: "TypeError", message: "A nonempty service source is required." });
  }
  assert.equal(calls, 0);
  assert.equal(traps, 0);
  assert.equal(scope.auditFailure, undefined);
  await service.createClient(scope, "service");
  assert.equal(calls, 1);
});

test("factories and business calls must return native Promises", async () => {
  await using scope = createAuditScope({ record: noOp });
  let traps = 0;
  const trap = () => { traps++; throw new Error("Unexpected then read."); };
  const hostile = { get then() { return trap(); } };
  const service = createService({ description: "Runtime checks.", audits: {}, async clientFactory() {
    return { run: (() => hostile) as unknown as () => Promise<never>, throwing(): Promise<void> { throw new Error("sync business throw"); } };
  } });
  for (const fake of [hostile, Object.create(Promise.prototype), new Proxy(Promise.resolve({}), { get: trap }), { get: trap }]) {
    const invalid = createService({ description: "Invalid factory result.", audits: {}, clientFactory: () => fake as Promise<object> });
    await assert.rejects(invalid.createClient(scope, "invalid"), TypeError);
  }
  const client = await service.createClient(scope, "service");
  await assert.rejects(client.run(), TypeError);
  await assert.rejects(client.throwing(), /sync business throw/);
  assert.equal(traps, 0);
  assert.equal(scope.auditFailure, undefined);
});

test("only descriptors are read; valid disposers on malformed client roots still run", async () => {
  let touched = 0, disposed = 0;
  const trap = () => { touched++; throw new Error("Unexpected getter."); };
  const definition = { description: "Descriptor checks.", audits: {}, async clientFactory() {
    return { get run() { return trap() as () => Promise<void>; }, async [Symbol.asyncDispose]() { disposed++; } };
  }, get unused() { return trap(); } };
  const service = createService(definition);
  assert.equal(Object.getOwnPropertyDescriptor(service, "unused")?.get, Object.getOwnPropertyDescriptor(definition, "unused")?.get);
  {
    await using scope = createAuditScope({ record: noOp });
    await assert.rejects(service.createClient(scope, "invalid"), /Invalid service client method/);
    assert.equal(touched, 0);
  }
  assert.equal(disposed, 1);
});

test("distinct physical package copies recognize Services and accept each other's audit scopes", async t => {
  const temporary = await mkdtemp(join(tmpdir(), "lychee-contract-copies-"));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const pkg = join(temporary, "node_modules", "@lychee-tools", "contract");
  await mkdir(pkg, { recursive: true });
  await cp(fileURLToPath(new URL("../dist/", import.meta.url)), join(pkg, "dist"), { recursive: true });
  await cp(fileURLToPath(new URL("../package.json", import.meta.url)), join(pkg, "package.json"));
  const entry = join(temporary, "entry.mjs");
  await writeFile(entry, 'export * from "@lychee-tools/contract";');
  const copy: typeof import("@lychee-tools/contract") = await import(pathToFileURL(entry).href);
  assert.notEqual(copy.createService, createService);
  assert.notEqual(copy.createAuditScope, createAuditScope);
  const seen: string[] = [];
  const options = { record: (source: string) => { seen.push(source); return noOp(); } };
  await using localScope = createAuditScope(options);
  await using copyScope = copy.createAuditScope(options);
  const definition = {
    description: "Cross-copy audit.",
    audits,
    async clientFactory(audit: Audit<{ event: keyof typeof audits }>) {
      return { read: () => audit({ event: "request" }) };
    },
  };
  const localService = createService(definition), copyService = copy.createService(definition);
  assert.ok(isService(copyService));
  assert.ok(copy.isService(localService));
  assert.ok(!copy.isService({ ...localService }));
  await (await copyService.createClient(localScope, "local-scope")).read();
  await (await localService.createClient(copyScope, "copy-scope")).read();
  assert.deepEqual(seen, ["local-scope", "copy-scope"]);
});
