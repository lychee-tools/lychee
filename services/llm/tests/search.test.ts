import { createClient } from "@lychee-tools/contract";
import type { LlmAuditEntry } from "../index.ts";
import { testAuditScope } from "./fixtures/audit-scope.ts";
import { emptyCredentials } from "./fixtures/credentials.ts";
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import { createLlmService, LlmAuditError } from "../index.ts";
import type { LlmRequestRecord, LlmResponseRecord, LlmSearchRequest } from "../index.ts";
import { mockPiClient } from "./fixtures/pi.ts";
import { mockSdk } from "./fixtures/pi.ts";
import { responseByteLimits } from "../limits.ts";
import type { PiPreparation } from "./fixtures/pi.ts";

const model = getBuiltinModel("openai-codex", "gpt-6-luna")!;
const schema = { type: "object", properties: { label: { type: "string" } }, required: ["label"], additionalProperties: false } as const;
const request = (query = "public product identifier"): LlmSearchRequest => ({ query, outputSchema: { ...schema, required: [...schema.required] } });
const token = `fixture.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture-account" } })).toString("base64url")}.fixture`;
const source = { title: "Official product", url: "https://example.com/product" };
const search = () => ({ type: "web_search_call", id: "ws1", status: "completed", action: { type: "search", query: "product", queries: ["product"], sources: [source] } });
const message = (output: unknown = { label: "found" }) => ({ type: "message", id: "msg1", role: "assistant", status: "completed", phase: "final_answer",
  content: [{ type: "output_text", text: JSON.stringify(output), annotations: [{ type: "url_citation", ...source }] }] });
const terminal = (output: unknown[] = [search(), message()], status = "completed", extra: Record<string, unknown> = {}) => ({
  type: status === "incomplete" ? "response.incomplete" : status === "failed" ? "response.failed" : "response.completed",
  response: { id: "resp1", model: model.id, status, output, usage: { input_tokens: 20, output_tokens: 3, total_tokens: 23,
    input_tokens_details: { cached_tokens: 5, cache_write_tokens: 2 }, output_tokens_details: { reasoning_tokens: 0 } }, ...extra },
});
const sse = (...events: unknown[]) => events.map(e => `data: ${JSON.stringify(e)}\n\n`).join("");
const http = (...events: unknown[]) => new Response(sse(...events), { headers: { "Content-Type": "text/event-stream" } });
function fixture(fetcher: typeof fetch = async () => http(terminal())) {
  const state = { loads: 0, auth: 0, calls: 0 };
  const before: LlmRequestRecord[] = [], after: LlmResponseRecord[] = [];
  const runtime = {
    complete: async () => { throw new Error("search must not call generate/complete"); },
    checkAuth: async () => ({ type: "oauth" as const, source: "OAuth" }),
    getAuth: async () => { state.auth++; return { auth: { apiKey: token, headers: { "X-Fixture": "allowed" } } }; },
  };
  const transport = mockSdk(async () => { state.loads++; return { runtime, model }; }, async (...args) => { state.calls++; return fetcher(...args); });
  return { state, runtime, transport, before, after, client: mockPiClient(transport, { audit: async (entry) => {
    const { event, payload: r } = entry;
    if (event === "llm.request") {
      before.push(r);
    }
    if (event === "llm.response") {
      after.push(r);
    }
  } }) };
}

test("search sends one native hosted-search/schema request, preserves raw query and audits the real output and sources", async () => {
  const f = fixture(async (url, init) => {
    assert.equal(String(url), "https://chatgpt.com/backend-api/codex/responses");
    assert.equal(init!.method, "POST"); assert.equal(init!.redirect, "error");
    const headers = new Headers(init!.headers);
    assert.equal(headers.get("Authorization"), `Bearer ${token}`); assert.equal(headers.get("chatgpt-account-id"), "fixture-account");
    assert.equal(headers.get("X-Fixture"), "allowed");
    assert.equal(f.before.length, 1, "input audit precedes authentication and HTTP");
    const body = JSON.parse(init!.body as string);
    assert.deepEqual(body.tools, [{ type: "web_search" }]); assert.equal(body.tool_choice, "required");
    assert.deepEqual(body.include, ["web_search_call.action.sources"]); assert.equal(body.parallel_tool_calls, false);
    assert.equal(body.model, model.id); assert.equal(body.reasoning.effort, "medium");
    assert.equal(body.text.format.type, "json_schema"); assert.equal(body.text.format.strict, true);
    assert.deepEqual(body.text.format.schema, schema);
    assert.deepEqual(body.input, [{ role: "user", content: [{ type: "input_text", text: "  public\nquery  " }] }]);
    assert.equal(body.store, false); assert.equal(body.stream, true);
    assert.deepEqual(body.text, f.before[0].parameters.text);
    return http({ type: "response.web_search_call.completed", item_id: "ws1" }, terminal());
  });
  const result = await f.client.search(request("  public\nquery  "));
  assert.deepEqual(result, { status: "completed", output: { label: "found" }, sources: [source] });
  assert.deepEqual(f.state, { loads: 1, auth: 1, calls: 1 });
  assert.equal(f.before[0].operation, "search"); assert.equal(f.after[0].operation, "search");
  assert.equal(f.before[0].callId, f.after[0].callId);
  assert.deepEqual(f.after[0].metadata.tokenUsage, { inputTokens: 20, outputTokens: 3, cacheReadTokens: 5, cacheWriteTokens: 2, reasoningTokens: 0 });
  assert.deepEqual(f.after[0].metadata.webSearchUsage, { searchCalls: 1, complete: true });
  assert.equal(f.after[0].metadata.responseId, "resp1");
  assert.doesNotMatch(JSON.stringify([result, ...f.before, ...f.after]), /fixture-account|Authorization|X-Fixture/);
});

test("search rejects invalid requests and schemas before auth, including extra arguments and accessors", async () => {
  const f = fixture(); let reads = 0;
  for (const input of [undefined, null, [], "query", {}, { query: "a" }, { ...request(), query: "" }, { ...request(), query: " \n" },
    { ...request(), query: "\ud800" }, { ...request(), query: 3 }, { ...request(), extra: 1 }, { ...request(), outputSchema: [] },
    { ...request(), get query() { reads++; return "do not execute"; } }]) {
    const result = await f.client.search(input as LlmSearchRequest);
    assert.ok("error" in result); assert.equal(result.error.code, "INVALID_REQUEST");
  }
  // @ts-expect-error Search has only one request argument.
  const extra = await f.client.search(request(), {});
  assert.ok("error" in extra); assert.equal(extra.error.code, "INVALID_REQUEST");
  for (const [outputSchema, code] of [[{ type: "bad" }, "INVALID_SCHEMA"], [{ type: "string" }, "UNSUPPORTED_SCHEMA"],
    [{ type: "object", properties: { x: { type: "string" } }, additionalProperties: false }, "UNSUPPORTED_SCHEMA"]] as const) {
    const result = await f.client.search({ ...request(), outputSchema: outputSchema as LlmSearchRequest["outputSchema"] });
    assert.ok("error" in result); assert.equal(result.error.code, code);
  }
  assert.equal(reads, 0); assert.deepEqual(f.state, { loads: 0, auth: 0, calls: 0 }); assert.equal(f.before.length, 0);
  assert.ok(f.after.every(r => r.operation === "search" && !("tokenUsage" in r.metadata)));
});

test("web search usage counts unique search actions without counting multi-query strings, page actions or duplicates", async () => {
  const multi = { ...search(), id: "ws2", action: { type: "search", queries: ["one", "two"], sources: [] } };
  const open = { ...search(), id: "ws3", action: { type: "open_page", url: "https://example.com/product" } };
  const find = { ...search(), id: "ws4", action: { type: "find_in_page", query: "product" } };
  const f = fixture(async () => http({ type: "response.output_item.done", item: search() }, terminal([search(), multi, open, find, message()])));
  assert.equal((await f.client.search(request())).status, "completed");
  assert.deepEqual(f.after[0].metadata.webSearchUsage, { searchCalls: 2, complete: true });
});

test("web search usage remains partial for conflicts, missing actions and EOF", async () => {
  const conflict = { ...search(), action: { type: "open_page", url: source.url } };
  const conflicting = fixture(async () => http({ type: "response.output_item.done", item: search() }, terminal([conflict, message()])));
  assert.equal((await conflicting.client.search(request())).status, "completed");
  assert.deepEqual(conflicting.after[0].metadata.webSearchUsage, { searchCalls: 1, complete: false });

  const missing = fixture(async () => http(terminal([{ ...search(), action: undefined }, message()])));
  assert.equal((await missing.client.search(request())).status, "completed");
  assert.deepEqual(missing.after[0].metadata.webSearchUsage, { searchCalls: 0, complete: false });

  const partial = fixture(async () => http({ type: "response.output_item.done", item: search() }));
  assert.equal((await partial.client.search(request())).status, "incomplete");
  assert.deepEqual(partial.after[0].metadata.webSearchUsage, { searchCalls: 1, complete: false });
});

test("bad token observations do not change search completion or incompleteness and retain independent evidence", async () => {
  for (const [status, usage] of [
    ["incomplete", { input_tokens: 1, output_tokens: 1, output_tokens_details: { reasoning_tokens: 2 } }],
    ["completed", { input_tokens: Number.MAX_SAFE_INTEGER, output_tokens: 1 }],
  ] as const) {
    const f = fixture(async () => http(terminal([search(), message()], status, { usage, model: "fixture-response-model" })));
    const result = await f.client.search(request());
    assert.equal(result.status, status);
    if ("error" in result) assert.equal(result.error.code, "INCOMPLETE");
    const { metadata, diagnostics } = f.after[0];
    assert.equal(metadata.tokenUsage, undefined);
    assert.equal(metadata.responseId, "resp1");
    assert.equal(metadata.model, "fixture-response-model");
    assert.deepEqual(metadata.webSearchUsage, { searchCalls: 1, complete: status === "completed" });
    assert.equal((diagnostics?.tokenUsageObservationError as { code?: string })?.code, "TRANSPORT");
    assert.ok(diagnostics?.content);
  }
});

test("oversized search diagnostics keep legal metadata while failing with TRANSPORT", async () => {
  const progress = { type: "response.output_item.done", item: { ...search(),
    action: { ...search().action, queries: Array.from({ length: 60_000 }, () => "public-fact") } } };
  const f = fixture(async () => http(progress, terminal()));
  const result = await f.client.search(request());
  assert.ok(result.status === "failed" && result.error.code === "TRANSPORT");
  const { metadata, diagnostics } = f.after[0];
  assert.equal(metadata.responseId, "resp1");
  assert.equal(metadata.model, model.id);
  assert.deepEqual(metadata.tokenUsage, { inputTokens: 20, outputTokens: 3, cacheReadTokens: 5, cacheWriteTokens: 2, reasoningTokens: 0 });
  assert.deepEqual(metadata.webSearchUsage, { searchCalls: 1, complete: true });
  assert.equal(diagnostics?.content, undefined);
});

test("search keeps admitted output and sources unchanged while redacting diagnostics only", async () => {
  const item = { ...message(), content: [{ ...message().content[0], text: '{"label":-0}' }] };
  const tool = { ...search(), action: { ...search().action, query: `diagnostic ${token}` } };
  const f = fixture(async () => http(terminal([tool, item])));
  const result = await f.client.search({ ...request(), outputSchema: { ...schema, required: ["label"], properties: { label: { type: "number" } } } });
  assert.deepEqual(result, { status: "completed", output: { label: -0 }, sources: [source] });
  assert.deepEqual(f.after[0].candidate, { label: -0 });
  assert.match(JSON.stringify(f.after[0].diagnostics), /diagnostic \[REDACTED\]/);
  assert.ok(!JSON.stringify(f.after[0]).includes(token));
});

test("credential echoes in search output or native sources are rejected without retaining the candidate", async () => {
  const escaped = String.raw`\u0066` + token.slice(1);
  for (const output of [
    [search(), { ...message(), content: [{ ...message().content[0], text: `{"label":"${escaped}"}` }] }],
    [search(), message({ [token]: "fixture" })],
    ...[{ title: token, url: "https://example.invalid/unique" }, { ...source, url: `https://example.invalid/${token}` }].map(unsafe =>
      [{ ...search(), action: { ...search().action, sources: [unsafe] } }, message()]),
  ]) {
    const f = fixture(async () => http(terminal(output)));
    const result = await f.client.search(request());
    assert.ok(result.status === "failed" && result.error.code === "TRANSPORT");
    assert.equal(f.after[0].candidate, undefined);
    assert.equal(f.after[0].metadata.responseId, "resp1");
    assert.deepEqual(f.after[0].metadata.webSearchUsage, { searchCalls: 1, complete: true });
    assert.ok(!JSON.stringify([result, f.after[0]]).includes(token.slice(1)));
  }
});

test("completed tool accounting survives invalid business output and local rejection reports known zero", async () => {
  const badOutput = fixture(async () => http(terminal([search(), message({ wrong: true })])));
  const result = await badOutput.client.search(request());
  assert.ok("error" in result); assert.equal(result.error.code, "INVALID_OUTPUT");
  assert.deepEqual(badOutput.after[0].metadata.webSearchUsage, { searchCalls: 1, complete: true });

  const local = fixture();
  assert.equal((await local.client.search({ ...request(), query: "" })).status, "failed");
  assert.deepEqual(local.after[0].metadata.webSearchUsage, { searchCalls: 0, complete: true });
  assert.deepEqual(local.state, { loads: 0, auth: 0, calls: 0 });
});

test("timeout preserves partial web search usage already read before abort", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let pulled!: () => void;
  const firstPull = new Promise<void>(resolve => { pulled = resolve; });
  let sent = false;
  const f = fixture(async () => new Response(new ReadableStream({ pull(controller) {
    if (!sent) {
      sent = true;
      controller.enqueue(new TextEncoder().encode(sse({ type: "response.output_item.done", item: search() })));
      pulled();
    }
  } }), { headers: { "Content-Type": "text/event-stream" } }));
  const pending = f.client.search(request());
  await firstPull;
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(300_000);
  const result = await pending;
  assert.ok("error" in result); assert.equal(result.error.code, "TIMEOUT");
  assert.deepEqual(f.after[0].metadata.webSearchUsage, { searchCalls: 1, complete: false });
});

test("sources come only from native citations and search actions, deduplicated citation-first without opaque fields", async () => {
  const citation = { type: "url_citation", title: "Preferred citation", url: source.url, extra: "OPAQUE" };
  const m = { ...message(), content: [{ type: "output_text", text: JSON.stringify({ label: "https://invented.example/" }), annotations: [citation,
    { type: "other", url: "https://not-a-citation.example" }, { type: "url_citation", url: "https://second.example", title: " " }] }] };
  const ws = { ...search(), encrypted_content: "OPAQUE", action: { type: "search", query: "original", queries: ["one", 1], extra: "OPAQUE",
    sources: [source, null, {}, { url: 1 }, { url: "bad" }, { url: "javascript:alert(1)" }, { url: "https://user:pass@private.example" },
      { url: "https://invalid.example/\ud800" }, { url: "https://third.example", title: "\ud800" }] } };
  const f = fixture(async () => http(terminal([ws, m, { type: "reasoning", id: "r", encrypted_content: "OPAQUE" }])));
  const result = await f.client.search(request());
  assert.ok(result.status === "completed");
  assert.deepEqual(result.sources, [{ title: "Preferred citation", url: source.url }, { title: "https://second.example", url: "https://second.example" },
    { title: "https://third.example", url: "https://third.example" }]);
  assert.doesNotMatch(JSON.stringify(f.after), /OPAQUE|not-a-citation|user:pass/);
});

test("Codex may omit Content-Type; valid SSE still has to prove completed search and schema-conforming output", async () => {
  const f = fixture(async () => { const response = http(terminal()); response.headers.delete("content-type"); return response; });
  assert.deepEqual(await f.client.search(request()), { status: "completed", output: { label: "found" }, sources: [source] });
  const incomplete = fixture(async () => { const response = http({ type: "response.output_item.done", item: message() }); response.headers.delete("content-type"); return response; });
  assert.equal((await incomplete.client.search(request())).status, "incomplete");
});

test("a complete search can have no sources; caller's schema still decides the output shape", async () => {
  const ws = { ...search(), action: { type: "search" } };
  const msg = { ...message(), content: [{ type: "output_text", text: '{"label":"not found"}' }] };
  const f = fixture(async () => http(terminal([ws, msg], "completed", { usage: undefined })));
  assert.deepEqual(await f.client.search(request()), { status: "completed", output: { label: "not found" }, sources: [] });
  assert.equal("tokenUsage" in f.after[0].metadata, false);
});

test("complete SSE output preserves item events and split UTF-8/CRLF/multiline data", async () => {
  const ws = search(), msg = message({ label: "中文" });
  const frames = ': ping\r\nevent: response.output_item.done\r\ndata: ' + JSON.stringify({ type: "response.output_item.done", item: ws }) + '\r\n\r\n'
    + sse({ type: "response.output_item.done", item: msg })
    + 'data: ' + JSON.stringify(terminal([ws, msg])).replace(',"response":', ',\ndata: "response":') + '\n\ndata: [DONE]';
  const bytes = new TextEncoder().encode(frames);
  const f = fixture(async () => new Response(new ReadableStream({ start(controller) {
    for (const byte of bytes) controller.enqueue(Uint8Array.of(byte)); controller.close();
  } }), { headers: { "Content-Type": "text/event-stream" } }));
  const result = await f.client.search(request()); assert.ok(result.status === "completed"); assert.deepEqual(result.output, { label: "中文" });
});

test("missing search, unexpected tools and malformed final answers never count as success", async () => {
  const cases: unknown[][] = [[message()], [{ ...search(), status: "in_progress" }, message()],
    [search(), { ...search(), id: "ws2", status: "failed" }, message()],
    [search(), { type: "function_call", id: "fc1", name: "return_result" }, message()],
    [search()], [search(), { ...message(), phase: "commentary" }], [search(), { ...message(), status: "in_progress" }],
    [search(), { ...message(), content: [] }], [search(), { ...message(), content: [null] }],
    [search(), { ...message(), content: [{ type: "output_text", text: 1 }] }],
    [search(), { ...message(), content: [{ type: "output_text", text: '```json\n{"label":"x"}\n```' }] }],
    [search(), message({ wrong: true })]];
  for (const items of cases) {
    const f = fixture(async () => http({ type: "response.web_search_call.completed", item_id: "ws1" }, terminal(items)));
    const result = await f.client.search(request());
    assert.ok("error" in result); assert.equal(result.error.code, "INVALID_OUTPUT"); assert.equal("output" in result, false);
    assert.equal(f.state.calls, 1);
  }
});

test("refused, incomplete, failed and malformed terminal responses remain distinct", async () => {
  for (const [event, status, code] of [
    [terminal([], "incomplete", { incomplete_details: { reason: "max_output_tokens" } }), "incomplete", "INCOMPLETE"],
    [terminal([], "incomplete", { incomplete_details: { reason: "content_filter" } }), "refused", "REFUSED"],
    [terminal([{ ...message(), content: [{ type: "refusal", refusal: "declined" }] }]), "refused", "REFUSED"],
    [terminal([], "refused"), "refused", "REFUSED"], [terminal([], "failed"), "failed", "TRANSPORT"],
    [terminal([], "unknown"), "failed", "INVALID_OUTPUT"],
    [terminal([null]), "failed", "INVALID_OUTPUT"], [terminal([], "completed", { output: null }), "failed", "INVALID_OUTPUT"],
    [{ type: "response.completed", response: 1 }, "failed", "INVALID_OUTPUT"],
  ] as const) {
    const f = fixture(async () => http(event)); const result = await f.client.search(request());
    assert.equal(result.status, status); assert.ok("error" in result); assert.equal(result.error.code, code);
  }
});

test("EOF without terminal keeps partial evidence in audit, never successful output", async () => {
  const f = fixture(async () => http({ type: "response.output_item.done", item: search() },
    { type: "response.output_text.delta", delta: '{"label":"partial"}' }, { type: "response.output_item.done", item: message() }));
  const result = await f.client.search(request());
  assert.equal(result.status, "incomplete"); assert.match(JSON.stringify(f.after[0].diagnostics), /partial|ws1/);
});

test("malformed events, broken UTF-8, duplicate terminals, resource limits and missing body fail closed", async () => {
  for (const body of ['data: nope\n\n', sse(null), sse({}), sse({ type: "error", message: "upstream" }),
    sse({ type: "response.output_item.done", item: null }), sse(terminal(), terminal()),
    new Uint8Array([0xff]), new Uint8Array(responseByteLimits.search + 1), null]) {
    const f = fixture(async () => new Response(body, { headers: { "Content-Type": "text/event-stream" } }));
    const result = await f.client.search(request()); assert.equal(result.status, "failed");
  }
  const f = fixture(async () => new Response("{}", { headers: { "Content-Type": "application/json" } }));
  const result = await f.client.search(request()); assert.ok("error" in result); assert.equal(result.error.code, "TRANSPORT");
});

test("HTTP errors are not retried and credentials/cookies stay out of results and diagnostics", async () => {
  for (const status of [400, 401, 403, 429, 503]) {
    const f = fixture(async () => new Response(`private detail ${token} ${"x".repeat(20_000)}`, { status, headers: { "set-cookie": "COOKIE_SECRET" } }));
    const result = await f.client.search(request()); assert.ok("error" in result);
    assert.equal(result.error.code, [401, 403].includes(status) ? "AUTHENTICATION" : status === 429 ? "RATE_LIMIT" : "TRANSPORT");
    assert.equal(f.state.calls, 1); assert.ok(String(f.after[0].diagnostics?.error).length <= 16_384);
    assert.equal(JSON.stringify(f.after).includes(token), false); assert.doesNotMatch(JSON.stringify([result, ...f.after]), /COOKIE_SECRET/);
    assert.doesNotMatch(JSON.stringify(result), /private detail/);
  }
});

test("search enforces official endpoint/OAuth binding and resolves fresh auth on every explicit call", async () => {
  const f = fixture(); await f.client.search(request()); await f.client.search(request());
  assert.deepEqual(f.state, { loads: 1, auth: 2, calls: 2 });
  for (const baseUrl of ["not a URL", "https://gateway.example/v1", "https://chatgpt.com/backend-api?key=secret", "https://user:pass@chatgpt.com/backend-api"] ) {
    let reads = 0, sends = 0;
    const runtime = { ...f.runtime, getAuth: async () => { reads++; return { auth: { apiKey: token, baseUrl } }; } };
    const client = mockPiClient(mockSdk(async () => ({ model, runtime }), async () => { sends++; return http(terminal()); }));
    const result = await client.search(request()); assert.ok("error" in result); assert.equal(result.error.code, "CONFIGURATION");
    assert.equal(reads, 1); assert.equal(sends, 0);
    const other = mockPiClient(mockSdk(async () => ({ model: { ...model, baseUrl }, runtime }), async () => { sends++; return http(terminal()); }));
    assert.equal((await other.search(request())).status, "failed"); assert.equal(reads, 1, "custom model endpoint is rejected before credential resolution");
  }
});

test("missing authentication, invalid JWT and OAuth refresh failure never use another provider or key", async () => {
  const base = fixture().runtime;
  for (const runtime of [
    { ...base, checkAuth: async () => undefined },
    { ...base, checkAuth: async () => ({ type: "api_key" as const, source: "API key" }) },
    { ...base, getAuth: async () => undefined },
    { ...base, getAuth: async () => ({ auth: {} }) },
    { ...base, getAuth: async () => ({ auth: { apiKey: "invalid-token" } }) },
    { ...base, getAuth: async () => { throw new Error("REFRESH_SECRET"); } },
  ]) {
    let sends = 0; const records: LlmResponseRecord[] = [];
    const client = mockPiClient(mockSdk(async () => ({ model, runtime }), async () => { sends++; return http(terminal()); }), {
      audit: async (entry) => { const { event, payload: r } = entry;  if (event === "llm.response") { records.push(r); } },
    });
    const result = await client.search(request()); assert.ok("error" in result); assert.equal(result.error.code, "AUTHENTICATION");
    assert.equal(sends, 0); assert.doesNotMatch(JSON.stringify(records), /REFRESH_SECRET/);
  }
});

test("search audit snapshots resist mutation and after-audit failure preserves the known result without resending", async () => {
  const f = fixture(async (_url, init) => {
    assert.equal(JSON.parse(init!.body as string).input[0].content[0].text, "original"); return http(terminal());
  });
  const input = request("original"); let captured!: LlmRequestRecord;
  const client = mockPiClient(f.transport, { audit: async (entry) => {
    const { event, payload: r } = entry;
    if (event === "llm.request") {
      captured = structuredClone(r);
      assert.ok(r.operation === "search");
      r.request.query = "mutated";
      input.query = "changed";
    }
    if (event === "llm.response") {
      if (r.operation === "search" && r.response.status === "completed")
        r.response.sources.length = 0;
      throw new Error("response audit failure");
    }
  } });
  await assert.rejects(client.search(input), error => {
    assert.ok(error instanceof LlmAuditError && "response" in error.record);
    assert.equal(error.record.operation, "search"); assert.equal(error.record.callId, captured.callId);
    assert.deepEqual(error.record.response, { status: "completed", output: { label: "found" }, sources: [source] }); return true;
  });
  assert.equal(f.state.calls, 1);
  const stopped = fixture();
  await assert.rejects(mockPiClient(stopped.transport, { audit: async ({ event }) => { if (event === "llm.request") { throw new Error("disk"); } } }).search(request()), LlmAuditError);
  assert.equal(stopped.state.loads, 0);
});

test("the public Service exposes search with operation-specific audit without initializing on preflight rejection", async t => {
  t.mock.method(fs, "readFile", async () => assert.fail("must not initialize"));
  const scope = testAuditScope<LlmAuditEntry>(async (entry) => { const { event, payload: r } = entry;  if (event === "llm.request") { assert.equal(r.operation, "search"); throw new Error("stop"); } });
  await using client = await createClient({ service: createLlmService({ credentials: emptyCredentials(), model: { id: "gpt-6-luna", thinking: "medium" }, timeoutMs: 300_000 }), scope, source: "llm" });
  await assert.rejects(client.search(request()), error => error instanceof LlmAuditError
    && error.phase === "beforeRequest" && error.record.operation === "search"
    && error.cause instanceof Error && error.cause.message === "stop");
  await client[Symbol.asyncDispose]();
  await assert.rejects(scope[Symbol.asyncDispose](), /Audit scope acknowledgement failed/);
});

test("search deadlines bound an uncooperative transport and mixed operations retain independent audits", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let signal!: AbortSignal, finish!: () => void, entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const records: LlmResponseRecord[] = [];
  const preparation: PiPreparation = { prepare(call) { return { record: { parameters: {} }, send: async options => {
    if (call.operation === "search") { signal = options.signal; entered(); await new Promise<void>(resolve => { finish = resolve; }); }
    return { status: "completed", output: { label: "found" }, sources: [] };
  } }; } };
  const client = mockPiClient(preparation, { audit: async (entry) => { const { event, payload: r } = entry;  if (event === "llm.response") { records.push(r); } } });
  const pending = client.search(request()); await started;
  assert.equal((await client.generate({ instructions: "fixture", input: "fixture", outputSchema: request().outputSchema })).status, "completed");
  t.mock.timers.tick(120_000);
  assert.equal(signal.aborted, false, "search remains active at the former two-minute boundary");
  t.mock.timers.tick(179_999);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  const result = await pending; assert.ok("error" in result); assert.equal(result.error.code, "TIMEOUT"); assert.equal(signal.aborted, true);
  finish(); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(records.map(r => r.operation), ["generate", "search"]); assert.notEqual(records[0].callId, records[1].callId);
});

test("unbound empty final output never revives prior items, and failed terminal events cannot claim success", async () => {
  const f = fixture(async () => http({ type: "response.output_item.done", item: search() },
    { type: "response.output_item.done", item: message() }, terminal([])));
  const result = await f.client.search(request());
  assert.ok("error" in result); assert.equal(result.error.code, "INVALID_OUTPUT");
  assert.match(JSON.stringify(f.after[0].diagnostics?.completedItems), /ws1|found/, "discarded final candidates remain auditable");
  for (const [type, code] of [["response.incomplete", "INCOMPLETE"], ["response.failed", "TRANSPORT"]] as const) {
    for (const output of [terminal().response.output, undefined]) {
      const event = { type, response: { ...terminal().response, status: "completed", output } };
      const response = await fixture(async () => http(event)).client.search(request());
      assert.ok("error" in response); assert.equal(response.error.code, code);
    }
  }
});

test("compact Codex terminals reconstruct only completed items bound to the same response identity", async () => {
  const created = { type: "response.created", response: { id: "resp1" } };
  const done = [{ type: "response.output_item.done", item: search() }, { type: "response.output_item.done", item: message() }];
  const f = fixture(async () => http(created, ...done, terminal([])));
  assert.deepEqual(await f.client.search(request()), { status: "completed", output: { label: "found" }, sources: [source] });
  assert.equal(f.after[0].diagnostics?.outputOrigin, "completed_events");
  for (const events of [
    [created, ...done, terminal([], "completed", { id: "other" })],
    [created, { type: "response.created", response: { id: "other" } }, ...done, terminal([])],
    [{ type: "response.created", response: {} }, ...done, terminal([])],
    [created, { type: "response.output_text.delta", delta: '{"label":"found"}' }, terminal([])],
    [created, ...done],
  ]) {
    const result = await fixture(async () => http(...events)).client.search(request());
    assert.notEqual(result.status, "completed");
  }
});

test("events after terminal and duplicate item identities cannot manufacture proof of a successful search", async () => {
  for (const events of [[terminal([message()]), { type: "response.output_item.done", item: search() }],
    [{ type: "response.output_item.done", item: search() }, { type: "response.output_item.done", item: search() }, terminal()],
    [terminal([search(), search(), message()])], [terminal([], "completed", { status: undefined })]]) {
    const result = await fixture(async () => http(...events)).client.search(request());
    assert.ok("error" in result); assert.equal(result.error.code, "INVALID_OUTPUT");
  }
});

test("cancel failures cannot replace protocol/HTTP errors or cause an unhandled rejection", async () => {
  for (const mode of ["sse", "http", "mime"] as const) {
    let cancelled = 0;
    const f = fixture(async () => new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode(mode === "sse" ? 'data: invalid\n\n' : "x".repeat(30_000)));
    }, cancel() { cancelled++; return Promise.reject(new Error("cancel failed")); } }), {
      status: mode === "http" ? 500 : 200, headers: { "Content-Type": mode === "mime" ? "text/plain" : "text/event-stream" },
    }));
    const result = await f.client.search(request());
    await new Promise(resolve => setImmediate(resolve));
    assert.ok("error" in result); assert.equal(result.error.code, "TRANSPORT"); assert.equal(cancelled, 1);
  }
});

test("search authentication and response reading share one deadline that cancels a stalled reader", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let entered!: () => void, authEntered!: () => void, finishAuth!: () => void, cancelled = 0;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const authenticating = new Promise<void>(resolve => { authEntered = resolve; });
  const f = fixture(async () => new Response(new ReadableStream({ pull() { entered(); }, cancel() { cancelled++; } }), {
    headers: { "Content-Type": "text/event-stream" },
  }));
  const getAuth = f.runtime.getAuth;
  f.runtime.getAuth = async () => {
    authEntered(); await new Promise<void>(resolve => { finishAuth = resolve; });
    return getAuth();
  };
  const pending = f.client.search(request()); await authenticating;
  t.mock.timers.tick(200_000);
  assert.equal(f.state.calls, 0); assert.equal(f.after.length, 0);
  finishAuth(); await ready;
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(99_999);
  assert.equal(cancelled, 0, "the response reader uses only the time left after authentication");
  t.mock.timers.tick(1);
  const result = await pending;
  await new Promise(resolve => setImmediate(resolve));
  assert.ok("error" in result); assert.equal(result.error.code, "TIMEOUT"); assert.equal(cancelled, 1);
  assert.equal(f.after.length, 1); assert.equal(f.state.calls, 1);
});

test("search preserves already read evidence on a broken stream and redacts credential text in transport errors", async () => {
  let reads = 0;
  const f = fixture(async () => new Response(new ReadableStream({ pull(controller) {
    if (reads++ === 0) controller.enqueue(new TextEncoder().encode(sse({ type: "response.output_item.done", item: search() })));
    else controller.error(new Error("read failure"));
  } }), { headers: { "Content-Type": "text/event-stream" } }));
  assert.equal((await f.client.search(request())).status, "failed"); assert.match(JSON.stringify(f.after), /ws1/);
  for (const event of [{ type: "error", code: "fixture_error", message: "UPSTREAM_DETAIL", extra: "OPAQUE_SECRET" },
    terminal([], "failed", { error: { code: "fixture_error", message: "UPSTREAM_DETAIL", headers: "OPAQUE_SECRET" } })]) {
    const failedStream = fixture(async () => http(event));
    const result = await failedStream.client.search(request());
    assert.equal(result.status, "failed"); assert.match(JSON.stringify(failedStream.after), /UPSTREAM_DETAIL/);
    assert.doesNotMatch(JSON.stringify([result, ...failedStream.after]), /OPAQUE_SECRET/);
    assert.doesNotMatch(JSON.stringify(result), /UPSTREAM_DETAIL/);
  }
  const failed = fixture(async () => { throw new Error(`connection failed ${token}`); });
  assert.equal((await failed.client.search(request())).status, "failed");
  assert.equal(JSON.stringify(failed.after).includes(token), false);
  const cut = fixture(async () => new Response("x".repeat(16_380) + token, { status: 400 }));
  await cut.client.search(request());
  assert.equal(String(cut.after[0].diagnostics?.error).includes("fixture."), false, "truncation must happen after token redaction");
});

test("missing runtime auth support, invalid account IDs and empty HTTP errors are explicit failures", async () => {
  const unavailable = mockPiClient(mockSdk(async () => ({ model, runtime: { complete: async () => assert.fail() } })));
  const missing = await unavailable.search(request()); assert.ok("error" in missing); assert.equal(missing.error.code, "CONFIGURATION");
  for (const account of [undefined, "", " ", 1]) {
    const f = fixture();
    f.runtime.getAuth = async () => ({ auth: { apiKey: `x.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: account } })).toString("base64url")}.y`, headers: { "X-Fixture": "allowed" } } });
    const result = await f.client.search(request()); assert.ok("error" in result); assert.equal(result.error.code, "AUTHENTICATION");
    assert.equal(f.state.calls, 0);
  }
  const noBody = await fixture(async () => new Response(null, { status: 500 })).client.search(request());
  assert.ok("error" in noBody); assert.equal(noBody.error.code, "TRANSPORT");
});

test("minimal native metadata and null auth headers remain valid without inventing unknown usage", async () => {
  const f = fixture(async () => http(terminal([search(), message()], "completed", { id: undefined, model: undefined, usage: undefined })));
  const transport = mockSdk(async () => ({ model, runtime: { ...f.runtime,
    getAuth: async () => ({ auth: { apiKey: token, headers: { "X-Removed": null }, baseUrl: "https://chatgpt.com/backend-api/codex/responses/" } }),
  } }), async (_url, init) => {
    assert.equal(new Headers(init!.headers).has("X-Removed"), false);
    return http(terminal([search(), message()], "completed", { id: undefined, model: undefined, usage: undefined }));
  });
  const records: LlmResponseRecord[] = [];
  assert.equal((await mockPiClient(transport, { audit: async (entry) => { const { event, payload: r } = entry;  if (event === "llm.response") { records.push(r); } } }).search(request())).status, "completed");
  assert.equal("tokenUsage" in records[0].metadata, false); assert.equal("responseId" in records[0].metadata, false);
});

test("invalid Pi source results stay non-executable while generation never gains search-only fields", async () => {
  for (const sources of [undefined, {}, [null], [{ title: "x", url: "bad" }], [{ title: "x", url: "file:///tmp/a" }],
    [{ title: "x", url: "https://example.com", extra: true }]]) {
    const preparation: PiPreparation = { prepare() { return { record: { parameters: {} }, send: async () => ({ status: "completed", output: { label: "x" }, sources: sources as never }) }; } };
    const client = mockPiClient(preparation);
    assert.equal((await client.search(request())).status, "failed");
    assert.deepEqual(await client.generate({ instructions: "fixture", input: "text", outputSchema: request().outputSchema }), { status: "completed", output: { label: "x" } });
  }
});
