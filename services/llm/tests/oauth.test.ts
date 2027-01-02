import { createClient } from "@lychee-tools/contract";
import type { LlmAuditEntry } from "../index.ts";
import { testAuditScope } from "./fixtures/audit-scope.ts";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createLlmService } from "../index.ts";
import type { JsonSchema, LlmResponseRecord } from "../index.ts";
import { loadCodexRuntime } from "../pi/runtime.ts";
import { fixtureToken, jsonResponse, mockLlmHttp, sse } from "./fixtures/http.ts";

const schema: JsonSchema = { type: "object", properties: { label: { type: "string" } }, required: ["label"], additionalProperties: false };
const generate = { instructions: "Return the label.", input: "fixture", outputSchema: schema };
const search = { query: "public fixture query", outputSchema: schema };
const rotatedToken = fixtureToken.replace(/^fixture\./, "rotated.");
function searchResponse() {
  const output = [{ id: "ws1", type: "web_search_call", status: "completed", action: { type: "search", query: "fixture",
    sources: [{ type: "url", title: "Fixture", url: "https://example.com/fixture" }] } },
  { id: "msg1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: '{"label":"fixture"}', annotations: [] }] }];
  return sse({ type: "response.completed", response: { id: "search_fixture", status: "completed", output } });
}
async function fixture(t: TestContext, refresh: (init: RequestInit) => Response | Promise<Response>) {
  const http = await mockLlmHttp(t, body => body.tools.length ? searchResponse() : jsonResponse({ label: "fixture" }));
  const original = { type: "oauth" as const, access: fixtureToken, refresh: "fixture-refresh", expires: 1 };
  await http.credentials.modify("openai-codex", async () => original);
  const inference = globalThis.fetch;
  const state = { refreshes: 0, http, original };
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url) === "https://auth.openai.com/oauth/token") {
      state.refreshes++;
      assert.equal(new URLSearchParams(init!.body as URLSearchParams).get("grant_type"), "refresh_token");
      assert.equal(new URLSearchParams(init!.body as URLSearchParams).get("refresh_token"), "fixture-refresh");
      assert.ok(init!.signal); return refresh(init!);
    }
    return inference(url, init);
  });
  return state;
}

test("refresh HTTP failures and malformed token responses do not leak secrets, retry, or fall back to API keys", async t => {
  let malformed = false;
  const f = await fixture(t, () => malformed ? Response.json({ access_token: "PRIVATE_SECRET" })
    : new Response("PRIVATE_SECRET fixture-refresh", { status: 400 }));
  for (const operation of ["generate", "search"] as const) {
    let saved!: LlmResponseRecord;
    await using scope = testAuditScope<LlmAuditEntry>(async (entry) => { const { event, payload: r } = entry;  if (event === "llm.response") { saved = r; } });
    await using client = await createClient({ service: createLlmService({ credentials: f.http.credentials, model: { id: "gpt-6-luna", thinking: "medium" }, timeoutMs: 300_000 }), scope, source: "llm" });
    const response = operation === "generate" ? await client.generate(generate) : await client.search(search);
    assert.ok("error" in response); assert.equal(response.error.code, "AUTHENTICATION");
    assert.doesNotMatch(JSON.stringify(saved), /PRIVATE_|fixture-refresh/); malformed = true;
  }
  assert.equal(f.refreshes, 2); assert.equal(f.http.calls, 0);
  assert.deepEqual(await f.http.credentials.read("openai-codex"), f.original);
});

test("an upstream HTTP error echoing the bearer token cannot leak it into audit diagnostics", async t => {
  const httpFixture = await mockLlmHttp(t, () => Response.json({ error: { message: `Rejected credential ${fixtureToken}` } }, { status: 401 }));
  let saved!: LlmResponseRecord;
  await using scope = testAuditScope<LlmAuditEntry>(async (entry) => { const { event, payload: record } = entry;  if (event === "llm.response") { saved = record; } });
  await using client = await createClient({ service: createLlmService({ credentials: httpFixture.credentials, model: { id: "gpt-6-luna", thinking: "medium" }, timeoutMs: 300_000 }), scope, source: "llm" });
  const response = await client.generate(generate);
  assert.ok("error" in response); assert.equal(response.error.code, "AUTHENTICATION");
  assert.equal(JSON.stringify(saved).includes(fixtureToken), false);
});

test("malformed generation usage cannot interrupt SDK business parsing", async t => {
  const http = await mockLlmHttp(t, () => {
    const item = { type: "message", role: "assistant", status: "completed", id: "msg_fixture",
      content: [{ type: "output_text", text: '{"label":"original"}', annotations: [] }] };
    return sse({ type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id: "response_fixture", status: "completed", output: [item],
        usage: { input_tokens: { toString: null, valueOf: null }, output_tokens: 1 } } });
  });
  let saved!: LlmResponseRecord;
  await using scope = testAuditScope<LlmAuditEntry>(async ({ event, payload }) => {
      if (event === "llm.response") saved = payload;
    });
  await using client = await createClient({ service: createLlmService({ credentials: http.credentials,
    model: { id: "gpt-6-luna", thinking: "medium" }, timeoutMs: 300_000 }), scope, source: "llm" });
  assert.deepEqual(await client.generate(generate), { status: "completed", output: { label: "original" } });
  assert.equal(saved.metadata.responseId, "response_fixture");
  assert.equal(saved.metadata.tokenUsage, undefined);
  assert.equal((saved.diagnostics?.tokenUsageObservationError as { code?: string })?.code, "TRANSPORT");
});

test("generation rejects an echoed credential rather than delivering or auditing its structured output", async t => {
  const http = await mockLlmHttp(t, () => jsonResponse({ label: fixtureToken }));
  let saved!: LlmResponseRecord;
  await using scope = testAuditScope<LlmAuditEntry>(async ({ event, payload }) => {
      if (event === "llm.response") saved = payload;
    });
  await using client = await createClient({ service: createLlmService({ credentials: http.credentials,
    model: { id: "gpt-6-luna", thinking: "medium" }, timeoutMs: 300_000 }), scope, source: "llm" });
  const result = await client.generate(generate);
  assert.ok(result.status === "failed" && result.error.code === "TRANSPORT");
  assert.equal(saved.candidate, undefined);
  assert.equal(saved.metadata.responseId, "response_fixture");
  assert.ok(saved.metadata.tokenUsage);
  assert.ok(!JSON.stringify([saved, result]).includes(fixtureToken));
});

test("concurrent generation redacts each request's own token across a credential rotation", async t => {
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const http = await mockLlmHttp(t, async body => {
    const token = http.token;
    if (body.input[0].content[0].text === "first") {
      entered(); await new Promise<void>(resolve => { release = resolve; });
    }
    return Response.json({ error: { message: `Rejected ${token}` } }, { status: 401 });
  });
  const records: LlmResponseRecord[] = [];
  await using scope = testAuditScope<LlmAuditEntry>(async (entry) => { const { event, payload: record } = entry;  if (event === "llm.response") { records.push(record); } });
  await using client = await createClient({ service: createLlmService({ credentials: http.credentials, model: { id: "gpt-6-luna", thinking: "medium" }, timeoutMs: 300_000 }), scope, source: "llm" });
  const first = client.generate({ ...generate, input: "first" });
  await started;
  await http.credentials.modify("openai-codex", async credential => {
    assert.ok(credential?.type === "oauth");
    return { ...credential, access: rotatedToken };
  });
  http.token = rotatedToken;
  try {
    assert.equal((await client.generate({ ...generate, input: "second" })).status, "failed");
  } finally { release(); }
  assert.equal((await first).status, "failed");
  assert.equal(http.calls, 2);
  const serialized = JSON.stringify(records);
  assert.equal(serialized.includes(fixtureToken), false); assert.equal(serialized.includes(rotatedToken), false);
});

test("the runtime preserves pi-ai request header transforms", async t => {
  const httpFixture = await mockLlmHttp(t, () => jsonResponse({ label: "fixture" }));
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (url: string | URL | Request, init?: RequestInit) => {
    assert.equal(new Headers(init?.headers).get("x-fixture"), "kept"); return fetch(url, init);
  });
  const { runtime, model } = await loadCodexRuntime("gpt-6-luna", new AbortController().signal, httpFixture.credentials);
  const response = await runtime.complete(model, { systemPrompt: "fixture", messages: [{ role: "user", content: "fixture", timestamp: 1 }] },
    { transport: "sse", transformHeaders: async headers => ({ ...headers, "x-fixture": "kept" }) });
  assert.equal(response.stopReason, "stop");
});

test("cancelled OAuth refresh retains its own deadline and stores the rotated credential without inference", async t => {
  const started = Promise.withResolvers<void>(), released = Promise.withResolvers<Response>();
  const response = () => Response.json({ access_token: rotatedToken, refresh_token: "rotated-refresh", expires_in: 3600 });
  t.after(() => released.resolve(response()));
  let refreshSignal!: AbortSignal;
  const f = await fixture(t, init => { refreshSignal = init.signal!; started.resolve(); return released.promise; });
  const controller = new AbortController(), { runtime, model } = await loadCodexRuntime("gpt-6-luna", controller.signal, f.http.credentials);
  const pending = runtime.complete(model, { messages: [] }, { signal: controller.signal });
  await started.promise; controller.abort();
  await assert.rejects(pending, { code: "AUTHENTICATION" });
  // The SDK bounds the caller's wait, but a started refresh has its own 15-second
  // deadline: cancelling cannot discard a refresh token the server may have rotated.
  assert.equal(refreshSignal.aborted, false);
  assert.deepEqual(await f.http.credentials.read("openai-codex"), f.original);
  released.resolve(response());
  const stored = await f.http.credentials.modify("openai-codex", async () => undefined);
  assert.ok(stored?.type === "oauth");
  assert.equal(f.refreshes, 1); assert.equal(f.http.calls, 0);
  assert.equal(stored.access, rotatedToken);
  assert.equal(stored.refresh, "rotated-refresh");
});
