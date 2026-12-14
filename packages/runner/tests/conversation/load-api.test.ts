/** Stateless discovery over one captured Service registry, with independent document schema budgets. */
import assert from "node:assert/strict";
import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { captureOperationRegistry } from "../../conversation/operations.ts";
import { renderCodeDeclarations } from "../../conversation/codemode/tool.ts";
import { compileToolSchema } from "../../conversation/tools.ts";
import { conversationTesting } from "../../conversation/runner.ts";
import { documentation } from "../fixtures/operation-docs.ts";
import { capturedFixtureTools, fixtureAgent, operation } from "./operation-fixtures.ts";
import { answer, conversationFixture, createConversationRunner, modelFixture, noArguments, send, until, type ConversationToolContext } from "./fixtures.ts";

const context = {} as ConversationToolContext;
const json = (value: unknown) => JSON.parse(JSON.stringify(value));
function service() {
  return { description: "Inspect host-selected synthetic records; no persistence.", operations: {
    inspect: operation("read", "PRIVATE_DECLARATION_PURPOSE", {
      type: "object", properties: { node: { $ref: "#/$defs/node" } }, required: ["node"], additionalProperties: false,
      $defs: { node: { type: "object", description: "Complete recursive node purpose", properties: {
        note: { type: "string", description: "AUTHORED_INPUT_FIELD", pattern: "^ok" }, children: { type: "array", items: { $ref: "#/$defs/node" } },
      }, required: ["note", "children"], additionalProperties: false } },
    }, { type: "object", properties: { value: { $ref: "#/$defs/value" } }, required: ["value"], additionalProperties: false,
      $defs: { value: { type: "string", description: "AUTHORED_RESULT_FIELD", pattern: "^result" } } }),
    ready: operation("read", "Read synthetic readiness", noArguments, { type: "integer" }),
    save: operation("write", "Synthetic native writer", noArguments, { type: "boolean" }),
  }, async createClient() { assert.fail("Documentation must never open the Service"); } };
}
function assemble(recordsAlias = service()) {
  const { tools, declarations } = capturedFixtureTools({ recordsAlias }, fixtureAgent(["recordsAlias"], { name: "run_code" }));
  return { tools, declarations, loader: tools.find(t => t.name === "load_api")!, code: tools[0] };
}

test("initial declarations contain only module summaries; selected declarations preserve all fields, refs and order", async () => {
  const source = service(), { tools, declarations, loader, code } = assemble(source);
  assert.deepEqual(tools.map(t => [t.name, t.kind]), [["run_code", "read"], ["recordsAlias_save", "write"], ["load_api", "read"]]);
  assert.ok(code.description.includes(source.description));
  assert.doesNotMatch(JSON.stringify(declarations), /PRIVATE_DECLARATION_PURPOSE|AUTHORED_INPUT_FIELD|AUTHORED_RESULT_FIELD|declare const recordsAlias/);
  assert.equal(loader.parameters.additionalProperties, false);
  const [inspect, ready] = documentation(source.operations);
  assert.deepEqual(json(await loader.execute({ module: "recordsAlias", methods: null }, context)).result.methods,
    [inspect, ready].map(({ name, description }) => ({ name, description })));
  const expected = json([ready, inspect]);
  source.operations.inspect.description = "Late replacement";
  const full = await loader.execute({ module: "recordsAlias", methods: ["ready", "inspect"] }, context);
  assert.deepEqual(json(full).result.methods, expected);
  const method = json(full).result.methods[1];
  assert.ok(compileToolSchema(method.parameters, true)({ node: { note: "okay", children: [] } }));
  assert.ok(compileToolSchema(method.resultSchema)({ value: "result value" }));
  Reflect.set((full.result as { methods: object[] }).methods[1], "description", "Caller mutation");
  assert.deepEqual(json(await loader.execute({ module: "recordsAlias", methods: ["ready", "inspect"] }, context)).result.methods, expected);
});

test("unknown, non-read and invalid selections fail atomically without importing, binding or exposing writes", () => {
  const { loader } = assemble();
  for (const args of [{}, { module: "recordsAlias" }, { module: "recordsAlias", methods: [] }, { module: "recordsAlias", methods: [""] },
    { module: "recordsAlias", methods: ["ready", "ready"] }, { module: "recordsAlias", methods: ["ready", "save"] },
    { module: "recordsAlias", methods: ["inspect", "unknown"] }, { module: "recordsAlias", methods: "ready" },
    { module: "recordsAlias", methods: null, path: "/synthetic" }, { module: "../ledger/index.ts", methods: null },
    { module: "constructor", methods: null }, { module: "recordsAlias", methods: ["__proto__"] }]) assert.throws(() => loader.execute(args as never, context));
  const onlyWrites = { ...service(), operations: { save: service().operations.save } };
  const tools = capturedFixtureTools({ recordsAlias: service(), privateWriter: onlyWrites }).tools;
  assert.throws(() => tools.find(t => t.name === "load_api")!.execute({ module: "privateWriter", methods: null }, context), /Unknown read-only API module/);
  assert.deepEqual(capturedFixtureTools({}).tools, []);
  assert.deepEqual(capturedFixtureTools({ privateWriter: onlyWrites }).tools.map(t => t.name), ["privateWriter_save"]);
});

test("loader argument and declaration capture execute no getters, Proxy traps or conversion hooks", () => {
  let callbacks = 0;
  const trap = () => { callbacks++; throw new Error("must not run caller code"); };
  const proxy = (value: object) => new Proxy(value, { get: trap, ownKeys: trap, getOwnPropertyDescriptor: trap, getPrototypeOf: trap });
  const { loader } = assemble(), valid = { module: "recordsAlias", methods: ["ready"] };
  for (const args of [proxy(valid), Object.defineProperty({}, "module", { enumerable: true, get: trap }), { ...valid, methods: proxy(valid.methods) },
    { ...valid, methods: [proxy({})] }, { ...valid, methods: Object.defineProperty(["ready"], "0", { enumerable: true, get: trap }) }, { ...valid, toJSON: trap }]) {
    assert.throws(() => loader.execute(args as never, context));
  }
  assert.throws(() => assemble(Object.defineProperty(service(), "description", { enumerable: true, get: trap })));
  assert.equal(callbacks, 0);
});

test("documentation batches have an explicit independent byte budget and never truncate or partially succeed", async () => {
  const long = "文".repeat(180_000), definitions = { recordsAlias: { ...service(), operations: {
    first: operation("read", long, noArguments, {}), second: operation("read", long, noArguments, {}),
  } } };
  const { tools } = capturedFixtureTools(definitions), loader = tools.find(t => t.name === "load_api")!;
  assert.ok(Buffer.byteLength(tools[0].description) < 10_000);
  assert.equal((await loader.execute({ module: "recordsAlias", methods: ["first"] }, context)).status, "completed");
  assert.throws(() => loader.execute({ module: "recordsAlias", methods: ["first", "second"] }, context), /budget.*Request fewer methods/);
  assert.throws(() => loader.execute({ module: "recordsAlias", methods: null }, context), /budget/);
});

test("eager SDK renderer keeps standalone read declarations", () => {
  const { agent } = captureOperationRegistry({ recordsAlias: service() }, fixtureAgent(["recordsAlias"]));
  const rendered = renderCodeDeclarations(agent!);
  assert.match(rendered, /declare const recordsAlias/);
  assert.match(rendered, /ready\(args: \{\}\): Promise<number>/);
  assert.doesNotMatch(rendered, /save\(args:/);
});

test("execution before load and restart use the fixed inventory; documentation is ordinary append-only history", async t => {
  const model = modelFixture(t);
  let executions = 0, creates = 0;
  const ready = service().operations.ready;
  const recordsAlias = { description: "Synthetic records", operations: { ready },
    async createClient() { creates++; return { ready() { executions++; return 7; }, async [Symbol.asyncDispose]() {} }; } };
  const f = await conversationFixture(t, { agent: fixtureAgent(["recordsAlias"], { name: "run_code" }), configureServices: () => ({ recordsAlias }) });
  model.reply = () => {
    const turn = model.calls.length;
    if (turn === 1) return { status: "completed", output: [{ type: "tool.request", callId: "before-load", data: { name: "run_code", arguments: { title: "Synthetic read", code: "return await recordsAlias.ready({});" } } }] };
    if (turn === 2 || turn === 4) return { status: "completed", output: [{ type: "tool.request", callId: `docs-${turn}`, data: { name: "load_api", arguments: { module: "recordsAlias", methods: ["ready"] } } }] };
    return answer();
  };
  const { runId } = await send(f.runner, { text: "Run then inspect" }); await until(f.runner, runId, value => value.status === "idle");
  assert.deepEqual([creates, executions], [1, 1]);
  const path = join(f.recordDirectory, "conversations", `${runId}.jsonl`), prefix = await readFile(path);
  await conversationTesting.releaseOwner(await realpath(f.recordDirectory));
  ready.description = "Latest synthetic readiness contract";
  const restarted = createConversationRunner(f.options);
  await send(restarted, { runId, text: "Inspect current contract again" }); await until(restarted, runId, value => value.status === "idle");
  assert.deepEqual([creates, executions], [1, 1]);
  assert.deepEqual((await readFile(path)).subarray(0, prefix.length), prefix);
  const requests = model.calls.flatMap(call => call.native.input.filter(item => item.type === "function_call_output"));
  assert.match(JSON.stringify(requests), /Latest synthetic readiness contract/);
});
