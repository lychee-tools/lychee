/** Real QuickJS worker queries with Service operations and scoped host reads. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { JSONSchema7 } from "json-schema";
import type { JsonValue } from "@lychee-tools/contract";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { captureOperationRegistry } from "../../conversation/operations.ts";
import { renderCodeDeclarations } from "../../conversation/codemode/tool.ts";
import { CodeInvocation } from "../../conversation/codemode/calls.ts";
import { ConversationFile } from "../../conversation/files.ts";
import type { ConversationToolContext } from "../../index.ts";
import { code } from "../fixtures.ts";
import { answer, conversationFixture, conversationRows, modelFixture, noArguments, send, until } from "./fixtures.ts";
import { capturedFixtureTools, operation, sandboxTool, scopedFixtureClients } from "./operation-fixtures.ts";

function context(clients: Record<string, object> = {}) {
  const controller = new AbortController(), logs: { message: string; data?: JsonValue }[] = [];
  const unavailable = () => { throw new Error("Unavailable fixture"); };
  const scope: ConversationToolContext = { abortSignal: controller.signal, clients: scopedFixtureClients(clients),
    jobs: { listJobs: unavailable, listRunResults: unavailable, getRunResult: unavailable, subscribeRecords: unavailable },
    logger: { info: async (message, data) => { logs.push(structuredClone({ message, data })); }, warning: async () => {}, error: async () => {} } };
  return { scope, controller, logs };
}
function service(lookup: (input: never) => unknown, input: JSONSchema7 = noArguments, output: JSONSchema7 = {}) {
  return { description: "Synthetic data query", operations: { lookup: operation("read", "Read synthetic data", input, output) },
    async createClient() { return { lookup, async [Symbol.asyncDispose]() {} }; } };
}
function setup(lookup: (input: never) => unknown, input?: JSONSchema7, output?: JSONSchema7) {
  const f = context({ data: { lookup } });
  const services = { data: service(lookup, input, output) };
  const tool = sandboxTool(services);
  const run = async (js: string) => structuredClone(await tool.execute({ title: "Synthetic query", code: js }, f.scope));
  return { ...f, services, tool, run };
}
const program = async (js: string) => structuredClone(await sandboxTool().execute({ title: "Synthetic query", code: js }, context().scope));
function resultObject(value: JsonValue) { assert(value && typeof value === "object" && !Array.isArray(value)); return value; }
const valueOf = (result: { result: JsonValue }) => resultObject(result.result).value;
const numberInput = { type: "object", properties: { n: { type: "integer", minimum: 2 } }, required: ["n"], additionalProperties: false } satisfies JSONSchema7;

test("metadata is captured without factories, schema snapshots are immutable and SDK renders one object", async () => {
  let creates = 0, calls = 0;
  const input = structuredClone(numberInput), output = { type: "integer" as const };
  const f = setup(({ n }: { n: number }) => { calls++; return n; }, input, output);
  const data = f.services.data, original = data.createClient;
  data.createClient = async () => { creates++; return original(); };
  const { operationSources } = captureOperationRegistry(f.services);
  assert.match(renderCodeDeclarations(operationSources), /lookup\(args: \{[\s\S]*n: number;[\s\S]*\}\): Promise<number>/);
  const snapshot = operationSources.data.methods[0];
  assert.ok(Object.isFrozen(snapshot.parameters.properties!.n));
  Reflect.set(data.operations.lookup.inputSchema, "required", []);
  Reflect.set(data.operations.lookup.outputSchema, "type", "null");
  assert.equal(creates, 0); assert.equal(calls, 0);
  assert.equal(snapshot.validateArguments({}), false);
  assert.equal(snapshot.validateResult(2), true);
  assert.equal(valueOf(await f.run("return await data.lookup({n:2});")), 2);
});

test("registration rejects reserved and nonidentifier namespaces or methods with no descriptor traps", async () => {
  let traps = 0;
  const trap = () => { traps++; throw new Error("must not run"); }, data = service(() => 1);
  const globals = valueOf(await program("return Object.getOwnPropertyNames(globalThis);"));
  assert(Array.isArray(globals));
  for (const name of [...globals.filter(n => typeof n === "string"), "not-valid", "data\n", "data\r", "data\r\n"] as string[]) {
    assert.throws(() => captureOperationRegistry({ [name]: data }), code("INVALID_ARGUMENT"), name);
  }
  for (const name of ["then", "prototype", "not-valid", "lookup\n", "lookup\r", "lookup\r\n"]) {
    assert.throws(() => captureOperationRegistry({ data: { ...data, operations: { [name]: data.operations.lookup } } }), code("INVALID_ARGUMENT"));
  }
  for (const bad of [Object.defineProperty({ ...data.operations.lookup }, "kind", { enumerable: true, get: trap }), new Proxy(data.operations.lookup, { ownKeys: trap }),
    { ...data.operations.lookup, kind: "execute" }, { ...data.operations.lookup, kind: undefined }, { ...data.operations.lookup, execute: trap }]) {
    assert.throws(() => captureOperationRegistry({ data: { ...data, operations: { lookup: bad } } }), code("INVALID_ARGUMENT"));
  }
  assert.equal(traps, 0);
});

test("a write is a separate native approval tool, never a sandbox method", async () => {
  const data = service(() => 1), write = { ...data.operations.lookup, kind: "write" as const };
  const services = { data: { ...data, operations: { ...data.operations, save: write } } };
  assert.deepEqual(capturedFixtureTools(services).tools.map(t => [t.name, t.kind]), [["run_code","read"],["data_save","write"],["load_api","read"]]);
  const tool = sandboxTool(services), f = context({ data: { lookup: () => 1, save: () => assert.fail("Sandbox write") } });
  const result = await tool.execute({ title: "Check read namespace", code: "try { await data.save({}); } catch (e) {return e.message;}" }, f.scope);
  assert.match(String(valueOf(result)), /data.save does not exist/);
});

test("ordinary JS selects compact data; scripts get a fresh store, no ambient APIs, functions or images", async () => {
  const rows = Array.from({ length: 1_000 }, (_, i) => ({ id: i, privateField: "synthetic private " + i }));
  const f = setup(() => rows);
  const result = await f.run("const rows=await data.lookup({}); store('x',1); text('selected'); console.log(3); return rows.filter(x=>x.id<3).map(x=>x.id);");
  assert.deepEqual(result, { status: "completed", result: { value: [0,1,2], output: ["selected","3"] } });
  assert.equal(valueOf(await f.run("return load('x');")), null);
  assert.equal(valueOf(await program("return undefined;")), null);
  const guest = valueOf(await f.run("return [typeof fetch,typeof process,typeof require,typeof WebAssembly,typeof setTimeout,ALL_TOOLS.length,Object.keys(tools).length];"));
  assert.deepEqual(guest, ["undefined","undefined","undefined","undefined","undefined",0,0]);
  for (const js of ["return await data.unlisted({});", "return await tools.lookup({});", "return await import('node:fs');"]) assert.equal((await f.run(js)).status, "failed");
  assert.equal(JSON.stringify(f.logs).includes("privateField"), false);
  const started = resultObject(f.logs[0].data!), finished = resultObject(f.logs[1].data!);
  assert.equal(started.invocationId, finished.invocationId);
  assert.equal(started.name, "data.lookup");
  assert.equal(started.argumentSha256, createHash("sha256").update("{}").digest("hex"));
  assert.equal(finished.resultBytes, Buffer.byteLength(JSON.stringify(rows)));
});

test("sync/async own methods preserve receiver and take exactly the first captured object", async () => {
  const result = { n: 2 }, receiver = {
    sync(input: { n: number }) { assert.equal(this, receiver); assert.equal(arguments.length, 1); return { n: input.n }; },
    async lookup(input: { n: number }) { assert.equal(this, receiver); return receiver.sync(input); },
  };
  const f = context({ data: receiver });
  const base = service(receiver.lookup, numberInput, numberInput);
  const data = { ...base, operations: { sync: base.operations.lookup, lookup: base.operations.lookup } };
  const tool = sandboxTool({ data });
  assert.deepEqual(structuredClone(valueOf(await tool.execute({ title: "Read two synthetic results", code: "return [await data.sync({n:2},'ignored'),await data.lookup({n:2})];" }, f.scope))), [result, result]);
});

for (const input of ["", "undefined", "'2'", "2,3", "1.5", "[]", "[{n:2}]", "{}", "{n:'2'}", "{n:1.5}", "{n:2,extra:true}", "null"]) test(`object schema rejects invalid input (${input || "no argument"})`, async () => {
  const f = setup(() => assert.fail("Invalid input must never run the method"), numberInput);
  const result = await f.run(`try { await data.lookup(${input}); } catch (e) { return e.message; }`);
  assert.equal(result.status, "completed");
  assert.match(String(valueOf(result)), /invalid arguments|argument|Expected/i);
});

for (const [label, returned] of [
  ["string", "wrong type"], ["envelope", { status: "completed", result: 1 }],
  ["nonfinite number", Infinity], ["date object", new Date(0)], ["missing value", undefined],
] as const) test(`raw result schema rejects malformed return (${label})`, async () => {
  const result = await setup(() => returned, noArguments, { type: "integer" }).run("try { await data.lookup({}); } catch(e) { return e.message; }");
  assert.match(String(valueOf(result)), /invalid result/);
});

test("host inputs reject objects with executable descriptors and SDK exposes no private args in logs", async () => {
  let calls = 0, traps = 0;
  const f = setup(() => { calls++; return 1; });
  const entry = captureOperationRegistry(f.services).operationSources.data, invocation = new CodeInvocation(f.scope);
  const tool = invocation.global(entry, entry.methods[0]);
  const trap = () => { traps++; throw new Error("trap"); };
  const cycle: { self?: object } = {};
  cycle.self = cycle;
  for (const arg of [new Proxy({}, { ownKeys: trap }), Object.defineProperty({}, "field", { get: trap, enumerable: true }),
    cycle, Object.create({ inherited: true }), [], null]) {
    await assert.rejects(async () => tool.execute(arg as never, { signal: f.controller.signal }), /invalid arguments/);
    assert.equal(resultObject(f.logs.at(-1)!.data!).status, "failed");
  }
  await invocation.finish();
  assert.equal(calls, 0);
  assert.equal(traps, 0);
});

test("guest output limit counts UTF-8 bytes and JSON escaping; heap limit stays confined", async () => {
  for (const js of ["return '文'.repeat(22000);", "return '\\\\'.repeat(40000);", "text('x'.repeat(40000)); return 'x'.repeat(40000);"]) {
    const result = await program(js); assert.equal(result.status, "failed"); assert.match(JSON.stringify(result), /OUTPUT_TOO_LARGE/);
  }
  const allocated = await program("const data=[]; while (true) data.push('x'.repeat(1000000));");
  assert.equal(allocated.status, "failed"); assert.match(JSON.stringify(allocated), /out of memory/i);
});

for (const stop of [false, true]) test(`${stop ? "abort" : "600,000 ms timeout"} closes admission but drains the admitted callback`, { timeout: 30_000 }, async t => {
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>(), sandboxFailed = Promise.withResolvers<void>();
  t.after(() => finish.resolve());
  let calls = 0, settled = false, exceeded = false;
  const f = setup(async () => { calls++; entered.resolve(); await finish.promise; return 3; }, noArguments, { type: "number" });
  t.mock.method(f.scope.logger, "error", async () => { exceeded = true; sandboxFailed.resolve(); });
  assert.match(f.tool.description, /600000 ms wall-clock/);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = f.run('// @options: {"timeout_ms":2000000}\nawait data.lookup({}); return await data.lookup({});')
    .finally(() => { settled = true; });
  try {
    await Promise.race([entered.promise, pending.then(result => assert.fail(`Script settled before the host call: ${JSON.stringify(result)}`))]);
    if (stop) f.controller.abort(new Error("PRIVATE_ABORT_REASON"));
    else {
      t.mock.timers.tick(599_999);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(exceeded, false);
      t.mock.timers.tick(1);
    }
    await sandboxFailed.promise;
    assert.equal(settled, false);
  } finally { finish.resolve(); }
  const result = await pending;
  assert.equal(result.status, "failed");
  const payload = resultObject(result.result);
  assert.equal(payload.code, stop ? "CODE_ABORTED" : "CODE_TIMEOUT");
  if (!stop) assert.match(String(payload.message), /600000 ms, including nested waits/);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_ABORT_REASON/);
  assert.equal(calls, 1);
});

for (const stage of ["started", "finished"] as const) test(`method ${stage} logging fault is RECORDING_FAILED and halts the main model`, async t => {
  const model = modelFixture(t), append = ConversationFile.prototype.append;
  let injected = false, calls = 0;
  const data = service(() => ++calls);
  const f = await conversationFixture(t, { configureServices: () => ({ data }) });
  t.mock.method(ConversationFile.prototype, "append", async function (this: ConversationFile, ...args: Parameters<typeof append>) {
    if (!injected && JSON.stringify(args[0]).includes(`Code nested call ${stage}.`)) { injected = true; throw new Error("Synthetic log fault"); }
    return Reflect.apply(append, this, args);
  });
  model.reply = () => ({ status: "completed", output: [{ type: "tool.request", callId: "query", data: { name: "run_code", arguments: {
    title: "Check log failure", code: "try { await data.lookup({}); } catch {} try { await data.lookup({}); } catch {} return 1;",
  } } }] });
  const { runId } = await send(f.runner, { text: "Run query" });
  await until(f.runner, runId, v => v.status === "idle");
  assert.equal(injected, true); assert.equal(calls, stage === "started" ? 0 : 1); assert.equal(model.calls.length, 1);
  const rows = await conversationRows(f.recordDirectory, runId);
  assert(rows.some(row => row.type === "turn.end" && row.status === "failed" && row.errorCode === "RECORDING_FAILED"));
});

test("Runner persists nested facts without exposing full intermediate values to the model", async t => {
  const model = modelFixture(t), data = service(() => [{ id: 1, privateText: "PRIVATE_INTERMEDIATE" }]);
  const f = await conversationFixture(t, { configureServices: () => ({ data }) });
  model.reply = () => model.calls.length === 1 ? { status: "completed", output: [{ type: "tool.request", callId: "query", data: { name: "run_code", arguments: {
    title: "Read selected ids", code: "return (await data.lookup({})).map(row=>row.id);",
  } } }] } : answer();
  const { runId } = await send(f.runner, { text: "Run query" });
  await until(f.runner, runId, v => v.status === "idle");
  const rows = await conversationRows(f.recordDirectory, runId);
  assert.match(JSON.stringify(rows), /resultSha256/); assert.doesNotMatch(JSON.stringify(model.calls), /PRIVATE_INTERMEDIATE|resultSha256/);
});

test("Runner rejects output that fits the byte budget but exceeds safe JSON depth", async t => {
  let value: JsonValue = null;
  for (let depth = 0; depth < 129; depth++) value = { nested: value };
  t.mock.method(CodemodeSandbox.prototype, "execute", async () => ({ ok: true, value, output: [] }));
  const result = await program("return null;");
  assert.equal(result.status, "failed"); assert.equal(resultObject(result.result).code, "INVALID_OUTPUT");
});

test("Runner maps the SDK sandbox failure kind to CODE_SANDBOX", async t => {
  t.mock.method(CodemodeSandbox.prototype, "execute", async () => ({
    ok: false, error: { kind: "sandbox", message: "Synthetic sandbox failure" }, output: [],
  }));
  const result = await program("return null;");
  assert.equal(result.status, "failed"); assert.equal(resultObject(result.result).code, "CODE_SANDBOX");
});

test("SDK built-ins remain frozen and dependency error text does not copy extra fields", async t => {
  assert.equal(valueOf(await program("try { Object.prototype.x=1; } catch {} return Object.prototype.x===undefined;")), true);
  t.mock.method(CodemodeSandbox.prototype, "execute", async () => { throw Object.assign(new TypeError("synthetic SDK failure"), { private: "NOT_VISIBLE" }); });
  const result = await program("return 1;");
  assert.equal(result.status, "failed");
  assert.equal(resultObject(result.result).code, "CODE_SANDBOX");
  assert.equal(resultObject(result.result).message, "TypeError: synthetic SDK failure");
  assert.doesNotMatch(JSON.stringify(result), /NOT_VISIBLE/);
});
