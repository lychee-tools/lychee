import assert from "node:assert/strict";
import { test } from "node:test";
import { createAuditScope } from "@lychee-tools/contract";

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

test("first recording failure wins; only its origin receives the cause, and final evidence is still offered", async () => {
  const ack = Promise.withResolvers<void>(), siblingAck = Promise.withResolvers<void>();
  const seen: string[] = [];
  const scope = createAuditScope({ record(source, entry) {
    seen.push(`${source}:${entry.event}`);
    if (entry.event === "final") return noOp();
    return source === "a" ? ack.promise : siblingAck.promise;
  } });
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
  await assert.rejects(scope[Symbol.asyncDispose](), /acknowledgement failed/);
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
