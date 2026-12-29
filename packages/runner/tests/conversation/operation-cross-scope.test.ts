import assert from "node:assert/strict";
import test from "node:test";
import { createService } from "@lychee-tools/contract";
import { captureTools } from "../../conversation/tools.ts";
import { WriteInvocation, writeBindingFor } from "../../conversation/write-binding.ts";
import type { ServiceDefinitions } from "../../index.ts";
import { ConversationExecution, type ToolExecutionScope } from "../../conversation/execute.ts";
import { code } from "../fixtures.ts";
import { answer, capturedFixtureTools, conversationFixture, isToolResult, modelFixture, send, submitDecision, until } from "./fixtures.ts";

const writer = (save: (input: object) => Promise<number>) => createService({ description: "Synthetic writer", audits: {}, operations: { save: { description: "Save synthetic values", kind: "write", inputSchema: { type: "object", properties: {}, additionalProperties: false } as const, outputSchema: { type: "number" } as const } },
  async clientFactory() { return { save, async [Symbol.asyncDispose]() {} }; } });

function publicTool(definition: ServiceDefinitions[string]) {
  const [{ name, kind, description, parameters, resultSchema, execute }] = capturedFixtureTools({ palette: definition }).tools;
  return { name, kind, description, parameters, resultSchema, execute };
}

test("Renaming a generated execute does not register it as a different approved capability", () => {
  const tool = publicTool(writer(async () => 1));
  assert.doesNotThrow(() => captureTools([tool]));
  assert.throws(() => captureTools([{ ...tool, name: "renamed" }]), code("INVALID_ARGUMENT"));
});

test("Same wire name and call ID in two approved active conversations do not transfer the first adapter", async t => {
  const model = modelFixture(t);
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  let first = 0, second = 0, borrowed: ToolExecutionScope["tool"] | undefined;
  const aDef = writer(async () => { first++; entered.resolve(); await release.promise; return 1; });
  const bDef = writer(async () => ++second);
  const a = await conversationFixture(t, { ledgerFile: undefined, configureServices: () => ({ palette: aDef }) });
  const b = await conversationFixture(t, { ledgerFile: undefined, configureServices: () => ({ palette: bDef }) });
  const invoke = WriteInvocation.prototype.invoke;
  t.mock.method(WriteInvocation.prototype, "invoke", async function (this: WriteInvocation, ...args: Parameters<typeof invoke>) {
    const [binding, context, input] = args;
    const foreign = borrowed;
    if (!foreign || binding === writeBindingFor(foreign)) return Reflect.apply(invoke, this, args);
    assert.equal(Object.hasOwn(context.clients.palette, "save"), false);
    await assert.rejects(async () => foreign.execute(input as never, context), code("INVALID_ARGUMENT"));
    return { status: "failed", result: { code: "PROBE_DENIED" } };
  });
  const original = ConversationExecution.prototype.admitCall;
  t.mock.method(ConversationExecution.prototype, "admitCall", function(this: ConversationExecution, scope: ToolExecutionScope) {
    Reflect.apply(original, this, [scope]);
    if (this.config.recordDirectory === a.recordDirectory && scope.tool.name === "palette_save") borrowed = scope.tool;
  });
  model.reply = input => input.messages.some(m => m.type === "tool.response") ? answer() : { status: "completed", output: [
    { type: "tool.request", callId: "same-call", data: { name: "palette_save", arguments: {} } },
  ] };
  const aRun = (await send(a.runner, { text: "Synthetic A" })).runId;
  const bRun = (await send(b.runner, { text: "Synthetic B" })).runId;
  await until(a.runner, aRun, v => !!v.pendingApprovals?.length);
  await until(b.runner, bRun, v => !!v.pendingApprovals?.length);
  await submitDecision(a.runner, aRun, { callIds: ["same-call"], decision: "approve" });
  await entered.promise;
  await submitDecision(b.runner, bRun, { callIds: ["same-call"], decision: "approve" });
  assert.deepEqual(structuredClone((await until(b.runner, bRun, v => v.status === "idle")).messages.find(isToolResult)!.result), { code: "PROBE_DENIED" });
  assert.deepEqual([first, second], [1, 0]);
  release.resolve();
  assert.equal((await until(a.runner, aRun, v => v.status === "idle")).messages.find(isToolResult)!.result, 1);
});
