/** Operations require live, identity-bound invocation authority, never names or replayed decisions. */
import assert from "node:assert/strict";
import test from "node:test";
import { createService, type JsonValue } from "@lychee-tools/contract";
import type { ToolContext } from "../../conversation/tool-types.ts";
import { WriteInvocation, writeBindingFor, methodValue } from "../../conversation/write-binding.ts";
import { code } from "../fixtures.ts";
import { answer, capturedFixtureTools, conversationFixture, isToolResult, modelFixture, send, stop, submitDecision, until } from "./fixtures.ts";

const empty = { type: "object", properties: {}, additionalProperties: false } as const;
const paletteInput = { type: "object", required: ["label", "values"], properties: { label: { type: "string" }, values: { type: "array", items: { type: "integer" } } }, additionalProperties: false } as const;
const paletteResult = { type: "object", required: ["caption", "count"], properties: { caption: { type: "string" }, count: { type: "integer" } }, additionalProperties: false } as const;
const save = { description: "Append synthetic palette values", kind: "write", inputSchema: paletteInput, outputSchema: paletteResult } as const;
const read = { description: "Read the synthetic palette count", kind: "read", inputSchema: empty, outputSchema: { type: "integer" } as const } as const;
const args = { label: "Synthetic palette", values: [3, 5, 8] };
const toolCall = (callId: string, name: string, input: Record<string, JsonValue>) => ({ type: "tool.request" as const, callId, data: { name, arguments: input } });

for (const decision of ["approve", "reject", "stop"] as const) test(`generic external operation binds only after live ${decision} admission; receiver and cleanup`, async t => {
  const model = modelFixture(t);
  let creates = 0, calls = 0, disposals = 0;
  const definition = createService({ description: "Synthetic palette.", audits: {}, operations: { appendSwatches: save }, async clientFactory() {
    creates++;
    const receiver = {
      async appendSwatches(input: { label: string; values: number[] }) {
        assert.equal(this, receiver);
        assert.deepEqual(structuredClone(input), args);
        assert.ok(Object.isFrozen(input) && Object.isFrozen(input.values));
        calls++;
        return { caption: input.label, count: input.values.length };
      },
      async [Symbol.asyncDispose]() { disposals++; },
    };
    return receiver;
  } });
  const f = await conversationFixture(t, { ledgerFile: undefined, configureServices: () => ({ archive: definition }) });
  model.reply = () => model.calls.length === 1 ? { status: "completed", output: [toolCall("palette", "archive_appendSwatches", args)] } : answer();
  const { runId } = await send(f.runner, { text: "Append palette" });
  await until(f.runner, runId, view => view.pendingApprovals?.includes("palette") === true);
  assert.deepEqual([creates, calls, disposals], [0, 0, 0]);
  if (decision === "stop") await stop(f.runner, { runId });
  else await submitDecision(f.runner, runId, { callIds: ["palette"], decision });
  const view = await until(f.runner, runId, view => view.status === "idle");
  assert.deepEqual([creates, calls, disposals], decision === "approve" ? [1, 1, 1] : [0, 0, 0]);
  if (decision === "approve") assert.deepEqual(view.messages.filter(isToolResult).map(m => m.result), [{ caption: args.label, count: 3 }]);
});

for (const order of ["writer-first", "reader-first"] as const) test(`raw write/read alias is rejected across sources in ${order} order`, async t => {
  const model = modelFixture(t);
  let entered = 0, disposed = 0, acquisitions = 0;
  const shared = async (input: object) => { void input; return ++entered; };
  const make = async () => { acquisitions++; return { read: shared, save: shared, async [Symbol.asyncDispose]() { disposed++; } }; };
  const writer = createService({ description: "Writer", audits: {}, operations: { save: { ...read, kind: "write" as const } }, clientFactory: make });
  const reader = createService({ description: "Reader", audits: {}, operations: { read }, clientFactory: make });
  const services = order === "writer-first" ? { writer, reader } : { reader, writer };
  const f = await conversationFixture(t, { configureServices: () => services });
  model.reply = () => model.calls.length === 1 ? { status: "completed", output: [toolCall("read", "run_code", { title: "Synthetic read", code: "return await reader.read({});" })] } : answer();
  const { runId } = await send(f.runner, { text: "Try alias" });
  const view = await until(f.runner, runId, v => v.status === "idle");
  assert.equal(entered, 0);
  assert.equal(acquisitions, 2); assert.equal(disposed, 2);
  const result = view.messages.filter(isToolResult)[0];
  assert.equal(result.status, "failed"); assert.equal((result.result as { code: string }).code, "MODEL_FAILED");
});

test("CodeMode exposes neither writes nor undeclared methods", async t => {
  const model = modelFixture(t);
  let writes = 0, reads = 0;
  const definition = createService({ description: "Palette", audits: {}, operations: { inspect: read, save }, async clientFactory() {
    return { async inspect(input: object) { void input; return ++reads; }, async save(input: typeof args) { void input; writes++; return { caption: "x", count: 1 }; },
      async spare() { throw new Error("must not run"); }, async [Symbol.asyncDispose]() {} };
  } });
  const f = await conversationFixture(t, { configureServices: () => ({ palette: definition }) });
  model.reply = () => model.calls.length === 1 ? { status: "completed", output: [toolCall("query", "run_code", {
    title: "Probe read scope", code: "const blocked = []; for (const key of ['save','spare']) { try { await palette[key]({}); } catch (e) { blocked.push(e.message.includes('does not exist')); } } return [...blocked, await palette.inspect({})];",
  })] } : answer();
  const { runId } = await send(f.runner, { text: "Inspect" });
  const view = await until(f.runner, runId, v => v.status === "idle");
  assert.deepEqual(view.messages.filter(isToolResult).map(m => m.result), [{ value: [true, true, 1], output: [] }]);
  assert.equal(writes, 0);
});

for (const attack of ["no-approval", "wrong-operation", "wrong-owner", "wrong-adapter", "replacement", "replace-during-owner-check", "second", "closed"] as const)
  test(`managed write rejects ${attack} without another attempt`, async () => {
    let executions = 0;
    const receiver = { async save(input: typeof args) { void input; assert.equal(this, receiver); executions++; return { caption: "ok", count: 1 }; }, async [Symbol.asyncDispose]() {} };
    const definition = createService({ description: "Writer", audits: {}, operations: { save }, async clientFactory() { return receiver; } });
    const native = () => capturedFixtureTools({ palette: definition }).tools[0];
    const tool = native(), otherTool = native();
    const binding = writeBindingFor(tool)!, other = writeBindingFor(otherTool)!;
    assert.equal(binding.name, other.name); assert.notEqual(binding.owner, other.owner);
    const method = methodValue(receiver, "save"), ctx = {} as ToolContext;
    const scope = new WriteInvocation(attack === "no-approval" ? undefined : binding, args, () => {}, async () => {
      if (attack === "replace-during-owner-check") receiver.save = async () => { executions++; return { caption: "replacement", count: 1 }; };
    }, async () => {});
    scope.attach(ctx);
    scope.addTargets("palette", new Map([["save", { owner: attack === "wrong-owner" ? other.owner : binding.owner,
      authority: attack === "wrong-operation" ? { ...save } : binding.method.authority, receiver, method, invoke: method.bind(receiver) }]]));
    if (attack === "second") assert.equal((await tool.execute(args, ctx)).status, "completed");
    if (attack === "closed") scope.close();
    await assert.rejects(async () => (attack === "wrong-adapter" ? otherTool : tool).execute(attack === "replacement" ? { ...args, label: "other" } : args, ctx),
      code(attack === "closed" ? "CONTEXT_CLOSED" : "INVALID_ARGUMENT"));
    assert.equal(executions, attack === "second" ? 1 : 0);
  });

for (const form of ["missing", "inherited", "getter", "proxy"] as const) test(`runtime binding rejects ${form} operation without invoking it and still disposes`, async t => {
  const model = modelFixture(t);
  let traps = 0, disposed = 0;
  const trap = () => { traps++; throw new Error("must not run"); };
  const factory = async () => {
    const client = { async [Symbol.asyncDispose]() { disposed++; } };
    if (form === "getter") Object.defineProperty(client, "save", { enumerable: true, get: trap });
    if (form === "proxy") Object.assign(client, { save: new Proxy(trap, { apply: trap }) });
    if (form === "inherited") Object.setPrototypeOf(client, { save: trap });
    return client;
  };
  const f = await conversationFixture(t, { configureServices: () => ({ palette: { description: "Malformed synthetic client", audits: {}, clientFactory: factory, operations: { save } } }) });
  model.reply = () => model.calls.length === 1 ? { status: "completed", output: [toolCall("native", "palette_save", args)] } : answer();
  const { runId } = await send(f.runner, { text: "Try malformed client" });
  await until(f.runner, runId, v => !!v.pendingApprovals?.length);
  await submitDecision(f.runner, runId, { callIds: ["native"], decision: "approve" });
  const view = await until(f.runner, runId, v => v.status === "idle");
  assert.equal(view.messages.filter(isToolResult)[0].status, "failed"); assert.equal(traps, 0);
  // Nonplain receivers are rejected before their disposer can be trusted.
  assert.equal(disposed, form === "inherited" ? 0 : 1);
});
