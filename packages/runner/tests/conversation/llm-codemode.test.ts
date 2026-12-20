
import type { ConversationOperationRecord as OperationRecord } from "../record-view.ts";
import { fakeClient as withFakeLifecycle } from "../fixtures/disposable.ts";
/** Auxiliary capabilities use ordinary business schemas, uncapped Service calls within the sandbox lifetime. */
import assert from "node:assert/strict";
import test from "node:test";
import { schemaToType, type CodemodeJsonSchema } from "@earendil-works/pi-codemode";
import { createLlmService, type LlmClient } from "../fixtures/llm.ts";


import { captureOperationRegistry } from "../../conversation/operations.ts";
import { renderCodeDeclarations } from "../../conversation/codemode/tool.ts";
import { scopedFixtureClients, sandboxTool, capturedFixtureTools } from "./operation-fixtures.ts";
import { documentation as apiDocs } from "../fixtures/operation-docs.ts";
import type { JSONSchema7 } from "json-schema";
import { captureTools } from "../../conversation/tools.ts";
import { code } from "../fixtures.ts";
import { type ConversationToolContext, modelFixture, conversationFixture, send, until, conversationRows } from "./fixtures.ts";
import { ConversationFile } from "../../conversation/files.ts";

const outputSchema = { type: "object" as const, properties: { ok: { type: "boolean" as const } }, required: ["ok"], additionalProperties: false };
const request = { instructions: "Synthetic", input: "Synthetic", outputSchema };
const llm = createLlmService();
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
const tool = () => sandboxTool({ llm });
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
  const loader = capturedFixtureTools({ llm }).tools.find(tool => tool.name === "load_api")!;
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
    assert.doesNotThrow(() => captureOperationRegistry({ [name]: only(parameters) }));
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

test("SDK hints preserve literals and full runtime schemas without Runner dynamic-object rewriting", () => {
  const dynamic = { type: "object" as const, patternProperties: { "^.*$": { type: "string" as const } }, additionalProperties: false };
  const schema = { type: "object" as const, properties: { value: { $ref: "#/$defs/dynamic" }, literal: { const: { patternProperties: "literal" } } }, required: ["value", "literal"], additionalProperties: false, $defs: { dynamic } };
  const before = structuredClone(schema), hint = schemaToType(schema as CodemodeJsonSchema);
  const query = renderCodeDeclarations(captureOperationRegistry({ ordinary: only(schema, "read", schema) }).operationSources);
  assert.ok(query.includes(hint));
  assert.match(hint, /value: \{\}/); assert.match(hint, /"patternProperties":"literal"/); assert.deepEqual(schema, before);
});

test("one script can start six concurrent calls to the same Service", { timeout: 30_000 }, async t => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  let started = 0, finished = 0;
  const invoke = async () => {
    if (++started === 6) entered.resolve();
    await release.promise;
    finished++;
    return { status: "completed" as const, output: { ok: true } };
  };
  const f = fixture({ generate: invoke, async search() { return { ...await invoke(), sources: [] }; } });
  const pending = Promise.resolve(tool().execute({ title: "Check concurrent calls", code: `const request = ${JSON.stringify(request)};
    const calls = Array.from({ length: 5 }, () => llm.generate(request));
    calls.push(llm.search({query:'public',outputSchema:request.outputSchema}));
    return (await Promise.all(calls)).length;` }, f.context));
  try {
    await Promise.race([entered.promise, pending.then(result => assert.fail(`Script settled before all calls started: ${JSON.stringify(result)}`))]);
    assert.equal(finished, 0);
  } finally { release.resolve(); }
  assert.deepEqual(structuredClone(await pending), { status: "completed", result: { value: 6, output: [] } });
  assert.equal(finished, 6);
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
  const f = await conversationFixture(t, { configureServices: ({ llm }) => ({ llm }) });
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
