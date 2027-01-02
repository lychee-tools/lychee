import { emptyCredentials } from "./fixtures/credentials.ts";
/** Chat Service accepts safe native JSON and never archives a copy of it. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { ChatAuditError, createChatService, type ChatRequest } from "../index.ts";
import { chatToolsSha256 } from "../chat/tool-digest.ts";
import { requestJsonLimits } from "../limits.ts";
import { chatFixture, chatRequest, sumTool } from "./fixtures/chat.ts";

for (const [label, invalid] of Object.entries({
  empty: {}, missingTools: { instructions: "policy", input: chatRequest().input },
  emptyInput: { ...chatRequest(), input: [] }, blankInstructions: { ...chatRequest(), instructions: " " },
  malformedUnicode: { ...chatRequest(), instructions: "\ud800" }, extra: { ...chatRequest(), model: "synthetic" },
  nullTools: { ...chatRequest(), tools: null }, duplicateTool: { ...chatRequest(), tools: [sumTool, sumTool] },
  malformedStrictHint: { ...chatRequest(), tools: [{ ...sumTool, strict: "false" }] }, badSignal: { ...chatRequest(), signal: {} },
})) test(`chat rejects invalid native request: ${label}`, async t => {
  const f = await chatFixture(t), result = await f.client.chat(invalid as ChatRequest);
  assert(result.status === "failed" && result.error.code === "INVALID_REQUEST");
  assert.equal(f.prepare.mock.callCount(), 0); assert.equal(f.send.mock.callCount(), 0);
  assert.equal(f.requests.length, 0); assert.equal(f.responses.length, 1);
});

test("capture and both audit callbacks cannot mutate the native input, declarations or identity", async t => {
  const input = [{ role: "user" as const, content: "private input" }], request = { ...chatRequest(), input, tools: [structuredClone(sumTool)] };
  const gate = Promise.withResolvers<void>();
  const f = await chatFixture(t, undefined, async entry => {
    if (entry.event === "chat.request") { entry.payload.callId = "mutated request audit"; await gate.promise; }
    else entry.payload.callId = "mutated response audit";
  });
  const expectedTools = structuredClone(request.tools);
  const pending = f.client.chat(request);
  request.instructions = "mutated instructions"; input[0].content = "mutated input"; request.tools[0].description = "mutated description";
  gate.resolve();
  const response = await pending;
  assert(response.status === "completed" && response.output.length === 1);
  const body = f.prepare.mock.calls[0].arguments[0]; assert(body);
  assert.equal(body.instructions, "Synthetic policy");
  assert.deepEqual(structuredClone(body.input), [{ role: "user", content: "private input" }]);
  assert.deepEqual(structuredClone(body.tools), expectedTools);
  assert.equal(f.requests[0].instructionsSha256, createHash("sha256").update("Synthetic policy").digest("hex"));
  assert.equal(f.requests[0].toolsSha256, chatToolsSha256(expectedTools));
  assert.equal(f.requests[0].callId, f.responses[0].callId);
  assert.deepEqual(Object.keys(f.requests[0]).sort(), ["callId", "instructionsSha256", "model", "provider", "timeoutMs", "toolsSha256"]);
  assert.deepEqual(Object.keys(f.responses[0]).sort(), ["callId", "elapsedMs", "status"]);
  assert.doesNotMatch(JSON.stringify([...f.requests, ...f.responses]), /private input|Synthetic policy|mutated|output/);
});

test("capture neither invokes accessors/Proxies/toJSON nor accepts cyclic or malformed input", async t => {
  let invoked = 0;
  const trap = () => { invoked++; throw new Error("not allowed"); };
  const nested = Object.defineProperty({}, "content", { get: trap, enumerable: true });
  const cyclic: unknown[] = []; cyclic.push(cyclic);
  const toolGetter = Object.defineProperty([sumTool], "0", { get: trap, enumerable: true });
  const f = await chatFixture(t);
  for (const invalid of [new Proxy(chatRequest(), { ownKeys: trap, getPrototypeOf: trap }), { ...chatRequest(), input: [nested] },
    { ...chatRequest(), input: cyclic }, { ...chatRequest(), input: [{ role: "user", content: Infinity }] },
    { ...chatRequest(), tools: [{ ...sumTool, parameters: new Proxy(sumTool.parameters, { ownKeys: trap }) }] },
    { ...chatRequest(), tools: new Proxy([sumTool], { ownKeys: trap, get: trap }) }, { ...chatRequest(), tools: toolGetter },
    { ...chatRequest(), tools: Array(1) }, { ...chatRequest(), tools: Object.assign([sumTool], { extra: sumTool }) },
    { ...chatRequest(), input: [{ toJSON: trap }] }, Object.defineProperty(chatRequest(), "signal", { get: trap, enumerable: true })]) {
    const response = await f.client.chat(invalid as ChatRequest);
    assert(response.status === "failed" && response.error.code === "INVALID_REQUEST");
  }
  assert.equal(f.prepare.mock.callCount(), 0); assert.equal(f.send.mock.callCount(), 0); assert.equal(f.requests.length, 0);
  const signal = new AbortController().signal;
  Object.defineProperty(signal, "aborted", { get: trap });
  assert.equal((await f.client.chat({ ...chatRequest(), signal })).status, "completed");
  assert.equal(invoked, 0);
});

test("depth, node and UTF-8 byte budget fail before transport or request audit", async t => {
  const depth = Array.from({ length: requestJsonLimits.standard.depth + 1 }).reduce<unknown>(value => [value], null);
  const oversized = [depth, Array(requestJsonLimits.standard.nodes + 1).fill(null), { role: "user", content: "界".repeat(Math.ceil(requestJsonLimits.standard.bytes / 3)) }];
  const f = await chatFixture(t);
  for (const value of oversized) {
    const response = await f.client.chat({ ...chatRequest(), input: [value] } as ChatRequest);
    assert(response.status === "failed" && response.error.code === "INVALID_REQUEST");
  }
  assert.equal(f.send.mock.callCount(), 0); assert.equal(f.requests.length, 0);
});

for (const event of ["chat.request", "chat.response"] as const) test(`audit acknowledgement at ${event} gates execution/return and preserves isolated recovery evidence`, async t => {
  const cause = new Error("private fsync error");
  const f = await chatFixture(t, undefined, async entry => {
    if (entry.event === event) { entry.payload.callId = "corrupted"; throw cause; }
  }, { expectAuditFailure: true });
  await assert.rejects(f.client.chat(chatRequest()), error => {
    assert(error instanceof ChatAuditError);
    assert.equal(error.cause, cause); assert.equal(error.entry.event, event); assert.notEqual(error.entry.payload.callId, "corrupted");
    assert.doesNotMatch(JSON.stringify(error.entry), /Synthetic question|Synthetic policy/); return true;
  });
  assert.equal(f.send.mock.callCount(), event === "chat.request" ? 0 : 1);
  assert.equal(f.responses.length, event === "chat.request" ? 0 : 1);
  assert.deepEqual(f.scope.auditFailure, { source: "chat", cause });
  await f.client[Symbol.asyncDispose]();
  await assert.rejects(f.scope[Symbol.asyncDispose](), /Audit scope acknowledgement failed/);
});

test("provider/private error strings are replaced by controlled public errors, including the response audit", async t => {
  const f = await chatFixture(t, { status: "failed", error: { code: "RATE_LIMIT", message: "private provider data" }, tokenUsage: { inputTokens: 2, outputTokens: 1 } });
  const reply = await f.client.chat(chatRequest());
  assert(reply.status === "failed" && reply.error.code === "RATE_LIMIT");
  assert.doesNotMatch(JSON.stringify([reply, ...f.responses]), /private provider data/);
  assert.deepEqual(Object.keys(f.responses[0]).sort(), ["callId", "elapsedMs", "error", "status", "tokenUsage"]);
  assert.deepEqual(f.responses[0].tokenUsage, { inputTokens: 2, outputTokens: 1 });
});

test("only fixed service construction and one request argument are admitted", async t => {
  assert.throws(() => Reflect.apply(createChatService, undefined, [{ model: "other" }]), TypeError);
  await assert.rejects(createChatService({ credentials: emptyCredentials(), model: { id: "gpt-6.1-terra", thinking: "high" }, timeoutMs: 300_000 }).clientFactory({} as never), TypeError);
  let invoked = 0;
  const proxy = new Proxy(() => {}, { apply() { invoked++; } });
  await assert.rejects(createChatService({ credentials: emptyCredentials(), model: { id: "gpt-6.1-terra", thinking: "high" }, timeoutMs: 300_000 }).clientFactory(proxy as never), TypeError);
  assert.equal(invoked, 0);
  const f = await chatFixture(t);
  const reply = await Reflect.apply(f.client.chat, f.client, [chatRequest(), {}]);
  assert(reply.status === "failed" && reply.error.code === "INVALID_REQUEST");
  assert.equal(f.send.mock.callCount(), 0);
});
