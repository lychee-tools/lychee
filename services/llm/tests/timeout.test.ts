import { createClient } from "@lychee-tools/contract";
import { testAuditScope } from "./fixtures/audit-scope.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { createChatService, createLlmService, type JsonSchema, type LlmAuditEntry, type LlmChatAuditEntry } from "../index.ts";
import { chatRequest } from "./fixtures/chat.ts";
import { emptyCredentials } from "./fixtures/credentials.ts";
import { mockLlmHttp } from "./fixtures/http.ts";

const model = { id: "gpt-6-luna", thinking: "medium" } as const;

test("both factories require an own data timeout within Node's timer range, without IO", t => {
  const credentials = emptyCredentials();
  const read = t.mock.method(credentials, "read", async () => assert.fail("Must not read credentials"));
  const fetch = t.mock.method(globalThis, "fetch", async () => assert.fail("Must not send HTTP"));
  const base = { credentials, model };
  for (const createService of [createLlmService, createChatService]) {
    const invalid = (options: unknown) => assert.throws(() => Reflect.apply(createService, undefined, [options]), {
      code: "CONFIGURATION", message: /timeoutMs must be a positive safe integer no greater than 2147483647/,
    });
    invalid(base);
    for (const timeoutMs of [undefined, null, false, "20", BigInt(1), -1, 0, -0, 0.5, NaN, Infinity, 2_147_483_648, Number.MAX_SAFE_INTEGER + 1]) {
      invalid({ ...base, timeoutMs });
    }
    invalid({ ...base, get timeoutMs() { return assert.fail("Must not invoke getter"); } });
    invalid(Object.defineProperty({ ...base }, "timeoutMs", { value: 1 }));
    for (const timeoutMs of [1, 2_147_483_647]) assert.doesNotThrow(() => createService({ ...base, timeoutMs }));
  }
  assert.equal(read.mock.callCount(), 0);
  assert.equal(fetch.mock.callCount(), 0);
});

const flush = () => new Promise<void>(resolve => setImmediate(resolve));
const outputSchema: JsonSchema = { type: "object", properties: {}, required: [], additionalProperties: false };
for (const operation of ["generate", "search", "chat"] as const) test(`${operation} applies the captured deadline through response reading, outside both audits`, { timeout: 15_000 }, async t => {
  const timeoutMs = 57;
  const before = Promise.withResolvers<void>(), after = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>(), responseAudit = Promise.withResolvers<void>();
  let body: ReadableStreamDefaultController<Uint8Array> | undefined, cancelled = false;
  const wire = await mockLlmHttp(t, () => new Response(new ReadableStream<Uint8Array>({
    start(controller) { body = controller; },
    pull() { started.resolve(); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } }));
  const options = { credentials: wire.credentials, model, timeoutMs };
  const chatService = createChatService(options), llmService = createLlmService(options);
  options.timeoutMs = 1;
  const events: (LlmAuditEntry | LlmChatAuditEntry)[] = [];
  await using scope = testAuditScope<LlmAuditEntry | LlmChatAuditEntry>(async entry => {
    events.push(entry);
    if (entry.event === "llm.request" || entry.event === "chat.request") await before.promise;
    else { responseAudit.resolve(); await after.promise; }
  });
  await using client = operation === "chat" ? await createClient({ service: chatService, scope, source: "chat" })
    : await createClient({ service: llmService, scope, source: "llm" });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const call = "chat" in client ? client.chat(chatRequest()) : operation === "generate"
    ? client.generate({ instructions: "Return JSON.", input: "Synthetic", outputSchema })
    : client.search({ query: "Synthetic", outputSchema });
  let settled = false;
  void call.then(() => { settled = true; }, () => { settled = true; });
  try {
    await flush();
    const request = events[0];
    assert.ok(request?.event === "llm.request" || request?.event === "chat.request");
    assert.equal(request.payload.timeoutMs, timeoutMs);
    t.mock.timers.tick(timeoutMs * 2);
    assert.equal(wire.calls, 0);
    before.resolve();
    await started.promise; // Response headers arrived and the transport is waiting for the body.
    t.mock.timers.tick(timeoutMs - 1);
    await flush();
    assert.equal(events.length, 1);
    t.mock.timers.tick(1);
    await responseAudit.promise;
    t.mock.timers.tick(timeoutMs * 2);
    await flush();
    assert.equal(settled, false, "must wait for response audit acknowledgement");
    after.resolve();
    const result = await call;
    assert.ok(result.status === "failed" && result.error.code === "TIMEOUT", JSON.stringify(result));
    assert.equal(wire.calls, 1);
    assert.equal(events.length, 2);
  } finally {
    before.resolve(); after.resolve();
    if (!cancelled) body?.close();
  }
});
