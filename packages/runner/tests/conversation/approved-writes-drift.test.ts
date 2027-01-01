import { parametersFixture } from "./operation-fixtures.ts";
import type { JsonSchemaObject as ParametersSchema } from "@lychee-tools/contract";
import { capturedFixtureTools, operation } from "./operation-fixtures.ts";
import { captureOperationRegistry } from "../../conversation/operations.ts";
import { assembleServiceTools } from "../../conversation/service-tools.ts";
import { WriteInvocation, writeBindingFor, methodValue } from "../../conversation/write-binding.ts";
import { decisionFields, outcomeFields } from "./fixture-fields.ts";
import type { ConversationRecordOf as RecordOf } from "../record-view.ts";
import { send, submitDecision, isToolResult } from "./fixtures.ts";
/** Business schema capture and result hints survive approved-tool composition. */
import assert from "node:assert/strict";
import { Type } from "typebox";
import test from "node:test";
import { type ToolDecision } from "../../index.ts";
import { captureTools } from "../../conversation/tools.ts";
import { captureDecisionCommand } from "../../conversation/decision.ts";
import { code } from "../fixtures.ts";
import { answer, conversationFixture, conversationRows, modelFixture, noArguments, until } from "./fixtures.ts";

const heading = "Successful tool result type (the result field when status is completed):";
const params = parametersFixture(Type.Object({ value: Type.Union([Type.String(), Type.Null()]) }, { additionalProperties: false }));
function sample(kind: "read" | "write", parameters: ParametersSchema = params) {
  return { description: "Synthetic sample", audits: {}, operations: { inspect: operation(kind, "Authored boolean outcome", parameters, { type: "boolean", description: "True means changed, false means unchanged." }) },
    async clientFactory() { return { async inspect() { return false; }, async [Symbol.asyncDispose]() {} }; } };
}

test("composition retains strict TypeBox parameters and one native result hint across repeated capture", () => {
  const tools = assembleServiceTools(captureOperationRegistry({ sample: sample("read"), writer: sample("write") }).operationSources);
  assert.equal(tools.length, 3);
  assert.equal(tools[2].name, "load_api");
  for (const tool of tools) assert.ok(!tool.description.includes(heading));
  assert.equal(tools[1].description, "Authored boolean outcome");
  assert.deepEqual(JSON.parse(JSON.stringify(tools[1].parameters)), JSON.parse(JSON.stringify(params)));
  const first = captureTools(tools);
  for (let i = 0; i < 3; i++) {
    const captured = captureTools(first.tools.map(({ validateArguments: _a, validateResult: _r, ...tool }) => { void _a; void _r; return tool; }));
    assert.deepEqual(captured.declarations, first.declarations);
    for (let n = 0; n < tools.length; n++) {
      assert.equal(captured.declarations[n].description.split(heading).length - 1, 1);
      assert.equal(captured.declarations[n].parameters, captured.tools[n].parameters);
    }
  }
  assert.equal(first.tools[1].validateArguments({ value: null }), true);
  assert.equal(first.tools[1].validateArguments({}), false);
  assert.equal(first.tools[1].validateArguments({ value: 1 }), false);
});

for (const kind of ["read", "write"] as const) test(`assembly applies business parameter admission for ${kind}`, () => {
  for (const parameters of [
    { type: "object", properties: { value: { type: "string", pattern: "x" } }, required: ["value"], additionalProperties: false },
    { type: "object", properties: { value: { type: "string" } }, additionalProperties: false },
    { type: "object", properties: {}, additionalProperties: true },
    { type: "object", $ref: "#/$defs/input", $defs: { input: noArguments }, properties: {}, additionalProperties: false },
  ]) {
    const create = () => capturedFixtureTools({ sample: sample(kind, parameters as never) });
    if ("$ref" in parameters) assert.throws(create, code("INVALID_ARGUMENT"));
    else assert.doesNotThrow(create);
  }
});

test("generated write adapter validates raw results against full business constraints, with safe capture", async () => {
  let value: unknown = { code: "lower" }, traps = 0;
  const receiver = { async save() { return value; }, async [Symbol.asyncDispose]() {} };
  const writer = { description: "Synthetic writer", audits: {}, operations: { save: operation("write", "Save", noArguments,
    { type: "object", properties: { code: { type: "string", pattern: "^[A-Z]+$" } }, required: ["code"], additionalProperties: false }) },
    async clientFactory() { return receiver; } };
  const [tool] = capturedFixtureTools({ writer }).tools, binding = writeBindingFor(tool)!;
  const invoke = async () => {
    const context = {} as import("../../conversation/tool-types.ts").ToolContext;
    const scope = new WriteInvocation(binding, {}, () => {}, async () => {}, async () => {});
    scope.attach(context);
    scope.addTargets("writer", new Map([["save", { owner: binding.owner, authority: binding.method.authority, receiver, method: receiver.save, invoke: methodValue(receiver, "save").bind(receiver) }]]));
    try { return await tool.execute({}, context); } finally { scope.close(); }
  };
  await assert.rejects(invoke, code("INVALID_ARGUMENT"));
  value = Object.defineProperty({}, "code", { enumerable: true, get() { traps++; return "OK"; } });
  await assert.rejects(invoke, code("INVALID_ARGUMENT"));
  assert.equal(traps, 0);
  value = { code: "OK" };
  assert.deepEqual(structuredClone(await invoke()), { status: "completed", result: { code: "OK" } });
});

test("full native call ID including opaque suffix is the approval key and empty reasons stay in the decision and review, not the business result", async t => {
  const model = modelFixture(t), f = await conversationFixture(t, { configureServices: () => ({ sample: sample("write", noArguments) }) });
  const callId = "native-id-opaque-suffix";
  model.reply = () => model.calls.length === 1 ? { status: "completed", output: [{ type: "tool.request", callId, data: { name: "sample_inspect", arguments: {} } }] } : answer();
  const { runId } = await send(f.runner, { text: "A" });
  await until(f.runner, runId, v => v.pendingApprovals?.includes(callId) === true);
  const approval: ToolDecision = { callIds: [callId], decision: "approve", reason: "" };
  await assert.rejects(submitDecision(f.runner, runId, { ...approval, callIds: ["native-id"] }), code("INVALID_ARGUMENT"));
  await submitDecision(f.runner, runId, approval);
  const final = await until(f.runner, runId, v => v.status === "idle");
  const decisions = (await conversationRows(f.recordDirectory, runId)).filter((row): row is RecordOf<"tool.decision"> => row.type === "tool.decision");
  assert.deepEqual(decisions.map(row => ({ callIds: row.callIds, ...decisionFields(row) })), [{ callIds: [callId], decision: "approve", reason: "" }]);
  const output = model.calls[1].native.input.filter(row => row.type === "function_call_output");
  assert.equal(output.length, 1); assert.equal(output[0].call_id, callId); assert.equal(typeof output[0].output, "string");
  assert.deepEqual(JSON.parse(String(output[0].output)), { status: "completed", result: false, review: { decision: "approve", reason: "" } });
  assert.deepEqual(outcomeFields(final.messages.find(isToolResult)), { status: "completed", result: false });
  assert.equal(model.calls[0].tools[0].description.split(heading).length - 1, 1);
  const saved = JSON.stringify(decisions);
  await submitDecision(f.runner, runId, approval);
  assert.equal(JSON.stringify((await conversationRows(f.recordDirectory, runId)).filter((row): row is RecordOf<"tool.decision"> => row.type === "tool.decision")), saved);
});

test("Runner approval command schema preserves captured shape and rejects extra or malformed values", () => {
  const expected: ToolDecision = { callIds: ["native-opaque"], decision: "reject", reason: "" };
  const captured = captureDecisionCommand({ reason: "", decision: "reject", callIds: expected.callIds });
  assert.deepEqual(structuredClone(captured), expected);
  assert.ok(Object.isFrozen(captured) && Object.isFrozen(captured.callIds));
  for (const invalid of [{ ...expected, extra: true }, { ...expected, reason: undefined }, { ...expected, reason: "\ud800" },
    { ...expected, decision: "later" }, { ...expected, callIds: [" "] }, { ...expected, data: decisionFields(expected) }]) assert.throws(() => captureDecisionCommand(invalid));
});
