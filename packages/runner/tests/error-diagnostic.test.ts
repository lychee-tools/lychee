import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { diagnostic } from "../diagnostic.ts";
import { RunnerError, error } from "../errors.ts";
import { runError } from "../job/errors.ts";
import type { JsonValue } from "@lychee-tools/contract";

function object(value: JsonValue): Record<string, JsonValue> {
  assert.equal(typeof value, "object");
  assert.notEqual(value, null);
  assert.equal(Array.isArray(value), false);
  return value as Record<string, JsonValue>;
}

function stringField(value: Record<string, JsonValue>, key: string): string {
  assert.equal(typeof value[key], "string");
  return value[key] as string;
}

function assertWellFormed(value: JsonValue): void {
  if (typeof value === "string") assert.equal(value.isWellFormed(), true);
  else if (Array.isArray(value)) value.forEach(assertWellFormed);
  else if (value && typeof value === "object") Object.values(value).forEach(assertWellFormed);
}

test("audit diagnostics retain separate read and domain failures without copying their snapshots", () => {
  const operation = Object.assign(new Error("DOMAIN_FAILURE"), { code: "CONFLICT", snapshot: { privateData: "NOT_A_DIAGNOSTIC_PAYLOAD" } });
  const read = Object.assign(new Error("LEDGER_AUDIT_FAILURE", { cause: new Error("LEDGER_SINK_FAILURE") }), { operationError: operation });
  const audit = Object.assign(new Error("STORAGE_AUDIT_FAILURE", { cause: new Error("STORAGE_SINK_FAILURE") }), { readError: read });
  const captured = object(diagnostic(audit)), reading = object(captured.readError);
  assert.equal(object(captured.cause).message, "STORAGE_SINK_FAILURE");
  assert.equal(object(reading.cause).message, "LEDGER_SINK_FAILURE");
  assert.equal(object(reading.operationError).message, "DOMAIN_FAILURE");
  assert.equal(object(reading.operationError).code, "CONFLICT");
  assert.doesNotMatch(JSON.stringify(captured), /NOT_A_DIAGNOSTIC_PAYLOAD|privateData/);
  let reads = 0;
  const hostile = Object.defineProperty(new Error("HOSTILE"), "operationError", { get() { reads++; throw new Error("UNSAFE"); } });
  assert.equal(object(diagnostic(hostile)).operationError, undefined);
  assert.equal(reads, 0);
  const explicitUndefined = Object.defineProperty(new Error("UNDEFINED_OPERATION"), "operationError", { value: undefined });
  assert.deepEqual(object(diagnostic(explicitUndefined)).operationError, { thrownType: "undefined" });
});

test("diagnostic captures same-realm native Error stack and inherited name", () => {
  const thrown = new TypeError("native failure");
  assert.equal(Object.hasOwn(thrown, "name"), false);

  const captured = object(diagnostic(thrown));

  assert.equal(captured.name, "TypeError");
  assert.equal(captured.message, "native failure");
  assert.match(stringField(captured, "stack"), /TypeError: native failure/);

  const foreignError: unknown = runInNewContext("new TypeError('foreign failure')"), foreign = object(diagnostic(foreignError));
  assert.equal(foreign.name, "TypeError");
  assert.equal(foreign.message, "foreign failure");
  const stack = Object.getOwnPropertyDescriptor(foreignError, "stack");
  if (stack && "value" in stack) assert.equal(foreign.stack, stack.value);
  else assert.equal(foreign.stack, undefined);
});

test("diagnostic preserves primitive thrown values meaningfully", () => {
  assert.deepEqual(diagnostic(null), { thrown: null });
  assert.deepEqual(diagnostic(false), { thrown: false });
  assert.deepEqual(diagnostic(0), { thrown: 0 });
  assert.deepEqual(diagnostic(undefined), { thrownType: "undefined" });
  assert.deepEqual(diagnostic("plain thrown"), { thrown: "plain thrown" });
});

test("diagnostic marks cycles and bounds deep, wide, and huge values", () => {
  const cycle = new Error("cycle");
  Object.defineProperty(cycle, "cause", { value: cycle, configurable: true });
  assert.equal(object(diagnostic(cycle)).cause, "[Circular]");

  let deep: Error = new Error("leaf");
  for (let index = 0; index < 20; index++) deep = new Error(`layer ${index}`, { cause: deep });
  assert.match(JSON.stringify(diagnostic(deep)), /Truncated/);

  const aggregate = new AggregateError(Array.from({ length: 50 }, (_, index) => new Error(`wide ${index}`)), "wide");
  const aggregateDiagnostic = object(diagnostic(aggregate));
  assert.equal(Array.isArray(aggregateDiagnostic.errors), true);
  assert.ok((aggregateDiagnostic.errors as JsonValue[]).length <= 13);
  assert.match(JSON.stringify(aggregateDiagnostic), /Truncated/);

  const huge = diagnostic(new Error(`huge ${"A".repeat(100_000)}`));
  const serialized = JSON.stringify(huge);
  assert.ok(serialized.length < 20_000, serialized.length.toString());
  assert.match(serialized, /Truncated/);
});

test("diagnostic does not invoke proxies, accessors, toJSON, custom stack, or replaced prepareStackTrace", () => {
  let getterCalls = 0;
  const getterObject = Object.defineProperties({ toJSON() { throw new Error("toJSON called"); } }, {
    name: { get() { getterCalls++; throw new Error("name getter called"); } },
    message: { get() { getterCalls++; throw new Error("message getter called"); } },
    stack: { get() { getterCalls++; throw new Error("stack getter called"); } },
    cause: { get() { getterCalls++; throw new Error("cause getter called"); } },
  });
  assert.deepEqual(diagnostic(getterObject), { thrownType: "object" });
  assert.equal(getterCalls, 0);

  const proxy = new Proxy({}, {
    getOwnPropertyDescriptor() { throw new Error("proxy descriptor called"); },
    getPrototypeOf() { throw new Error("proxy prototype called"); },
    get() { throw new Error("proxy get called"); },
  });
  assert.deepEqual(diagnostic(proxy), { thrownType: "object", omitted: "[Proxy omitted]" });
  const native = new Error("original");
  Object.defineProperty(native, "message", { configurable: true, get() { getterCalls++; return "unsafe"; } });
  assert.equal(object(diagnostic(native)).stack, undefined);
  assert.equal(getterCalls, 0);

  const originalPrepare = Object.getOwnPropertyDescriptor(Error, "prepareStackTrace");
  let prepareCalls = 0;
  Object.defineProperty(Error, "prepareStackTrace", { configurable: true, writable: true, value() { prepareCalls++; return "unsafe stack"; } });
  try {
    const prepared = object(diagnostic(new Error("prepare safety")));
    assert.equal(prepareCalls, 0);
    assert.match(stringField(prepared, "stack"), /prepare safety/);
    assert.equal(Object.getOwnPropertyDescriptor(Error, "prepareStackTrace")?.value instanceof Function, true);
  } finally {
    if (originalPrepare) Object.defineProperty(Error, "prepareStackTrace", originalPrepare);
    else Reflect.deleteProperty(Error, "prepareStackTrace");
  }
});

test("native stack capture bypasses a formatter installed before module initialization and restores it", async () => {
  const original = Object.getOwnPropertyDescriptor(Error, "prepareStackTrace");
  let calls = 0;
  const formatter = () => { calls++; return "SYNTHETIC_CUSTOM_FORMATTER_SECRET"; };
  Object.defineProperty(Error, "prepareStackTrace", { configurable: true, writable: true, value: formatter });
  const installed = Object.getOwnPropertyDescriptor(Error, "prepareStackTrace");
  try {
    // @ts-expect-error Node supports URL queries on relative module specifiers; TypeScript does not model this cache key.
    const module: typeof import("../diagnostic.ts") = await import("../diagnostic.ts?preinstalled-formatter");
    const captured = module.diagnostic(new Error("SYNTHETIC_NATIVE_ERROR"));
    assert.equal(calls, 0);
    assert.match(JSON.stringify(captured), /SYNTHETIC_NATIVE_ERROR/);
    assert.doesNotMatch(JSON.stringify(captured), /SYNTHETIC_CUSTOM_FORMATTER_SECRET/);
    assert.deepEqual(Object.getOwnPropertyDescriptor(Error, "prepareStackTrace"), installed);
  } finally {
    if (original) Object.defineProperty(Error, "prepareStackTrace", original);
    else Reflect.deleteProperty(Error, "prepareStackTrace");
  }
});

test("accessor stack formatters are left untouched and never invoked", () => {
  const original = Object.getOwnPropertyDescriptor(Error, "prepareStackTrace");
  let calls = 0;
  Object.defineProperty(Error, "prepareStackTrace", { configurable: true, get() { calls++; throw new Error("must not call"); } });
  const installed = Object.getOwnPropertyDescriptor(Error, "prepareStackTrace");
  try {
    const captured = object(diagnostic(new Error("safe fields")));
    assert.equal(captured.message, "safe fields"); assert.equal(captured.stack, undefined);
    assert.equal(calls, 0);
    assert.deepEqual(Object.getOwnPropertyDescriptor(Error, "prepareStackTrace"), installed);
  } finally {
    if (original) Object.defineProperty(Error, "prepareStackTrace", original);
    else Reflect.deleteProperty(Error, "prepareStackTrace");
  }
});

test("diagnostic repairs malformed Unicode and redacts selected credential-bearing text", () => {
  const thrown = Object.assign(new Error("bad \ud800 Bearer TOKEN Authorization: Basic SECRET\n    at usefulFrame (file.ts:1:1) password=hunter2 https://user:pass@example.com/a client_secret=client-value"), {
    code: "E_\udc00",
    headers: { authorization: "Bearer HEADER_SECRET", cookie: "COOKIE_SECRET" },
    config: { api_key: "CONFIG_SECRET" },
    request: { pdf: "PDF_SECRET" },
    response: { access_token: "RESPONSE_SECRET" },
  });

  const captured = diagnostic(thrown);
  const serialized = JSON.stringify(captured);

  assertWellFormed(captured);
  assert.match(serialized, /�/);
  assert.match(serialized, /usefulFrame/);
  assert.doesNotMatch(serialized, /TOKEN|SECRET|hunter2|user:pass|client-value|HEADER_SECRET|COOKIE_SECRET|CONFIG_SECRET|PDF_SECRET|RESPONSE_SECRET/);
  assert.match(serialized, /redacted/);
});

test("diagnostic truncation remains valid Unicode and redacts quoted credential values including spaces", () => {
  const captured = diagnostic({ message: "a".repeat(4095) + "😀" });
  assertWellFormed(captured);
  const secrets = diagnostic({ message: 'password="SYNTHETIC SECRET WITH SPACES" access_token=plain-secret api_key: \'SYNTHETIC OTHER SECRET\'' });
  assert.doesNotMatch(JSON.stringify(secrets), /SYNTHETIC|SECRET|SPACES|plain-secret/);
  const headers = diagnostic({ message: '{"Authorization":"Custom SYNTHETIC_AUTH_SECRET", "Cookie":"session=SYNTHETIC_COOKIE_SECRET"}' });
  assert.doesNotMatch(JSON.stringify(headers), /SYNTHETIC_AUTH_SECRET|SYNTHETIC_COOKIE_SECRET/);
});

test("runError wraps hostile proxies without invoking prototype traps or replacing the source", () => {
  let traps = 0;
  const proxy = new Proxy({}, { getPrototypeOf() { traps++; throw new Error("PROXY_TRAP"); } });
  for (const cause of [proxy, Object.create(proxy)]) {
    const wrapped = runError(cause, "r12345678", false);
    assert.equal(wrapped.code, "IO_FAILED"); assert.equal(wrapped.phase, "execution");
    assert.equal(wrapped.cause, cause); assert.equal(wrapped.jobStarted, false);
    assert.equal(traps, 0);
  }
});

test("RunnerError.is recognizes only genuine instances with valid data fields", () => {
  const genuine = new RunnerError("IO_FAILED", "append");
  assert.equal(RunnerError.is(genuine), true);
  assert.equal(RunnerError.is(new Proxy(genuine, { getPrototypeOf() { assert.fail("proxy trap"); } })), false);
  const forged = new Error("forged"); Object.setPrototypeOf(forged, RunnerError.prototype);
  Object.assign(forged, { code: "IO_FAILED", phase: "append", diagnostic: { message: "forged" } });
  assert.equal(RunnerError.is(forged), false);
  Reflect.set(genuine, "code", "NOT_A_RUNNER_CODE"); assert.equal(RunnerError.is(genuine), false);
  Reflect.set(genuine, "code", "IO_FAILED");
  Object.defineProperty(genuine, "phase", { get() { assert.fail("phase getter"); } });
  assert.equal(RunnerError.is(genuine), false);
});

test("root messages survive long wrapper messages and common prefixed secrets are redacted", () => {
  let wrapped: Error = Object.assign(new Error("ROOT_MESSAGE_MARKER"), { code: "ENOSPC" });
  for (let index = 0; index < 4; index++) wrapped = new Error("outer " + "x".repeat(20_000), { cause: wrapped });
  const captured = diagnostic(wrapped);
  assert.match(JSON.stringify(captured), /ROOT_MESSAGE_MARKER/);
  assert.match(JSON.stringify(captured), /ENOSPC/);
  const secrets = diagnostic(new Error("OPENAI_API_KEY=SECRET_ONE ANTHROPIC_API_KEY=SECRET_TWO AWS_SECRET_ACCESS_KEY=SECRET_THREE GITHUB_TOKEN=SECRET_FOUR DATABASE_PASSWORD=SECRET_FIVE"));
  assert.doesNotMatch(JSON.stringify(secrets), /SECRET_ONE|SECRET_TWO|SECRET_THREE|SECRET_FOUR|SECRET_FIVE/);
});

test("long wrapper stacks cannot exhaust the budget before the root cause is recorded", () => {
  let wrapped: Error = Object.assign(new Error("ROOT_DIAGNOSTIC_MARKER"), { code: "ENOSPC" });
  for (let index = 0; index < 4; index++) {
    wrapped = new Error(`outer-${index}`, { cause: wrapped });
    Object.defineProperty(wrapped, "stack", { value: "Frame".repeat(1000), configurable: true });
  }
  const captured = runError(error("IO_FAILED", "append", wrapped), "r12345678", true).diagnostic;
  assert.match(JSON.stringify(captured), /ROOT_DIAGNOSTIC_MARKER/);
  assert.match(JSON.stringify(captured), /ENOSPC/);
  assert.ok(JSON.stringify(captured).length < 20_000);
});

test("RunnerError identities and private diagnostics keep Job and Conversation ownership separate", () => {
  const job = new RunnerError("IO_FAILED", "result_append", { jobId: "example", runId: "r1", jobStarted: true });
  assert(RunnerError.is(job)); assert.equal(job.jobId, "example"); assert.equal(job.conversationId, undefined);
  assert.equal(object(job.diagnostic).jobId, "example"); assert.equal(object(job.diagnostic).runId, "r1");
  const conversation = new RunnerError("IO_FAILED", "conversation.append", { conversationId: "c1", turnSequence: 3 });
  assert(RunnerError.is(conversation)); assert.equal(conversation.runId, undefined); assert.equal(conversation.jobStarted, undefined);
  assert.equal(conversation.turnSequence, 3); assert.ok(!Object.hasOwn(conversation, "inputSequence"));
  const external = Object.assign(new Error("external"), { name: "RunnerError", inputSequence: 6, turnSequence: 7 });
  const externalTurnOnly = Object.assign(new Error("external turn only"), { turnSequence: 8 });
  const wrapped = new RunnerError("IO_FAILED", "conversation.append", { cause: new AggregateError([conversation, external, externalTurnOnly]) });
  const nested = object(wrapped.diagnostic).cause;
  const [runnerDiagnostic, externalDiagnostic, turnOnlyDiagnostic] = object(nested).errors as JsonValue[];
  assert.equal(object(runnerDiagnostic).inputSequence, 3); assert.ok(!Object.hasOwn(object(runnerDiagnostic), "turnSequence"));
  assert.equal(object(externalDiagnostic).inputSequence, 6); assert.ok(!Object.hasOwn(object(externalDiagnostic), "turnSequence"));
  assert.ok(!Object.hasOwn(object(turnOnlyDiagnostic), "inputSequence"));
  assert.equal(object(conversation.diagnostic).conversationId, "c1"); assert.equal(object(conversation.diagnostic).inputSequence, 3);
  for (const details of [{ conversationId: "c1", runId: "r1" }, { conversationId: "c1", jobId: "example" },
    { conversationId: "c1", jobStarted: false }, { turnSequence: 3 }, { conversationId: "c1", turnSequence: 0 },
    { jobId: "../escape" }, { runId: "bad\n" }]) assert(!RunnerError.is(new RunnerError("IO_FAILED", "invalid", details)));
  let getters = 0;
  const hostile = Object.defineProperty({}, "conversationId", { get() { getters++; return "c1"; } });
  assert.doesNotThrow(() => new RunnerError("IO_FAILED", "safe_details", hostile)); assert.equal(getters, 0);
  const own = new RunnerError("IO_FAILED", "mutated", { conversationId: "c1" });
  Object.defineProperty(own, "turnSequence", { get() { getters++; return 3; } });
  assert(!RunnerError.is(own)); assert.equal(getters, 0);
});

test("RunnerError carries non-enumerable diagnostic snapshots and runError preserves the cause chain", () => {
  const root = new Error("disk unavailable");
  const inner = error("IO_FAILED", "append", root);
  const outer = runError(inner, "r12345678", true);

  assert.equal(outer.cause, inner);
  assert.equal((outer.cause as Error).cause, root);
  assert.equal(Object.keys(outer).includes("diagnostic"), false);
  assert.equal(Object.getOwnPropertyDescriptor(outer, "diagnostic")?.enumerable, false);
  assert.doesNotThrow(() => JSON.stringify(outer));

  const captured = object(outer.diagnostic);
  assert.equal(captured.name, "RunnerError");
  assert.equal(captured.code, "IO_FAILED");
  assert.equal(captured.phase, "append");
  assert.equal(captured.runId, "r12345678");
  assert.equal(captured.jobStarted, true);
  assert.equal(object(object(captured.cause).cause).message, "disk unavailable");
  assert.equal(Object.isFrozen(outer.diagnostic), true);
  assert.equal(Object.isFrozen(captured.cause), true);
  assert.throws(() => { object(captured.cause).message = "mutated"; }, TypeError);

  const hostile = new Proxy({}, { getOwnPropertyDescriptor() { throw new Error("must not inspect"); } });
  assert.doesNotThrow(() => new RunnerError("IO_FAILED", "hostile", { cause: hostile }));
  assert.equal(object(diagnostic(new Error("after hostile"))).message, "after hostile");
});
