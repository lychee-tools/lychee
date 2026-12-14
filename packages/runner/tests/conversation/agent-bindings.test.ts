/** Operations require live, identity-bound invocation authority, never names or replayed decisions. */
import assert from "node:assert/strict";
import test from "node:test";
import { Type } from "typebox";
import { defineService, type JsonValue } from "@lychee-tools/contract";
import type { ConversationToolContext, ConversationTool } from "../../index.ts";
import { AgentInvocation, agentBindingFor, methodValue } from "../../conversation/agent-binding.ts";
import { code } from "../fixtures.ts";
import { answer, capturedFixtureTools, conversationFixture, fixtureAgent, isToolResult, modelFixture, noArguments, send, stop, submitDecision, until } from "./fixtures.ts";

const empty = Type.Object({}, { additionalProperties: false });
const paletteInput = Type.Object({ label: Type.String(), values: Type.Array(Type.Integer()) }, { additionalProperties: false });
const paletteResult = Type.Object({ caption: Type.String(), count: Type.Integer() }, { additionalProperties: false });
const save = { description: "Append synthetic palette values", kind: "write", inputSchema: paletteInput, outputSchema: paletteResult } as const;
const read = { description: "Read the synthetic palette count", kind: "read", inputSchema: empty, outputSchema: Type.Integer() } as const;
const args = { label: "Synthetic palette", values: [3, 5, 8] };
const toolCall = (callId: string, name: string, input: Record<string, JsonValue>) => ({ type: "tool.request" as const, callId, data: { name, arguments: input } });

for (const decision of ["approve", "reject", "stop"] as const) test(`generic external operation binds only after live ${decision} admission; receiver and cleanup`, async t => {
  const model = modelFixture(t);
  let creates = 0, calls = 0, disposals = 0;
  const definition = defineService({ description: "Synthetic palette.", operations: { appendSwatches: save }, async createClient() {
    creates++;
    const receiver = {
      appendSwatches(input: { label: string; values: number[] }) {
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
  const f = await conversationFixture(t, { ledgerFile: undefined, agent: fixtureAgent(["archive"]), configureServices: () => ({ archive: definition }) });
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
  let entered = 0, disposed = 0;
  const shared = (input: object) => { void input; return ++entered; };
  const make = async () => ({ read: shared, save: shared, async [Symbol.asyncDispose]() { disposed++; } });
  const writer = defineService({ description: "Writer", operations: { save: { ...read, kind: "write" as const } }, createClient: make });
  const reader = defineService({ description: "Reader", operations: { read }, createClient: make });
  const services = order === "writer-first" ? { writer, reader } : { reader, writer };
  const f = await conversationFixture(t, { agent: fixtureAgent(["reader"]), configureServices: () => services });
  model.reply = () => model.calls.length === 1 ? { status: "completed", output: [toolCall("read", "query", { title: "Synthetic read", code: "return await reader.read({});" })] } : answer();
  const { runId } = await send(f.runner, { text: "Try alias" });
  const view = await until(f.runner, runId, v => v.status === "idle");
  assert.equal(entered, 0);
  assert.equal(disposed, 2);
  assert.equal(view.messages.filter(isToolResult)[0].status, "failed");
});

test("host read view and CodeMode cannot borrow a write adapter or access undeclared methods", async t => {
  const model = modelFixture(t);
  let writes = 0, reads = 0;
  const definition = defineService({ description: "Palette", operations: { inspect: read, save }, async createClient() {
    return { inspect(input: object) { void input; return ++reads; }, save(input: typeof args) { void input; writes++; return { caption: "x", count: 1 }; },
      spare() { throw new Error("must not run"); }, async [Symbol.asyncDispose]() {} };
  } });
  const { tools } = capturedFixtureTools({ palette: definition });
  const borrowed = tools.find(t => t.name === "palette_save")!;
  const probe: ConversationTool = { name: "probe", description: "Trusted synthetic probe", parameters: noArguments, resultSchema: { type: "boolean" },
    async execute(_args, ctx) {
      assert.deepEqual(Object.keys(Reflect.get(ctx.clients, "palette")), ["inspect"]);
      await assert.rejects(async () => borrowed.execute(args, ctx), code("INVALID_ARGUMENT"));
      return { status: "completed", result: true };
    } };
  const f = await conversationFixture(t, { agent: fixtureAgent(["palette"]), configureServices: () => ({ palette: definition }), tools: [probe] });
  model.reply = () => model.calls.length === 1 ? { status: "completed", output: [toolCall("probe", "probe", {}), toolCall("query", "query", {
    title: "Probe read scope", code: "const blocked = []; for (const key of ['save','spare']) { try { await palette[key]({}); } catch (e) { blocked.push(e.message.includes('does not exist')); } } return [...blocked, await palette.inspect({})];",
  })] } : answer();
  const { runId } = await send(f.runner, { text: "Inspect" });
  const view = await until(f.runner, runId, v => v.status === "idle");
  assert.deepEqual(view.messages.filter(isToolResult).map(m => m.result), [true, { value: [true, true, 1], output: [] }]);
  assert.equal(writes, 0);
});

for (const attack of ["no-approval", "wrong-operation", "wrong-owner", "wrong-adapter", "replacement", "replace-during-owner-check", "second", "closed"] as const)
  test(`managed write rejects ${attack} without another attempt`, async () => {
    let executions = 0;
    const receiver = { save(input: typeof args) { void input; assert.equal(this, receiver); executions++; return { caption: "ok", count: 1 }; }, async [Symbol.asyncDispose]() {} };
    const definition = defineService({ description: "Writer", operations: { save }, async createClient() { return receiver; } });
    const native = () => capturedFixtureTools({ palette: definition }).tools[0];
    const tool = native(), otherTool = native();
    const binding = agentBindingFor(tool)!, other = agentBindingFor(otherTool)!;
    assert.equal(binding.name, other.name); assert.notEqual(binding.owner, other.owner);
    const method = methodValue(receiver, "save"), ctx = {} as ConversationToolContext;
    const scope = new AgentInvocation(attack === "no-approval" ? undefined : binding, args, () => {}, async () => {
      if (attack === "replace-during-owner-check") receiver.save = () => { executions++; return { caption: "replacement", count: 1 }; };
    }, async () => {});
    scope.attach(ctx);
    scope.addTargets("palette", new Map([["save", { owner: attack === "wrong-owner" ? other.owner : binding.owner,
      authority: attack === "wrong-operation" ? { ...save } : binding.method.authority, method, receiver }]]));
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
  const f = await conversationFixture(t, { agent: fixtureAgent(["palette"]), configureServices: () => ({ palette: { description: "Malformed synthetic client", createClient: factory, operations: { save } } }) });
  model.reply = () => model.calls.length === 1 ? { status: "completed", output: [toolCall("native", "palette_save", args)] } : answer();
  const { runId } = await send(f.runner, { text: "Try malformed client" });
  await until(f.runner, runId, v => !!v.pendingApprovals?.length);
  await submitDecision(f.runner, runId, { callIds: ["native"], decision: "approve" });
  const view = await until(f.runner, runId, v => v.status === "idle");
  assert.equal(view.messages.filter(isToolResult)[0].status, "failed"); assert.equal(traps, 0);
  // Nonplain receivers are rejected before their disposer can be trusted.
  assert.equal(disposed, form === "inherited" ? 0 : 1);
});
