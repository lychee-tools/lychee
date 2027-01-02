import assert from "node:assert/strict";
import { test } from "node:test";
import { createAuditScope, createClient, createService, type AuditScopeOptions } from "@lychee-tools/contract";

const noOp = () => Promise.resolve();

test("scope exposes only recording and shutdown; a callback is callable with an immutable signal", async () => {
  const seen: string[] = [];
  await using scope = createAuditScope({ async record(this: void, source, entry) {
    assert.equal(this, undefined);
    seen.push(`${source}:${entry.event}`);
  } });
  assert.deepEqual(Reflect.ownKeys(scope), ["active", "auditFailure", "createAudit", Symbol.asyncDispose]);
  for (const bad of [undefined, "", 0]) assert.throws(() => Reflect.apply(scope.createAudit, undefined, [bad]), /nonempty service source/);
  const audit = scope.createAudit("one"), other = scope.createAudit("two");
  assert.equal(typeof audit, "function");
  assert.equal(audit.signal, other.signal);
  assert.equal(Reflect.set(audit, "signal", new AbortController().signal), false);
  assert.equal(Reflect.deleteProperty(audit, "signal"), false);
  assert.throws(() => Object.defineProperty(audit, "signal", { value: undefined }), TypeError);
  assert.equal("abort" in audit.signal, false);
  assert.equal("auditFailure" in audit, false);
  const ack = audit({ event: "read" });
  assert.ok(ack instanceof Promise);
  await ack;
  await other({ event: "closed" });
  await assert.rejects(Reflect.apply(audit, undefined, []), /exactly one entry/);
  assert.deepEqual(seen, ["one:read", "two:closed"]);
  assert.equal(scope.active, true);
  assert.equal(scope.auditFailure, undefined);
});

test("scope requires record and does not consult the removed audit option", async () => {
  const legacy = { get audit() { return assert.fail("legacy option must not be read"); } };
  for (const args of [[], [{}], [{ record: null }], [{ audit: noOp }], [legacy]]) {
    assert.throws(() => Reflect.apply(createAuditScope, undefined, args), /requires a record\(source, entry\)/);
  }
  const options = Object.defineProperty({ record: noOp }, "audit", Object.getOwnPropertyDescriptor(legacy, "audit")!);
  await using scope = createAuditScope(options);
  assert.equal(scope.active, true);
});

test("scope accepts only an own function-valued options disposer and does not invoke an accessor", () => {
  const trap = () => assert.fail("options disposer accessor must not run");
  for (const options of [
    { record: noOp, [Symbol.asyncDispose]: null },
    { record: noOp, [Symbol.asyncDispose]: undefined },
    { record: noOp, get [Symbol.asyncDispose]() { return trap(); } },
    Object.assign(Object.create({ [Symbol.asyncDispose]: trap }), { record: noOp }),
  ]) {
    assert.throws(() => Reflect.apply(createAuditScope, undefined, [options]), /Invalid audit scope options disposer/);
  }
});

test("first recording failure wins; only its origin receives the cause, and final evidence is still offered", async () => {
  const ack = Promise.withResolvers<void>(), siblingAck = Promise.withResolvers<void>();
  const seen: string[] = [];
  let disposals = 0;
  const scope = createAuditScope({ record(source, entry) {
    seen.push(`${source}:${entry.event}`);
    if (entry.event === "final") return noOp();
    return source === "a" ? ack.promise : siblingAck.promise;
  }, async [Symbol.asyncDispose]() { disposals++; } });
  const a = scope.createAudit("a"), b = scope.createAudit("b");
  const pendingA = a({ event: "pending" }), pendingB = b({ event: "pending" });
  const secret = new Error("private cause");
  siblingAck.reject(secret);
  await assert.rejects(pendingB, cause => cause === secret);
  assert.equal(scope.active, false);
  assert.deepEqual(scope.auditFailure, { source: "b", cause: secret });
  assert.equal(a.signal.aborted, true);
  assert.equal(a.signal.reason.message, "Audit scope acknowledgement failed.");
  assert.equal(a.signal.reason.cause, undefined);
  assert.throws(() => scope.createAudit("late"), /acknowledgement failed/);
  ack.reject(new Error("other private cause"));
  await assert.rejects(pendingA, { message: "Audit scope acknowledgement failed." });
  await a({ event: "final" });
  assert.deepEqual(seen, ["a:pending", "b:pending", "a:final"]);
  const closing = scope[Symbol.asyncDispose]();
  await assert.rejects(closing, /acknowledgement failed/);
  assert.equal(scope[Symbol.asyncDispose](), closing);
  assert.equal(disposals, 1);
  await assert.rejects(a({ event: "too-late" }), /scope is closed/);
});

test("reentrant scope close drains the ACK registered before record without aborting", async () => {
  const ack = Promise.withResolvers<void>();
  let closing: Promise<void> | undefined;
  const scope = createAuditScope({ record() {
    closing = scope[Symbol.asyncDispose]();
    return ack.promise;
  } });
  const audit = scope.createAudit("reentrant");
  const recording = audit({ event: "started" });
  assert.ok(closing);
  assert.equal(closing, scope[Symbol.asyncDispose]());
  assert.equal(scope.active, false);
  assert.equal(audit.signal.aborted, false);
  assert.throws(() => scope.createAudit("late"), /scope is closed/);
  await assert.rejects(audit({ event: "late" }), /scope is closed/);
  let closed = false;
  void closing.then(() => { closed = true; });
  await Promise.resolve();
  assert.equal(closed, false);
  ack.resolve();
  await Promise.all([closing, recording]);
  assert.equal(audit.signal.aborted, false);
});

test("scope drains every admitted ACK before awaiting its captured disposer once", { timeout: 4_000 }, async () => {
  const first = Promise.withResolvers<void>(), last = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const seen: string[] = [];
  const options = {
    async record(source) {
      await (source === "first" ? first.promise : last.promise);
      seen.push(source);
    },
    async [Symbol.asyncDispose](...args: []): Promise<void> {
      assert.equal(this, options);
      assert.deepEqual(args, []);
      assert.equal(scope[Symbol.asyncDispose](), closing);
      seen.push("disposer");
      entered.resolve();
      await finish.promise;
    },
  } satisfies AuditScopeOptions;
  Object.defineProperty(options, Symbol.asyncDispose, { enumerable: false });
  const scope = createAuditScope(options);
  options[Symbol.asyncDispose] = async () => { assert.fail("must use captured disposer"); };
  const a = scope.createAudit("first"), b = scope.createAudit("last");
  const recordingA = a({ event: "pending" }), recordingB = b({ event: "pending" });
  const closing = scope[Symbol.asyncDispose]();
  assert.equal(closing, scope[Symbol.asyncDispose]());
  assert.equal(scope.active, false);
  assert.throws(() => scope.createAudit("new"), /scope is closed/);
  await assert.rejects(a({ event: "late" }), /scope is closed/);
  first.resolve();
  await recordingA;
  assert.deepEqual(seen, ["first"]);
  last.resolve();
  await recordingB;
  await entered.promise;
  assert.deepEqual(seen, ["first", "last", "disposer"]);
  let closed = false;
  void closing.then(() => { closed = true; });
  await Promise.resolve();
  assert.equal(closed, false);
  finish.resolve();
  await Promise.all([closing, scope[Symbol.asyncDispose]()]);
  assert.deepEqual(seen, ["first", "last", "disposer"]);
  assert.equal(scope.auditFailure, undefined);
  assert.equal(a.signal.aborted, false);
});

test("cleanup failure alone is reported without latching an ACK fault or aborting", async () => {
  const cleanup = new Error("cleanup failure");
  let calls = 0;
  const scope = createAuditScope({ record: noOp, [Symbol.asyncDispose](): Promise<void> { calls++; throw cleanup; } });
  const audit = scope.createAudit("one");
  const closing = scope[Symbol.asyncDispose]();
  await assert.rejects(closing, cause => cause === cleanup);
  assert.equal(scope[Symbol.asyncDispose](), closing);
  assert.equal(calls, 1);
  assert.equal(scope.auditFailure, undefined);
  assert.equal(audit.signal.aborted, false);
});

test("pending ACK failure still allows cleanup and both failures retain their diagnostics", async () => {
  const ack = Promise.withResolvers<void>(), siblingAck = Promise.withResolvers<void>();
  const secret = new Error("private ACK failure"), cleanup = new Error("cleanup failure");
  let disposed = 0;
  const scope = createAuditScope({ record: source => source === "origin" ? ack.promise : siblingAck.promise,
    async [Symbol.asyncDispose]() {
      assert.deepEqual(scope.auditFailure, { source: "origin", cause: secret });
      disposed++;
      throw cleanup;
    },
  });
  const origin = scope.createAudit("origin"), sibling = scope.createAudit("sibling");
  const recording = origin({ event: "pending" }), surviving = sibling({ event: "also-pending" });
  const rejectedRecording = assert.rejects(recording, cause => cause === secret);
  const close = scope[Symbol.asyncDispose]();
  const rejectedClose = assert.rejects(close, error => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.message, "Audit scope finalization failed.");
    assert.equal(error.errors.length, 2);
    assert.ok(error.errors[0] instanceof Error);
    assert.equal(error.errors[0].message, "Audit scope acknowledgement failed.");
    assert.equal(error.errors[0].cause, undefined);
    assert.equal(error.errors[1], cleanup);
    return true;
  });
  await Promise.resolve();
  assert.equal(disposed, 0);
  ack.reject(secret);
  await rejectedRecording;
  assert.equal(disposed, 0);
  siblingAck.resolve();
  await Promise.all([surviving, rejectedClose]);
  assert.equal(disposed, 1);
  assert.deepEqual(scope.auditFailure, { source: "origin", cause: secret });
  assert.equal(sibling.signal.reason.message, "Audit scope acknowledgement failed.");
  assert.equal(sibling.signal.reason.cause, undefined);
});

test("await using closes the client and records its final evidence before closing the recorder", async () => {
  const seen: string[] = [];
  {
    await using scope = createAuditScope({
      async record(source, entry) { seen.push(`${source}:${entry.event}`); },
      async [Symbol.asyncDispose]() { seen.push("recorder"); },
    });
    const service = createService({
      description: "Client with final evidence.",
      audits: { closed: { description: "Client closed." } },
      async clientFactory(audit) {
        return {
          async [Symbol.asyncDispose]() {
            seen.push("client");
            await audit({ event: "closed" });
          },
        };
      },
    });
    await using client = await createClient({ service, scope, source: "owned" });
    assert.equal(typeof client[Symbol.asyncDispose], "function");
    assert.deepEqual(seen, []);
  }
  assert.deepEqual(seen, ["client", "owned:closed", "recorder"]);
});
