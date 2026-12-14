import { sandboxTool, operation, scopedFixtureClients } from "./operation-fixtures.ts";
import { outcomeFields } from "./fixture-fields.ts";
import { requireRecord } from "../record-view.ts";
import { fakeClient as withFakeLifecycle } from "../fixtures/disposable.ts";
import { type ConversationTool, type ConversationToolContext, send, isToolResult } from "./fixtures.ts";
/** Generic Error name/message transport for native tools and CodeMode; synthetic data only. */
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import test from "node:test";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { publicToolFailure } from "../../conversation/failure.ts";

import type { JsonValue } from "@lychee-tools/contract";
import { answer, conversationFixture, conversationRows, modelFixture, noArguments, requestTool, until } from "./fixtures.ts";

const nonError = { name: "NonError", message: "Thrown value is not a readable Error." };
function validation() {
  return Object.assign(new Error("data.items: expected a list"), { name: "FixtureValidationError", snapshot: { private: true } });
}
const responseData = (view: Awaited<ReturnType<typeof until>>) => outcomeFields(view.messages.find(isToolResult)!);
function object(value: JsonValue): Record<string, JsonValue> { assert.ok(value && typeof value === "object" && !Array.isArray(value)); return value; }

test("Error serialization uses name/message for ordinary, subclass, cross-realm and arbitrarily named Errors, without log redaction", () => {
  class ApplicationError extends Error { name = "ApplicationError"; }
  const message = "Authorization: Bearer synthetic-token; /private/synthetic-source; token=synthetic-secret";
  const named = Object.assign(new Error(message), { name: "AnyBusinessName", code: "ANY_CODE", snapshot: { data: "not copied" } });
  const cases: [unknown, string, string][] = [
    [new Error("plain"), "Error", "plain"], [new TypeError("wrong input"), "TypeError", "wrong input"],
    [new ApplicationError("subclass"), "ApplicationError", "subclass"], [named, "AnyBusinessName", message],
    [runInNewContext("new RangeError('cross realm')"), "RangeError", "cross realm"], [validation(), "FixtureValidationError", "data.items: expected a list"],
  ];
  for (const [cause, name, text] of cases) assert.deepEqual(publicToolFailure(cause), { status: "failed", result: { name, message: text } });
  named.message = "changed before catch";
  assert.deepEqual(publicToolFailure(named).result, { name: "AnyBusinessName", message: "changed before catch" });
});

test("serialization invokes no getter, Proxy, toJSON, toString or stack formatting, and copies no other Error fields", () => {
  let callbacks = 0;
  const trap = () => { callbacks++; throw new Error("callback executed"); };
  const error = new Error("actual message");
  for (const key of ["code", "stack", "cause", "snapshot", "diagnostic", "toJSON", "toString"]) Object.defineProperty(error, key, { configurable: true, get: trap });
  assert.deepEqual(publicToolFailure(error).result, { name: "Error", message: "actual message" });
  Object.defineProperty(error, "message", { configurable: true, get: trap });
  assert.deepEqual(publicToolFailure(error).result, { name: "Error", message: "Error message is unavailable." });
  Object.defineProperty(error, "name", { configurable: true, get: trap });
  assert.deepEqual(publicToolFailure(error).result, { name: "Error", message: "Error message is unavailable." });
  const protoError = new Error("own message");
  Object.setPrototypeOf(protoError, new Proxy(Error.prototype, { get: trap, getOwnPropertyDescriptor: trap, getPrototypeOf: trap }));
  assert.deepEqual(publicToolFailure(protoError).result, { name: "Error", message: "own message" });
  const plain = Object.defineProperties({}, { name: { get: trap }, message: { get: trap }, toString: { get: trap } });
  const revoked = Proxy.revocable(error, {}); revoked.revoke();
  for (const cause of [plain, new Proxy(error, { get: trap, ownKeys: trap, getPrototypeOf: trap }), revoked.proxy,
    null, undefined, "text", 1, Symbol("symbol"), () => trap(), { name: "Error", message: "not an Error", code: "fake" }]) {
    assert.deepEqual(publicToolFailure(cause).result, nonError);
  }
  assert.equal(callbacks, 0);
});

test("serialized strings are bounded, well-formed JSON while normal text including caller keys stays unchanged", () => {
  const name = "n".repeat(255) + "\ud800" + "x".repeat(10_000), message = "m".repeat(1023) + "\ud800" + "x".repeat(100_000);
  const result = object(publicToolFailure(Object.assign(new Error(message), { name })).result);
  assert.equal(result.name, "n".repeat(255) + "\ufffd"); assert.equal(result.message, "m".repeat(1023) + "\ufffd");
  assert.ok(JSON.stringify(result).isWellFormed()); assert.ok(Buffer.byteLength(JSON.stringify(result)) < 4000);
  const key = "token=synthetic-key /synthetic/path";
  const unknownField = `data.${key}: unknown field`;
  assert.deepEqual(publicToolFailure(new Error(unknownField)).result, { name: "Error", message: unknownField });
});

test("ordinary Error, TypeError and any named Error reach view and next LLM unchanged, then processing continues", async t => {
  const errors = [new Error("ordinary error"), new TypeError("exact type failure"),
    Object.assign(new Error("Authorization: Bearer synthetic-token; token=synthetic-secret /synthetic/path"),
      { name: "ThirdPartyFailure", code: "THIRD_PARTY", stack: "synthetic-stack", cause: "synthetic-cause", snapshot: "synthetic-snapshot" })];
  const tools: ConversationTool[] = errors.map((cause, i) => ({ name: `failure_${i}`, description: "Synthetic", parameters: noArguments, resultSchema: { type: "boolean" }, execute() { throw cause; } }));
  const model = modelFixture(t), f = await conversationFixture(t, { tools });
  model.reply = () => model.calls.length === 1 ? { status: "completed", output: tools.map((tool, i) => ({ type: "tool.request", callId: `failure-${i}`, data: { name: tool.name, arguments: {} } })) } : answer();
  const { runId } = await send(f.runner, { text: "Synthetic errors" }), view = await until(f.runner, runId, v => v.status === "idle");
  const responses = view.messages.filter(isToolResult), context = model.calls[1].messages.filter(m => m.type === "tool.response");
  assert.equal(responses.length, errors.length);
  for (let i = 0; i < errors.length; i++) {
    const expected = { name: errors[i].name, message: errors[i].message };
    assert.deepEqual(outcomeFields(responses[i]), { status: "failed", result: expected }); assert.deepEqual(context[i].data.result, expected);
    assert.deepEqual(Object.keys(object(responses[i].result)).sort(), ["message", "name"]);
  }
  assert.equal(requireRecord((await conversationRows(f.recordDirectory, runId)).at(-1), "turn.end").status, "completed");
});



test("native Error fields are captured at catch before draining admitted services or changed fields", async t => {
  const cause = new TypeError("at catch"), model = modelFixture(t), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  t.after(() => release.resolve()); let callbacks = 0;
  model.auxiliaryGate = release.promise.then(() => {
    cause.message = "mutated while draining";
    Object.defineProperty(cause, "name", { configurable: true, get() { callbacks++; throw new Error("getter"); } });
  });
  const f = await conversationFixture(t, { tools: [{ name: "lookup", description: "Synthetic", parameters: noArguments, resultSchema: { type: "number" }, execute(_args, ctx) {
    void ctx.clients.llm.generate({ instructions: "Synthetic", input: "", outputSchema: {} }); entered.resolve(); throw cause;
  } }] });
  model.reply = () => model.calls.length === 1 ? requestTool() : answer();
  const { runId } = await send(f.runner, { text: "Synthetic capture" }); await entered.promise;
  await new Promise(resolve => setImmediate(resolve)); release.resolve();
  const view = await until(f.runner, runId, v => v.status === "idle"), expected = { name: "TypeError", message: "at catch" };
  assert.deepEqual(responseData(view), { status: "failed", result: expected });
  assert.deepEqual(model.calls[1].messages.find(m => m.type === "tool.response")!.data.result, expected); assert.equal(callbacks, 0);
});

test("non-Error, Proxy and getter throws do not execute callbacks; subsequent model response still completes", async t => {
  let callbacks = 0; const trap = () => { callbacks++; throw new Error("getter"); };
  const accessor = Object.defineProperties({}, { name: { get: trap }, message: { get: trap }, stack: { get: trap }, cause: { get: trap } });
  const revoked = Proxy.revocable(new Error("wrapped"), {}); revoked.revoke();
  const causes = [accessor, new Proxy(new Error("wrapped"), { get: trap, getPrototypeOf: trap, ownKeys: trap }), revoked.proxy, "text", null];
  const tools: ConversationTool[] = causes.map((cause, i) => ({ name: `failure_${i}`, description: "Synthetic", parameters: noArguments, resultSchema: {}, execute() { throw cause; } }));
  const model = modelFixture(t), f = await conversationFixture(t, { tools });
  model.reply = () => model.calls.length === 1 ? { status: "completed", output: tools.map((tool, i) => ({ type: "tool.request", callId: `failure-${i}`, data: { name: tool.name, arguments: {} } })) } : answer();
  const { runId } = await send(f.runner, { text: "Synthetic" }), view = await until(f.runner, runId, v => v.status === "idle");
  for (const response of view.messages.filter(isToolResult)) assert.deepEqual(outcomeFields(response), { status: "failed", result: nonError });
  assert.equal(callbacks, 0); assert.equal(model.calls.length, 2);
});





function codeContext() {
  const logs: { message: string; data?: JsonValue }[] = [];
  const unsupported = async (): Promise<never> => { throw new Error("unavailable service"); };
  const context: ConversationToolContext = { abortSignal: new AbortController().signal,
    logger: { info: async (message, data) => { logs.push({ message, data }); }, warning: async () => {}, error: async () => {} }, clients: { ledger: withFakeLifecycle({ sumAmounts: unsupported }), llm: withFakeLifecycle({ generate: unsupported, search: unsupported } satisfies Pick<import("../fixtures/llm.ts").LlmClient, "generate" | "search">) },
    jobs: { listJobs: unsupported, listRunResults: unsupported, getRunResult: unsupported, subscribeRecords: () => { throw new Error("Unsupported child records"); } } };
  return { context, logs };
}
function source(lookup: () => unknown) {
  return { description: "Synthetic error probe", operations: { lookup: operation("read", "Read", noArguments, {}) },
    async createClient() { return { lookup, async [Symbol.asyncDispose]() {} }; } };
}
function query(name: string, lookup: () => unknown, fixture: ReturnType<typeof codeContext>) {
  const services = { [name]: source(lookup) };
  Object.assign(fixture.context.clients, scopedFixtureClients({ [name]: { lookup } }));
  return sandboxTool(services);
}



test("CodeMode host Errors preserve arbitrary name/message, catch continues, non-Errors stay simple and callbacks do not execute", async () => {
  let callbacks = 0; const trap = () => { callbacks++; throw new Error("getter"); };
  const ordinary = Object.assign(new TypeError("Authorization: Bearer synthetic-token; token=synthetic-secret /synthetic/path"), { name: "AnyFailure", code: "NOT_COPIED" });
  const accessor = Object.defineProperties({}, { message: { get: trap }, name: { get: trap }, stack: { get: trap } });
  const causes: [unknown, string][] = [[ordinary, `${ordinary.name}: ${ordinary.message}`], [accessor, `${nonError.name}: ${nonError.message}`],
    [new Proxy(new Error("wrapped"), { get: trap, ownKeys: trap, getPrototypeOf: trap }), `${nonError.name}: ${nonError.message}`]];
  for (const [cause, expected] of causes) {
    const f = codeContext(), tool = query("data", () => { throw cause; }, f);
    const result = await tool.execute({ title: "Check error text and query result", code: "try { await data.lookup({}); } catch(e) { text(e.message); } return 42;" }, f.context);
    assert.deepEqual(structuredClone(result), { status: "completed", result: { value: 42, output: [`Code method data.lookup: ${expected}`] } });
  }
  assert.equal(callbacks, 0);
});

test("CodeMode captures host Error at catch before service draining mutates its fields", async () => {
  const f = codeContext(), cause = new TypeError("at host catch");
  const tool = query("data", () => {
    setImmediate(() => Object.assign(cause, { name: "Changed", message: "late mutation" }));
    throw cause;
  }, f);
  const result = await tool.execute({ title: "Check the original query error message", code: "try { await data.lookup({}); } catch(e) { return e.message; }" }, f.context);
  assert.deepEqual(structuredClone(result), { status: "completed", result: { value: "Code method data.lookup: TypeError: at host catch", output: [] } });
});

test("SDK script message capture uses no diagnostic redaction and occurs before async logs applyChanges the DTO", async t => {
  const message = "Authorization: Bearer synthetic-token; token=synthetic-secret /synthetic/path";
  const sdkError = { kind: "script" as const, name: "TypeError", message, stack: "host-frame\n at generated (codemode.js:2:3)\n at other (/host/source.ts:3:4)" };
  t.mock.method(CodemodeSandbox.prototype, "execute", async () => ({ ok: false, error: sdkError, output: [], calls: [] }));
  const f = codeContext(); Object.assign(f.context, { logger: { info: async () => { sdkError.message = "mutated after capture"; }, warning: async () => {}, error: async () => {} } });
  const result = await sandboxTool({}, { name: "query" }).execute({ title: "Check the public result of a script error", code: "throw new Error('synthetic');" }, f.context);
  assert.equal(result.status, "failed"); assert.deepEqual(structuredClone(result.result), { code: "CODE_SCRIPT", message, stack: " at generated (codemode.js:2:3)", output: [] });
});
