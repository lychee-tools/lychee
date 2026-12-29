import { createAuditScope, createClient } from "@lychee-tools/contract";
import { emptyCredentials } from "./fixtures/credentials.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { createChatService, createLlmService } from "../index.ts";
import { sse } from "./fixtures/http.ts";
import { chatEvents, chatFixture, chatRequest, mockChatHttp, openChat, textItem } from "./fixtures/chat.ts";
import { mockPiClient } from "./fixtures/pi.ts";
import { piRuntime } from "../pi/client.ts";

for (const phase of ["beforeRequest", "afterResponse"] as const) test(`LLM dispose drains ${phase} and refuses new calls`, async t => {
  const entered = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
  const { client } = await chatFixture(t, undefined, async ({ event }) => { if (event === (phase === "beforeRequest" ? "chat.request" : "chat.response")) { entered.resolve(); await gate.promise; return; } });
  const operation = client.chat(chatRequest()); await entered.promise;
  const closing = client[Symbol.asyncDispose](); assert.equal(client[Symbol.asyncDispose](), closing);
  let done = false; void closing.then(() => { done = true; });
  await assert.rejects(client.chat(chatRequest()), /Service client is closed/); assert.equal(done, false);
  gate.resolve(); assert.equal((await operation).status, "completed"); await closing;
});
test("LLM dispose drains a real owned transport after chat cancellation without duplicate audit or late inference", async t => {
  const entered = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>(); let responses = 0;
  const httpFixture = await mockChatHttp(t, async () => { entered.resolve(); await gate.promise; return sse(...chatEvents()); });
  const client = await openChat(t, async ({ event }) => { if (event === "chat.response") { responses++; } }, httpFixture.credentials), controller = new AbortController();
  const operation = client.chat({ ...chatRequest(), signal: controller.signal });
  await entered.promise; controller.abort(); const reply = await operation;
  assert(reply.status === "failed" && reply.error.code === "TRANSPORT");
  const closing = client[Symbol.asyncDispose](); let done = false; void closing.then(() => { done = true; });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(done, false);
  gate.resolve(); await closing; assert.equal(responses, 1);
});
test("LLM dispose waits for structured transport after its public deadline and audits only once", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const entered = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>(); let responses = 0;
  const client = mockPiClient({ prepare() { return { record: { parameters: {} }, async send() {
    entered.resolve(); await gate.promise; return { status: "completed", output: {} };
  } }; } }, { audit: async ({ event }) => { if (event === "llm.response") { responses++; } } });
  const operation = client.generate({ instructions: "fixture", input: "fixture", outputSchema: { type: "object", properties: {}, additionalProperties: false } });
  await entered.promise; t.mock.timers.tick(300_000);
  const result = await operation; assert.ok(result.status === "failed" && result.error.code === "TIMEOUT");
  const closing = client[Symbol.asyncDispose](); let done = false; void closing.then(() => { done = true; });
  await Promise.resolve(); assert.equal(done, false);
  gate.resolve(); await closing; assert.equal(responses, 1);
});
for (const kind of ["generate", "search"] as const) test(`LLM reentrant dispose waits for ${kind} without deferring synchronous capture`, async () => {
  const gate = Promise.withResolvers<void>(); let closing: Promise<void> | undefined, disposed = false, hooks = 0, sends = 0, responses = 0;
  const client = mockPiClient({
    prepare() { return { record: { parameters: {} }, async send() { sends++; return { status: "completed", output: { value: 1 }, sources: [] }; } }; },
  }, { audit: async ({ event }) => {
    if (event === "llm.request") {
      hooks++;
      closing = client[Symbol.asyncDispose]();
      void closing.then(() => { disposed = true; });
      {
        await (gate.promise);
        return;
      }
    }
    if (event === "llm.response") {
      responses++;
    }
  } });
  const outputSchema = { type: "object" as const, properties: { value: { type: "number" as const } }, required: ["value"], additionalProperties: false };
  const operation = kind === "generate"
    ? client.generate({ instructions: "fixture", input: "fixture", outputSchema }) : client.search({ query: "fixture", outputSchema });
  assert.equal(hooks, 1); assert.equal(closing, client[Symbol.asyncDispose]());
  try { await new Promise(resolve => setImmediate(resolve)); assert.equal(disposed, false); assert.equal(sends, 0); }
  finally { gate.resolve(); }
  assert.equal((await operation).status, "completed"); await closing;
  assert.equal(sends, 1); assert.equal(responses, 1); assert.equal(client[Symbol.asyncDispose](), closing);
});
for (const cleanupFails of [false, true]) test(`LLM owns a reentrant background start and its cleanup result (failure=${cleanupFails})`, async t => {
  const httpFixture = await mockChatHttp(t, () => sse(...chatEvents()));
  const load = piRuntime.load;
  let observe: NonNullable<Parameters<typeof load>[2]> | undefined;
  t.mock.method(piRuntime, "load", (...args: Parameters<typeof load>) => { observe = args[2]; return load(...args); });
  await using scope = createAuditScope({ record: async () => {} });
  const service = createChatService({ credentials: httpFixture.credentials, model: { id: "gpt-6.1-terra", thinking: "high" }, timeoutMs: 300_000 });
  const client = await createClient({ service, scope, source: "chat" });
  assert.equal((await client.chat(chatRequest())).status, "completed"); assert.ok(observe);
  const gate = Promise.withResolvers<void>(); let closing: Promise<void> | undefined, disposed = false;
  const work = observe(() => {
    closing = client[Symbol.asyncDispose](); void closing.then(() => { disposed = true; }, () => { disposed = true; });
    return gate.promise;
  }, true);
  assert.equal(work, gate.promise, "tracking returns the original owned promise");
  const outcome = work.then(() => undefined, error => error);
  assert.equal(closing, client[Symbol.asyncDispose]());
  const closed = closing!.then(() => undefined, error => error);
  try { await new Promise(resolve => setImmediate(resolve)); assert.equal(disposed, false); }
  finally { if (cleanupFails) gate.reject(new Error("fixture background cleanup")); else gate.resolve(); }
  const error = await outcome, cleanup = await closed;
  if (cleanupFails) { assert.ok(cleanup instanceof AggregateError); assert.equal(cleanup.errors[0], error); }
  else assert.equal(cleanup, undefined);
  assert.equal(client[Symbol.asyncDispose](), closing);
});
test("LLM disposal distinguishes business rejection from a caught audit failure", async () => {
  const service = createLlmService({ credentials: emptyCredentials(), model: { id: "gpt-6-luna", thinking: "medium" }, timeoutMs: 300_000 });
  await using healthy = createAuditScope({ record: async () => {} });
  await using ordinary = await createClient({ service, scope: healthy, source: "ordinary" });
  assert.equal((await ordinary.generate({} as never)).status, "failed");
  assert.equal(healthy.auditFailure, undefined);
  const cause = new Error("fixture audit");
  const faulty = createAuditScope({ async record(_source, { event }) { if (event === "llm.response") throw cause; } });
  await using broken = await createClient({ service, scope: faulty, source: "broken" });
  await assert.rejects(broken.generate({} as never), { name: "LlmAuditError", phase: "afterResponse", cause });
  assert.deepEqual(faulty.auditFailure, { source: "broken", cause });
  await broken[Symbol.asyncDispose]();
  await assert.rejects(faulty[Symbol.asyncDispose](), /Audit scope acknowledgement failed/);
});

test("Chat synchronous capture and reentrant disposal own audit and transport until both drain", async t => {
  const gate = Promise.withResolvers<void>(); let closing: Promise<void> | undefined, disposed = false, presented = 0;
  const f = await chatFixture(t, { status: "completed", output: [textItem()] }, async ({ event }) => {
    if (event !== "chat.request") return;
    presented++;
    closing = f.client[Symbol.asyncDispose]();
    void closing.then(() => { disposed = true; });
    await gate.promise;
  });
  const operation = f.client.chat(chatRequest());
  assert.equal(presented, 1); assert.equal(closing, f.client[Symbol.asyncDispose]());
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(disposed, false); assert.equal(f.send.mock.callCount(), 0);
  } finally { gate.resolve(); }
  assert.equal((await operation).status, "completed"); await closing;
  assert.equal(f.responses.length, 1); assert.equal(f.send.mock.callCount(), 1);
});
