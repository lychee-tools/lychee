
import type { ConversationOperationRecord as OperationRecord } from "../record-view.ts";
import { fakeClient as withFakeLifecycle } from "../fixtures/disposable.ts";
/** Auxiliary capabilities use ordinary business schemas, fixed host budgets and bounded admission. */
import assert from "node:assert/strict";
import test from "node:test";
import { schemaToType, type CodemodeJsonSchema } from "@earendil-works/pi-codemode";
import { createLlmService, type LlmClient } from "../fixtures/llm.ts";


import { captureOperationRegistry } from "../../conversation/operations.ts";
import { renderCodeDeclarations } from "../../conversation/codemode/tool.ts";
import { operation, scopedFixtureClients, sandboxTool, fixtureAgent, capturedFixtureTools } from "./operation-fixtures.ts";
import { documentation as apiDocs } from "../fixtures/operation-docs.ts";
import type { JSONSchema7 } from "json-schema";
import { CodeInvocation } from "../../conversation/codemode/calls.ts";
import { captureTools } from "../../conversation/tools.ts";
import { code } from "../fixtures.ts";
import { type ConversationToolContext, modelFixture, conversationFixture, send, until, conversationRows } from "./fixtures.ts";
import { ConversationFile } from "../../conversation/files.ts";

const outputSchema = { type: "object" as const, properties: { ok: { type: "boolean" as const } }, required: ["ok"], additionalProperties: false };
const request = { instructions: "Synthetic", input: "Synthetic", outputSchema };
const llm = createLlmService();
const settings = { name: "run_code", sourceLimits: { llm: { maxInFlight: 4, overflowMessage: "LLM concurrency limit reached (4 in flight per script; no waiting queue). No request was started." } } };
const only = (inputSchema: unknown, kind: "read" | "write" = "read", outputSchema: unknown = {}) => ({
  description: "Synthetic business schemas", operations: { inspect: { description: "Synthetic", kind, inputSchema: inputSchema as object, outputSchema: outputSchema as object } },
  async createClient() { throw new Error("Metadata cannot open a client"); },
});
function fixture(llm?: Pick<LlmClient, "generate" | "search">) {
  const controller = new AbortController();
  const absent = async (): Promise<never> => { throw new Error("Unavailable synthetic capability"); };
  const context: ConversationToolContext = { abortSignal: controller.signal,
    logger: { info: async () => {}, warning: async () => {}, error: async () => {} },
    clients: { llm: llm ?? withFakeLifecycle({ generate: absent, search: absent } satisfies Pick<import("../fixtures/llm.ts").LlmClient, "generate" | "search">) }, jobs: { listJobs: absent, listRunResults: absent, getRunResult: absent, subscribeRecords() { throw new Error("Unavailable"); } } } as unknown as ConversationToolContext;
  return { controller, context: { ...context, clients: scopedFixtureClients(context.clients) as typeof context.clients } };
}
const tool = (timeoutMs?: number) => sandboxTool({ llm }, { ...settings, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
const generateCode = `await llm.generate(${JSON.stringify(request)})`;

test("business method schemas allow dynamic outputSchema and recursive JSON, including when declared as native tools", async () => {
  let calls = 0;
  const f = fixture(withFakeLifecycle({ async generate(value) { calls++; assert.deepEqual(structuredClone(value), request); return { status: "completed", output: { ok: true } }; }, async search() { return { status: "completed", output: { ok: true }, sources: [] }; } } satisfies Pick<import("../fixtures/llm.ts").LlmClient, "generate" | "search">));
  const captured = [captureOperationRegistry({ llm }).operationSources.llm];
  assert.ok(captured[0].methods[0].validateArguments(request));
  assert.equal(captured[0].methods[0].validateArguments({ ...request, outputSchema: "{}" }), false);
  assert.equal(captured[0].methods[0].validateArguments({ ...request, endpoint: "https://example.invalid" }), false);
  assert.ok(Object.isFrozen(captured[0].methods[0].parameters.$defs));
  const query = tool();
  assert.ok(query.description.includes(llm.description));
  assert.doesNotMatch(query.description, /generate\(args:|search\(args:/);
  const loader = capturedFixtureTools({ llm }, fixtureAgent(["llm"], settings)).tools.find(tool => tool.name === "load_api")!;
  const documentation = await loader.execute({ module: "llm", methods: ["generate", "search"] }, f.context);
  assert.deepEqual(JSON.parse(JSON.stringify(documentation)).result.methods, JSON.parse(JSON.stringify(apiDocs(llm.operations))));
  // Dynamic schemas follow the installed SDK's rendering; validation still uses the full schema.
  assert.equal((await query.execute({ title: "Check explicit material and results", code: `return ${generateCode};` }, f.context)).status, "completed");
  for (const bad of ["{instructions:'x',input:'x',outputSchema:'{}'}", "{query:'x',outputSchema:{},extra:1}"]) {
    assert.equal((await query.execute({ title: "Check secondary model argument boundaries", code: `return await llm.generate(${bad});` }, f.context)).status, "failed");
  }
  assert.equal(calls, 1);
  for (const method of apiDocs(llm.operations)) {
    const { declarations: [native] } = captureTools([{ ...method, execute: () => ({ status: "completed", result: null }) }]);
    assert.deepEqual(structuredClone(native.parameters), structuredClone(method.parameters));
    assert.equal(native.strict, undefined);
    assert.doesNotThrow(() => captureOperationRegistry({ llm: only(method.parameters, "write") }));
  }
  for (const parameters of [{ type: "object", properties: { x: { type: "invalid" } } }, { type: "object", properties: { x: { $ref: "https://example.invalid/schema" } } }, { type: "array" }, { type: "object", $async: true }]) {
    assert.throws(() => captureOperationRegistry({ llm: only(parameters) }), code("INVALID_ARGUMENT"));
  }
});

test("business admission retains local-only refs, synchronous schemas and Ajv property safety without inspecting literal data", () => {
  const capture = (parameters: unknown) => [captureOperationRegistry({ ordinary: only(parameters) }).operationSources.ordinary];
  for (const parameters of [
    // Even a reference satisfied by a local $id retains the local-fragment-only contract.
    { type: "object", $id: "https://example.invalid/root", properties: { node: { $ref: "https://example.invalid/root" } } },
    { type: "object", $defs: { child: { $async: true, type: "string" } }, properties: {} },
    JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"}}}'),
  ]) assert.throws(() => capture(parameters), code("INVALID_ARGUMENT"));
  const literal = { $ref: "https://example.invalid/literal", $async: true };
  const captured = capture({ type: "object", properties: { literal: { const: literal } }, required: ["literal"], additionalProperties: false });
  assert.deepEqual(structuredClone(captured[0].methods[0].parameters.properties!.literal), { const: literal });
});

test("native business declarations are independent of source/tool names and accept compiled dictionaries", () => {
  const parameters = { type: "object", properties: { value: { type: "string", pattern: "x" } }, required: ["value"], additionalProperties: false } satisfies JSONSchema7;
  const dynamic = { type: "object", patternProperties: { "^.+$": { type: "string" } }, additionalProperties: false } satisfies JSONSchema7;
  for (const name of ["llm", "ordinary"]) {
    assert.doesNotThrow(() => captureOperationRegistry({ [name]: only(parameters) }, fixtureAgent([name])));
    const [write] = capturedFixtureTools({ [name]: only(parameters, "write") }).tools;
    assert.deepEqual(structuredClone(write.parameters), parameters);
    assert.equal(write.validateArguments({ value: "bad" }), false);
    const [dictionary] = capturedFixtureTools({ [name]: only(dynamic, "write") }).tools;
    assert.deepEqual(structuredClone(dictionary.parameters), dynamic);
    assert.equal(dictionary.validateArguments({ key: "" }), true);
    const { declarations: [host] } = captureTools([{ name: "run_code", description: "Synthetic", resultSchema: {}, parameters: dynamic, execute: () => ({ status: "completed", result: null }) }]);
    assert.deepEqual(structuredClone(host.parameters), dynamic);
    assert.equal(host.strict, undefined);
  }
});

test("LLM slots cover pre-audit and post-audit, reject overflow without starting, and release after settlement", async () => {
  const before = Promise.withResolvers<void>(), response = Promise.withResolvers<void>(), after = Promise.withResolvers<void>();
  const requested = Promise.withResolvers<void>(), responded = Promise.withResolvers<void>();
  let admitted = 0, requests = 0, responses = 0;
  const invoke = async () => {
    admitted++; await before.promise;
    if (++requests === 4) requested.resolve();
    await response.promise; if (++responses === 4) responded.resolve();
    await after.promise; return { status: "completed" as const, output: {} };
  };
  const f = fixture(withFakeLifecycle({ generate: invoke, async search() { return { ...await invoke(), sources: [] }; } } satisfies Pick<import("../fixtures/llm.ts").LlmClient, "generate" | "search">));
  const invocation = new CodeInvocation(f.context, settings.sourceLimits), module = captureOperationRegistry({ llm }).operationSources.llm;
  const generate = invocation.global(module, module.methods[0]), search = invocation.global(module, module.methods[1]);
  const start = () => generate.execute(request, { signal: f.controller.signal });
  const pending = [start(), start(), search.execute({ query: "public", outputSchema }, { signal: f.controller.signal }), start()];
  // Wait until all source APIs are admitted, still before their simulated beforeRequest audit.
  while (admitted < 4) await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(async () => start(), /No request was started/); assert.equal(admitted, 4); assert.equal(requests, 0);
  before.resolve(); await requested.promise;
  response.resolve(); await responded.promise;
  // Provider results are done but response audits still hold every slot.
  await assert.rejects(async () => start(), /no waiting queue/); assert.equal(admitted, 4); assert.equal(responses, 4);
  after.resolve(); await Promise.all(pending);
  await start(); assert.equal(admitted, 5);
  await invocation.finish();
  await assert.rejects(async () => start(), /closed|cancelled/); assert.equal(admitted, 5);
});

test("SDK hints preserve literals and full runtime schemas without Runner dynamic-object rewriting", () => {
  const dynamic = { type: "object" as const, patternProperties: { "^.*$": { type: "string" as const } }, additionalProperties: false };
  const schema = { type: "object" as const, properties: { value: { $ref: "#/$defs/dynamic" }, literal: { const: { patternProperties: "literal" } } }, required: ["value", "literal"], additionalProperties: false, $defs: { dynamic } };
  const before = structuredClone(schema), hint = schemaToType(schema as CodemodeJsonSchema);
  const query = renderCodeDeclarations(captureOperationRegistry({ ordinary: only(schema, "read", schema) }, fixtureAgent(["ordinary"])).agent!);
  assert.ok(query.includes(hint));
  assert.match(hint, /value: \{\}/); assert.match(hint, /"patternProperties":"literal"/); assert.deepEqual(schema, before);
});

for (const stop of [false, true]) test(`LLM capacity is shared by generate/search, overflow is precise, ${stop ? "stop" : "timeout"} closes new starts and drains admitted work`, async t => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let started = 0, finished = 0, settled = false;
  const invoke = async () => { started++; if (started === 4) entered.resolve(); await release.promise; finished++; return { status: "completed" as const, output: { ok: true } }; };
  const f = fixture(withFakeLifecycle({ generate: invoke, async search() { return { ...await invoke(), sources: [] }; } } satisfies Pick<import("../fixtures/llm.ts").LlmClient, "generate" | "search">));
  const marked = Promise.withResolvers<void>();
  const ready = () => { marked.resolve(); return null; };
  const marker = { description: "Synthetic barrier", operations: { ready: operation("read", "Barrier", { type: "object", properties: {}, additionalProperties: false }, {type:"null"}) },
    async createClient() { return { ready, async [Symbol.asyncDispose]() {} }; } };
  Object.assign(f.context.clients, scopedFixtureClients({ marker: { ready } }));
  const query = sandboxTool({ llm, marker }, { ...settings, timeoutMs: 200 });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = Promise.resolve(query.execute({ title: "Check in-flight model calls and draining", code: `const request = ${JSON.stringify(request)};
    const calls = [llm.generate(request),llm.generate(request),llm.search({query:'public',outputSchema:request.outputSchema}),llm.generate(request)];
    try { await llm.generate(request); } catch(e) { text(e.message); }
    await marker.ready({}); await Promise.all(calls); return 1;` }, f.context)).then(result => { settled = true; return result; });
  await entered.promise;
  // A subsequent host call proves the guest catch/output ran before ending the script.
  await marked.promise;
  if (stop) f.controller.abort(); else t.mock.timers.tick(201);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(started, 4); assert.equal(settled, false);
  release.resolve();
  const result = await pending;
  assert.equal(result.status, "failed"); assert.match(JSON.stringify(result.result), stop ? /CODE_ABORTED/ : /CODE_TIMEOUT/);
  assert.match(JSON.stringify(result.result), /LLM concurrency limit reached \(4 in flight per script; no waiting queue\)/);
  assert.equal(started, 4); assert.equal(finished, 4);
});

test("many sequential auxiliary calls can reuse the in-flight slots", { timeout: 30_000 }, async t => {
  let calls = 0;
  const f = fixture(withFakeLifecycle({ async generate() { calls++; return { status: "completed", output: { ok: true } }; }, async search() { return { status: "completed", output: {}, sources: [] }; } } satisfies Pick<import("../fixtures/llm.ts").LlmClient, "generate" | "search">));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = await tool(3000).execute({ title: "Check sequential calls", code: `for(let i=0;i<6;i++) ${generateCode}; return 6;` }, f.context);
  assert.deepEqual(structuredClone(result), { status: "completed", result: { value: 6, output: [] } });
  assert.equal(calls, 6);
});

test("a short host budget expires during an auxiliary wait despite guest timeout options", { timeout: 30_000 }, async t => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  let calls = 0;
  const f = fixture(withFakeLifecycle({ async generate() { calls++; entered.resolve(); await release.promise; return { status: "completed", output: { ok: true } }; }, async search() { return { status: "completed", output: {}, sources: [] }; } } satisfies Pick<import("../fixtures/llm.ts").LlmClient, "generate" | "search">));
  const short = tool(100);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = Promise.resolve(short.execute({ title: "Check script directives and deadline budget", code: `// @options: {"timeout_ms":600000}\nfor(let i=0;i<20;i++) ${generateCode}; return 20;` }, f.context));
  try {
    await Promise.race([entered.promise, pending.then(result => assert.fail(`Script settled before the auxiliary wait: ${JSON.stringify(result)}`))]);
    assert.equal(calls, 1);
    // Age the SDK deadline only after a real host Promise is in flight.
    t.mock.timers.tick(100);
  } finally { release.resolve(); }
  const timed = await pending;
  assert.equal(timed.status, "failed");
  assert.match(JSON.stringify(timed.result), /"code":"CODE_TIMEOUT"/);
  assert.match(JSON.stringify(timed.result), /\(100 ms, including nested waits\)/);
  assert.equal(calls, 1, "the rest of the guest loop must not start after the host deadline");
});

test("fixed host budgets capture safely; guest options cannot change the 600s wall clock", async t => {
  for (const timeoutMs of [undefined, null, 0, -1, 0.1, NaN, Infinity, 2_147_483_648, "600000"]) {
    assert.throws(() => captureOperationRegistry({ llm }, { ...fixtureAgent(["llm"]), timeoutMs }), code("INVALID_ARGUMENT"));
  }
  assert.match(tool(2_147_483_647).description, /2147483647 ms wall-clock/);
  let getters = 0;
  const proxy = new Proxy(fixtureAgent(["llm"]), { ownKeys() { getters++; return []; } });
  assert.throws(() => captureOperationRegistry({ llm }, proxy), code("INVALID_ARGUMENT"));
  assert.throws(() => captureOperationRegistry({ llm }, { ...fixtureAgent(["llm"]), get timeoutMs() { getters++; return 1; } }), code("INVALID_ARGUMENT"));
  assert.equal(getters, 0);
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const f = fixture(withFakeLifecycle({ async generate() { entered.resolve(); await release.promise; return { status: "completed", output: {} }; }, async search() { return { status: "completed", output: {}, sources: [] }; } } satisfies Pick<import("../fixtures/llm.ts").LlmClient, "generate" | "search">));
  const query = tool(600_000);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = query.execute({ title: "Check directives and host budget boundaries", code: `// @options: {"timeout_ms":2000000}\nreturn ${generateCode};` }, f.context);
  await entered.promise; t.mock.timers.tick(600_001);
  await new Promise(resolve => setImmediate(resolve)); release.resolve();
  const result = await pending; assert.equal(result.status, "failed"); assert.match(JSON.stringify(result.result), /600000 ms/);
});

for (const phase of ["llm.request", "llm.response"] as const) test(`auxiliary ${phase} audit failure closes all further admission even when guest catches`, async t => {
  const model = modelFixture(t), append = ConversationFile.prototype.append;
  let injected = false;
  t.mock.method(ConversationFile.prototype, "append", async function(this: ConversationFile, ...args: Parameters<typeof append>) {
    if (!injected && args[0].some(payload => payload.type === "service.audit" && payload.event === phase && (payload.payload as { operation?: string })?.operation === "generate")) {
      injected = true; throw new Error("Synthetic auxiliary audit failure");
    }
    return Reflect.apply(append, this, args);
  });
  const f = await conversationFixture(t, { agent: fixtureAgent(["llm"], settings) });
  model.reply = () => ({ status: "completed", output: [{ type: "tool.request", callId: "aux-audit", data: { name: "run_code", arguments: {
    title: "Check secondary model audit feedback", code: `try { ${generateCode}; } catch {} try { ${generateCode}; } catch {} return 1;`,
  } } }] });
  const { runId } = await send(f.runner, { text: "Synthetic auxiliary audit fault" });
  const view = await until(f.runner, runId, value => value.status === "idle");
  assert.ok(injected); assert.equal(model.auxiliary, 1); assert.equal(model.calls.length, 1);
  const last = view.messages.at(-1)!; assert.ok((last.type === "turn.end" && last.status === "failed")); assert.equal(last.errorCode, "RECORDING_FAILED");
  const rows = await conversationRows(f.recordDirectory, runId);
  assert.equal(rows.filter((row): row is OperationRecord<"llm.request", "generate"> => row.type === "llm.request" && row.data.operation === "generate").length, phase === "llm.request" ? 0 : 1);
});
