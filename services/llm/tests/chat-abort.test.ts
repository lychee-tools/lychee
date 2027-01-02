/** Cancellation arbitration, audit ordering and bounded waiting for uncooperative transports. */
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test } from "node:test";
import { ChatAuditError, type ChatResult } from "../index.ts";
import { PiClient, piRuntime } from "../pi/client.ts";
import { chatFixture, chatRequest, chatEvents, eventStream, openChat, mockChatHttp, textItem, type ChatResponseAudit } from "./fixtures/chat.ts";
import { fixtureToken, sse } from "./fixtures/http.ts";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import { LlmCallError } from "../errors.ts";
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const stopped = { status: "failed", error: { code: "TRANSPORT", message: "The model request failed; consult private diagnostics if available." } };

test("already-aborted calls validate locally, omit the signal from audit and never send", async t => {
  const controller = new AbortController(); controller.abort("PRIVATE ABORT REASON");
  const f = await chatFixture(t); assert.deepEqual(await f.client.chat({ ...chatRequest(), signal: controller.signal }), stopped);
  assert.equal(f.requests.length, 0); assert.equal(f.responses.length, 1); assert.equal(f.send.mock.callCount(), 0);
  assert.equal(JSON.stringify(f.responses).includes("PRIVATE ABORT"), false);
  const bad = await f.client.chat({ ...chatRequest(), input: [], signal: controller.signal });
  assert.ok(bad.status === "failed" && bad.error.code === "INVALID_REQUEST");
});

test("abort during beforeRequest awaits persistence, then cancels without initializing transport", async t => {
  const controller = new AbortController(); let release!: () => void;
  const f = await chatFixture(t, undefined, async ({ event }) => { if (event === "chat.request") { await (new Promise<void>(resolve => { release = resolve; })); return; } });
  const pending = f.client.chat({ ...chatRequest(), signal: controller.signal });
  controller.abort(new Error("private reason")); await flush(); assert.equal(f.responses.length, 0);
  release(); assert.deepEqual(await pending, stopped); assert.equal(f.send.mock.callCount(), 0);
  assert.equal(JSON.stringify(f.requests).includes("signal"), false); assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("a beforeRequest audit failure dominates cancellation, without response hook", async t => {
  const controller = new AbortController(); const cause = new Error("disk");
  const f = await chatFixture(t, undefined, async ({ event }) => { if (event === "chat.request") { controller.abort(); throw cause; } }, { expectAuditFailure: true });
  await assert.rejects(f.client.chat({ ...chatRequest(), signal: controller.signal }), error => error instanceof ChatAuditError && error.entry.event === "chat.request");
  assert.equal(f.responses.length, 0); assert.equal(f.send.mock.callCount(), 0);
  assert.deepEqual(f.scope.auditFailure, { source: "chat", cause });
  await f.client[Symbol.asyncDispose]();
  await assert.rejects(f.scope[Symbol.asyncDispose](), /Audit scope acknowledgement failed/);
});

test("in-flight cancellation bounds waiting, aborts transport and discards late results", async t => {
  const controller = new AbortController(); let late!: (value: ChatResult) => void;
  const f = await chatFixture(t); f.send.mock.mockImplementation(() => new Promise(resolve => { late = resolve; }));
  const pending = f.client.chat({ ...chatRequest(), signal: controller.signal }); await flush();
  assert.equal(f.send.mock.callCount(), 1); controller.abort("private"); assert.deepEqual(await pending, stopped);
  assert.equal(f.send.mock.calls[0].arguments[0].signal.aborted, true); assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  late({ status: "completed", output: [textItem("too late")] }); await flush(); assert.equal(f.responses.length, 1);
});

test("timeout is failed/TIMEOUT, with no external signal, and ignores late rejection", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] }); let reject!: (reason: unknown) => void;
  const f = await chatFixture(t); f.send.mock.mockImplementation(() => new Promise((_, no) => { reject = no; }));
  const pending = f.client.chat(chatRequest()); await flush(); t.mock.timers.tick(300_000);
  const result = await pending; assert.ok(result.status === "failed" && result.error.code === "TIMEOUT");
  assert.equal(f.send.mock.calls[0].arguments[0].signal.aborted, true);
  reject(new Error("late")); await flush(); assert.equal(f.responses.length, 1);
});

for (const first of ["cancelled", "timeout"] as const) test(`first established stop wins: ${first}`, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] }); const controller = new AbortController();
  const timeoutMs = 43;
  const f = await chatFixture(t, undefined, undefined, { timeoutMs });
  const transport = Promise.withResolvers<ChatResult>(); f.send.mock.mockImplementation(() => transport.promise);
  const pending = f.client.chat({ ...chatRequest(), signal: controller.signal }); await flush();
  assert.equal(f.requests[0].timeoutMs, timeoutMs);
  assert.equal(f.send.mock.calls[0].arguments[0].timeoutMs, timeoutMs);
  if (first === "cancelled") { controller.abort(); t.mock.timers.tick(timeoutMs); } else { t.mock.timers.tick(timeoutMs); controller.abort(); }
  const result = await pending; transport.resolve({ status: "completed", output: [textItem()] });
  if (first === "cancelled") assert(result.status === "failed" && result.error.code === "TRANSPORT" && f.responses[0].status === "cancelled"); else assert.ok(result.status === "failed" && result.error.code === "TIMEOUT");
});

test("completed result stays completed when abort occurs during response auditing", async t => {
  const controller = new AbortController();
  const f = await chatFixture(t, undefined, async ({ event }) => { if (event === "chat.response") { controller.abort(); await flush(); return; } });
  assert.equal((await f.client.chat({ ...chatRequest(), signal: controller.signal })).status, "completed");
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("shared signals intentionally cancel their calls; independent signal and deadline stay isolated", async t => {
  const shared = new AbortController(), independent = new AbortController(), f = await chatFixture(t);
  const complete: ((value: ChatResult) => void)[] = [];
  f.send.mock.mockImplementation(() => new Promise(resolve => { complete.push(resolve); }));
  const calls = [shared, shared, independent].map(controller => f.client.chat({ ...chatRequest(), signal: controller.signal }));
  await flush(); shared.abort(); assert.equal((await calls[0]).status, "failed"); assert.equal((await calls[1]).status, "failed");
  assert.equal(f.send.mock.calls[2].arguments[0].signal.aborted, false);
  complete[0]({ status: "completed", output: [textItem("late")] });
  complete[1]({ status: "completed", output: [textItem("late")] });
  complete[2]({ status: "completed", output: [textItem("independent")] }); assert.equal((await calls[2]).status, "completed");
  assert.equal(new Set(f.responses.map(record => record.callId)).size, 3);
});

test("synthetic abort events on a non-aborted native signal do not cancel", async t => {
  const controller = new AbortController(), f = await chatFixture(t); let complete!: (value: ChatResult) => void;
  f.send.mock.mockImplementation(() => new Promise(resolve => { complete = resolve; }));
  const pending = f.client.chat({ ...chatRequest(), signal: controller.signal }); await flush(); controller.signal.dispatchEvent(new Event("abort"));
  complete({ status: "completed", output: [textItem("done")] }); assert.equal((await pending).status, "completed");
});

test("unavailable or malformed partial observations cannot override established cancellation", async t => {
  for (const observations of [() => { throw new Error("private"); }, () => ({ tokenUsage: { inputTokens: -1, outputTokens: 0 } }),
    () => ({ diagnostics: "invalid" as never }), () => null as never]) {
    const controller = new AbortController();
    const transport = Promise.withResolvers<ChatResult>();
    const mock = t.mock.method(PiClient.prototype, "prepareResponse", () => ({ send: () => transport.promise, observations }));
    try {
      const client = await openChat(t);
      const pending = client.chat({ ...chatRequest(), signal: controller.signal }); await flush(); controller.abort();
      assert.deepEqual(await pending, stopped);
    } finally { transport.resolve({ status: "completed", output: [textItem()] }); mock.mock.restore(); }
  }
});

test("cancellation releases a stalled HTTP error reader as well as successful SSE readers", async t => {
  const controller = new AbortController(); let cancelled = 0, ready!: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  const httpFixture = await mockChatHttp(t, () => new Response(new ReadableStream({ start(stream) { stream.enqueue(new TextEncoder().encode("partial error")); ready(); },
    cancel() { cancelled++; } }), { status: 500 }));
  const pending = (await openChat(t, undefined, httpFixture.credentials)).chat({ ...chatRequest(), signal: controller.signal });
  await started; await flush(); controller.abort(); assert.deepEqual(await pending, stopped); await flush(); assert.equal(cancelled, 1);
});

for (const stage of ["initialization", "authentication"] as const) test(`cancelled ${stage} settles cleanup, never sends late and leaves the client reusable`, async t => {
  const model = getBuiltinModel("openai-codex", "gpt-6.1-terra")!;
  const controller = new AbortController(); let release!: () => void, loads = 0, auth = 0, sent = 0, authenticationSettled = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const runtime = { complete: async () => { throw new Error("Chat uses native transport"); }, checkAuth: async () => ({ type: "oauth" as const, source: "OAuth" }),
    getAuth: async () => { auth++; if (stage === "authentication") await gate; authenticationSettled = true; return { auth: { apiKey: fixtureToken } }; } };
  t.mock.method(piRuntime, "load", async () => { loads++; if (stage === "initialization") await gate; return { runtime, model }; });
  t.mock.method(globalThis, "fetch", async () => { sent++; return sse(...chatEvents()); });
  const client = await openChat(t);
  const pending = client.chat({ ...chatRequest(), signal: controller.signal }); await flush(); controller.abort();
  assert.deepEqual(await pending, stopped); assert.equal(sent, 0);
  release(); await flush(); assert.equal(sent, 0); assert.equal(authenticationSettled, stage === "authentication");
  assert.equal((await client.chat(chatRequest())).status, "completed"); assert.equal(sent, 1);
  assert.equal(loads, stage === "initialization" ? 2 : 1); assert.equal(auth, stage === "initialization" ? 1 : 2);
});

test("chat initialization/configuration failures stay audited and do not expose private causes", async t => {
  const model = getBuiltinModel("openai-codex", "gpt-6.1-terra")!, records: ChatResponseAudit[] = [];
  for (const load of [async () => { throw new LlmCallError("CONFIGURATION", "PRIVATE CONFIG"); },
    async () => ({ model, runtime: { complete: async () => { throw new Error("unexpected"); } } })]) {
    const loading = t.mock.method(piRuntime, "load", load);
    const client = await openChat(t, async ({ event, payload }) => { if (event === "chat.response") records.push(payload); });
    const response = await client.chat(chatRequest()); assert.ok(response.status === "failed" && response.error.code === "CONFIGURATION"); loading.mock.restore();
  }
  assert.equal(records.length, 2); assert.equal(JSON.stringify(records).includes("PRIVATE"), false);
});

test("native stream cancellation releases the reader and preserves confirmed usage without exposing output", async t => {
  const controller = new AbortController(); let cancelled = 0, observedTerminal!: () => void, first = true;
  const started = new Promise<void>(resolve => { observedTerminal = resolve; });
  const audits: ChatResponseAudit[] = [];
  const httpFixture = await mockChatHttp(t, () => {
    if (!first) return sse(...chatEvents()); first = false;
    return new Response(new ReadableStream({ start(stream) {
      stream.enqueue(new TextEncoder().encode(eventStream(chatEvents()))); observedTerminal();
    }, cancel() { cancelled++; } }));
  });
  const client = await openChat(t, async ({ event, payload }) => { if (event === "chat.response") audits.push(payload); }, httpFixture.credentials);
  const pending = client.chat({ ...chatRequest(), signal: controller.signal });
  await started; await flush(); controller.abort(); assert.deepEqual(await pending, stopped);
  assert.equal(cancelled, 1); assert.equal(audits.length, 1); assert.equal(audits[0].tokenUsage?.inputTokens, 17);
  assert.equal((await client.chat(chatRequest())).status, "completed", "the cached real SDK credential runtime is reusable after cancellation");
  assert.equal(audits.length, 2);
});
