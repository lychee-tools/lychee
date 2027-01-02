import assert from "node:assert/strict";
import test from "node:test";
import { createAuditScope, createClient, type AuditEntry } from "@lychee-tools/contract";
import { ChatAuditError, createChatService, createLlmService, LlmAuditError } from "../index.ts";
import { PiClient } from "../pi/client.ts";
import { chatEvents, chatRequest, eventStream, textItem } from "./fixtures/chat.ts";
import { emptyCredentials } from "./fixtures/credentials.ts";
import { mockLlmHttp } from "./fixtures/http.ts";

const timeoutMs = 300_000;
const request = { instructions: "Return JSON.", input: "Synthetic material", outputSchema: {
  type: "object", properties: {}, additionalProperties: false,
} } as const;
const llm = (credentials = emptyCredentials()) => createLlmService({ credentials, model: { id: "gpt-6-luna", thinking: "medium" }, timeoutMs });
const chat = (credentials = emptyCredentials()) => createChatService({ credentials, model: { id: "gpt-6.1-terra", thinking: "high" }, timeoutMs });
const scopeFault = /Audit scope acknowledgement failed/;

for (const phase of ["beforeRequest", "afterResponse"] as const) test(`a scoped LLM ${phase} fault stops a Chat sibling at its ACK gate`, { timeout: 10_000 }, async t => {
  const send = t.mock.fn(async () => ({ status: "completed" as const, output: {} }));
  const prepare = t.mock.method(PiClient.prototype, "prepare", () => ({ record: { parameters: {} }, send }));
  const chatSend = t.mock.fn(async () => ({ status: "completed" as const, output: [textItem()] }));
  const chatPrepare = t.mock.method(PiClient.prototype, "prepareResponse", () => ({ send: chatSend, observations: () => ({}) }));
  const entered = Promise.withResolvers<void>(), ack = Promise.withResolvers<void>();
  const cause = new Error("private recorder failure");
  const recorded: [string, AuditEntry][] = [];
  const scope = createAuditScope({
    record(source, entry) {
      recorded.push([source, entry]);
      if (entry.event === "chat.request") { entered.resolve(); return ack.promise; }
      if (entry.event === (phase === "beforeRequest" ? "llm.request" : "llm.response")) throw cause;
      return Promise.resolve();
    },
  });
  await using chats = await createClient({ service: chat(), scope, source: "primary" });
  await using models = await createClient({ service: llm(), scope, source: "aux" });
  const caller = new AbortController();
  const pending = chats.chat({ ...chatRequest(), signal: caller.signal });
  const rejected = assert.rejects(pending, scopeFault);
  try {
    await entered.promise;
    await assert.rejects(models.generate(request), error => {
      assert(error instanceof LlmAuditError);
      assert.equal(error.phase, phase);
      assert.equal(error.cause, cause);
      if ("response" in error.record) assert.deepEqual(error.record.response, { status: "completed", output: {} });
      return true;
    });
    assert.deepEqual(scope.auditFailure, { source: "aux", cause });
    await assert.rejects(chats.chat(chatRequest()), scopeFault);
    await assert.rejects(models.generate(request), scopeFault);
    await assert.rejects(createClient({ service: llm(), scope, source: "late" }), scopeFault);
  } finally { ack.resolve(); }
  await rejected;
  assert.equal(caller.signal.aborted, false);
  // Preparation may already have happened for an admitted call; no new transport can start after its ACK.
  assert.equal(prepare.mock.callCount(), 1);
  assert.equal(send.mock.callCount(), phase === "beforeRequest" ? 0 : 1);
  assert.equal(chatPrepare.mock.callCount(), 1);
  assert.equal(chatSend.mock.callCount(), 0);
  assert.deepEqual(recorded.map(([source, entry]) => `${source}:${entry.event}`), [
    "primary:chat.request", "aux:llm.request", ...(phase === "afterResponse" ? ["aux:llm.response"] : []), "primary:chat.response",
  ]);
  const [, response] = recorded.at(-1)!;
  assert.equal(response.payload?.status, "failed");
  assert.deepEqual(response.payload?.error, { code: "TRANSPORT", message: "The model request failed; consult private diagnostics if available." });
  assert.doesNotMatch(JSON.stringify(response), /private recorder failure|Synthetic question/);
  await models[Symbol.asyncDispose](); await chats[Symbol.asyncDispose]();
  await assert.rejects(scope[Symbol.asyncDispose](), scopeFault);

  await using healthy = createAuditScope({ record: async () => {} });
  await using unrelated = await createClient({ service: llm(), scope: healthy, source: "aux" });
  assert.deepEqual(await unrelated.generate(request), { status: "completed", output: {} });
  assert.equal(healthy.auditFailure, undefined);
});

test("an ACK fault cooperatively stops native Chat transport without discarding observed usage or cancelling the caller", { timeout: 10_000 }, async t => {
  const reading = Promise.withResolvers<void>(); let releases = 0, pulls = 0;
  const wire = await mockLlmHttp(t, () => new Response(new ReadableStream({
    pull(stream) {
      if (++pulls === 1) stream.enqueue(new TextEncoder().encode(eventStream(chatEvents([textItem("private output")]))));
      else reading.resolve(); // The parser has consumed the terminal event and is waiting for EOF.
    },
    cancel() { releases++; },
  }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } }), ["gpt-6.1-terra"]);
  const cause = new Error("private disk fault");
  const records: [string, AuditEntry][] = [];
  const scope = createAuditScope({ async record(source, entry) {
    if (source === "aux") throw cause;
    records.push([source, entry]);
  } });
  await using primary = await createClient({ service: chat(wire.credentials), scope, source: "primary" });
  await using auxiliary = await createClient({ service: llm(), scope, source: "aux" });
  const caller = new AbortController();
  const work = assert.rejects(primary.chat({ ...chatRequest(), signal: caller.signal }), scopeFault);
  await reading.promise;
  await assert.rejects(auxiliary.generate(request), { name: "LlmAuditError", phase: "beforeRequest", cause });
  await work;
  assert.equal(caller.signal.aborted, false);
  assert.deepEqual(scope.auditFailure, { source: "aux", cause });
  assert.equal(wire.calls, 1);
  assert.equal(releases, 1);
  assert.deepEqual(records.map(([source, entry]) => [source, entry.event]), [["primary", "chat.request"], ["primary", "chat.response"]]);
  const response = records[1][1].payload;
  assert.equal(response?.status, "failed");
  assert.deepEqual(response?.error, { code: "TRANSPORT", message: "The model request failed; consult private diagnostics if available." });
  assert.deepEqual(response?.tokenUsage, { inputTokens: 17, outputTokens: 9, cacheReadTokens: 3, reasoningTokens: 4 });
  assert.doesNotMatch(JSON.stringify(records), /private output|private disk fault|Synthetic question/);
  await auxiliary[Symbol.asyncDispose](); await primary[Symbol.asyncDispose]();
  await assert.rejects(scope[Symbol.asyncDispose](), scopeFault);
});

for (const [phase, wiring, first] of [
  ["request ACK", "shared", "audit"],
  ["request ACK", "forwarded", "audit"],
  ["in flight", "shared", "audit"],
  ["in flight", "forwarded", "audit"],
  ["request ACK", "forwarded", "cancelled"],
  ["in flight", "forwarded", "cancelled"],
  ["in flight", "forwarded", "timeout"],
] as const) test(`Chat ${phase} with a ${wiring} signal preserves ${first} as the first stop`, { timeout: 10_000 }, async t => {
  if (first === "timeout") t.mock.timers.enable({ apis: ["setTimeout"] });
  const ready = Promise.withResolvers<void>(), ack = Promise.withResolvers<void>();
  const inFlight = phase === "in flight";
  let pulls = 0, releases = 0;
  const wire = await mockLlmHttp(t, () => new Response(new ReadableStream({
    pull(stream) {
      if (++pulls === 1) stream.enqueue(new TextEncoder().encode(eventStream(chatEvents([textItem("private output")]))));
      else ready.resolve(); // The parser has observed usage and is waiting for EOF.
    },
    cancel() { releases++; },
  }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } }), ["gpt-6.1-terra"]);
  const cause = new Error("private sink rejection"), records: AuditEntry[] = [];
  const scope = createAuditScope({ record(source, entry) {
    if (source === "sibling") throw cause;
    records.push(entry);
    if (!inFlight && entry.event === "chat.request") { ready.resolve(); return ack.promise; }
    return Promise.resolve();
  } });
  const sibling = scope.createAudit("sibling"), caller = new AbortController();
  if (wiring === "forwarded") sibling.signal.addEventListener("abort", () => caller.abort(), { once: true });
  const signal = wiring === "shared" ? sibling.signal : caller.signal;
  const primary = await createClient({ service: chat(wire.credentials), scope, source: "primary" });
  try {
    const work = assert.rejects(primary.chat({ ...chatRequest(), signal }), scopeFault);
    try {
      await ready.promise;
      if (first === "cancelled") caller.abort("private caller reason");
      if (first === "timeout") t.mock.timers.tick(timeoutMs);
      await assert.rejects(sibling({ event: "test.failure" }), error => error === cause);
    } finally { ack.resolve(); }
    await work;
    assert.deepEqual(scope.auditFailure, { source: "sibling", cause });
    assert.equal(wire.calls, inFlight ? 1 : 0);
    assert.equal(releases, inFlight ? 1 : 0);
    assert.deepEqual(records.map(entry => entry.event), ["chat.request", "chat.response"]);
    const response = records[1].payload;
    assert.equal(response?.callId, records[0].payload?.callId);
    assert.equal(response?.status, first === "cancelled" ? "cancelled" : "failed");
    if (first === "cancelled") assert.equal(response?.error, undefined);
    else assert.deepEqual(response?.error, first === "timeout"
      ? { code: "TIMEOUT", message: "The model request exceeded its deadline." }
      : { code: "TRANSPORT", message: "The model request failed; consult private diagnostics if available." });
    assert.deepEqual(response?.tokenUsage, inFlight ? { inputTokens: 17, outputTokens: 9, cacheReadTokens: 3, reasoningTokens: 4 } : undefined);
    assert.doesNotMatch(JSON.stringify(records), /private output|private sink rejection|private caller reason/);
  } finally {
    await primary[Symbol.asyncDispose]();
    await assert.rejects(scope[Symbol.asyncDispose](), scopeFault);
  }
});

test("a scoped Chat failure stops native search without losing its partial search count or reporting a timeout", { timeout: 10_000 }, async t => {
  const reading = Promise.withResolvers<void>(); let releases = 0, pulls = 0;
  const wire = await mockLlmHttp(t, () => new Response(new ReadableStream({
    pull(stream) {
      if (++pulls === 1) stream.enqueue(new TextEncoder().encode(eventStream([
        { type: "response.output_item.done", item: { type: "web_search_call", id: "ws_one", status: "completed", action: { type: "search", query: "synthetic" } } },
      ])));
      else reading.resolve();
    },
    cancel() { releases++; },
  }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } }));
  const cause = new Error("private sink rejection"), records: AuditEntry[] = [];
  const scope = createAuditScope({ async record(source, entry) {
    if (source === "primary") throw cause;
    records.push(entry);
  } });
  await using model = await createClient({ service: chat(), scope, source: "primary" });
  await using auxiliary = await createClient({ service: llm(wire.credentials), scope, source: "aux" });
  const work = assert.rejects(auxiliary.search({ query: "synthetic", outputSchema: request.outputSchema }), scopeFault);
  await reading.promise;
  await assert.rejects(model.chat(chatRequest()), error => error instanceof ChatAuditError && error.entry.event === "chat.request" && error.cause === cause);
  await work;
  assert.deepEqual(scope.auditFailure, { source: "primary", cause });
  assert.equal(wire.calls, 1);
  assert.equal(releases, 1);
  assert.deepEqual(records.map(entry => entry.event), ["llm.request", "llm.response"]);
  const response = records[1].payload;
  assert.deepEqual(response?.response, { status: "failed", error: { code: "TRANSPORT", message: "The model request failed; consult private diagnostics if available." } });
  assert.deepEqual((response?.metadata as Record<string, unknown>).webSearchUsage, { searchCalls: 1, complete: false });
  assert.doesNotMatch(JSON.stringify(records), /private sink rejection|TIMEOUT/);
  await auxiliary[Symbol.asyncDispose](); await model[Symbol.asyncDispose]();
  await assert.rejects(scope[Symbol.asyncDispose](), scopeFault);
});

test("a fault during Chat response acknowledgement preserves its completed evidence but cannot return clean success", { timeout: 10_000 }, async t => {
  const send = t.mock.fn(async () => ({ status: "completed" as const, output: [textItem()] }));
  t.mock.method(PiClient.prototype, "prepareResponse", () => ({ send, observations: () => ({}) }));
  const entered = Promise.withResolvers<void>(), ack = Promise.withResolvers<void>();
  const records: AuditEntry[] = [], cause = new Error("sibling failed");
  const scope = createAuditScope({ async record(source, entry) {
    if (source === "failing") throw cause;
    records.push(entry);
    if (entry.event === "chat.response") { entered.resolve(); await ack.promise; }
  } });
  const service = chat();
  await using primary = await createClient({ service, scope, source: "primary" });
  await using sibling = await createClient({ service, scope, source: "failing" });
  const operation = assert.rejects(primary.chat(chatRequest()), scopeFault);
  try {
    await entered.promise;
    await assert.rejects(sibling.chat(chatRequest()), error => error instanceof ChatAuditError && error.entry.event === "chat.request" && error.cause === cause);
  } finally { ack.resolve(); }
  await operation;
  assert.deepEqual(scope.auditFailure, { source: "failing", cause });
  assert.equal(send.mock.callCount(), 1);
  assert.deepEqual(records.map(entry => entry.event), ["chat.request", "chat.response"]);
  assert.equal(records[1].payload?.status, "completed");
  await sibling[Symbol.asyncDispose](); await primary[Symbol.asyncDispose]();
  await assert.rejects(scope[Symbol.asyncDispose](), scopeFault);
});
