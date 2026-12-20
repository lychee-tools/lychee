import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeContext, type AssistantMessage, type Context, type Models } from "@earendil-works/pi-ai";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import { stream, type OpenAICodexResponsesOptions } from "@earendil-works/pi-ai/api/openai-codex-responses";
import { mockPiClient } from "./fixtures/pi.ts";
import { LlmCallError } from "../errors.ts";
import type { JsonSchema, LlmGenerateRequest, LlmRequestRecord, LlmResponseRecord } from "../index.ts";
import { mockSdk } from "./fixtures/pi.ts";

const model = getBuiltinModel("openai-codex", "gpt-6-luna")!;
const request = (): LlmGenerateRequest => ({ instructions: "Return a category.", input: '{"text":"fixture"}',
  outputSchema: { type: "object", properties: { category: { type: "string", enum: ["delivery", "other"] } }, required: ["category"], additionalProperties: false } });
const response = (): AssistantMessage => ({ role: "assistant", api: "openai-codex-responses", provider: model.provider, model: model.id,
  content: [{ type: "text", text: '{"category":"delivery"}' }], stopReason: "stop", timestamp: 1,
  usage: { input: 5, output: 2, cacheRead: 10, cacheWrite: 3, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
function mockComplete(complete: Models["complete"]) { return mockSdk(async () => ({ runtime: { complete }, model })); }

test("Pi keeps input verbatim, uses native text.format without tools and preserves transport policy", async () => {
  let calls = 0, initialized = 0;
  const timeoutMs = 42_000;
  const inputs: Context[] = []; const records: LlmRequestRecord[] = [], responses: LlmResponseRecord[] = [];
  const transport = mockSdk(async () => { initialized++; return { model, runtime: { complete: async (selected, context, options) => {
    calls++; inputs.push(structuredClone(context)); assert.equal(selected, model);
    assert.equal(context.systemPrompt, undefined); assert.equal(context.messages.length, 1);
    assert.equal(context.messages[0].content, request().input, "no second JSON encoding or agent prompt expansion");
    assert.deepEqual(context.tools, []);
    assert.equal(options!.maxRetries, 0); assert.equal(options!.transport, "sse");
    assert.equal(options!.timeoutMs, timeoutMs); assert.equal(options!.signal!.aborted, false);
    assert.equal(options!.toolChoice, "none"); assert.equal((options as OpenAICodexResponsesOptions).reasoningEffort, "medium");
    const payload = await options!.onPayload!({ keep: 1, parallel_tool_calls: true }, selected) as Record<string, unknown>;
    assert.equal(payload.keep, 1); assert.equal(payload.parallel_tool_calls, false);
    assert.equal(payload.instructions, request().instructions);
    assert.deepEqual(payload.text, records.at(-1)!.parameters.text); assert.deepEqual(payload.tools, []);
    assert.equal(records.length, calls, "audit finishes before inference");
    return response();
  } } }; });
  const client = mockPiClient(transport, { audit: async (entry) => {
    const { event, payload: r } = entry;
    if (event === "llm.request") {
      assert.ok(r.operation === "generate");
      records.push(structuredClone(r));
      r.request.input = "changed";
      (r.parameters as Record<string, unknown>).text = {};
    }
    if (event === "llm.response") {
      responses.push(r);
    }
  } }, timeoutMs);
  assert.equal(initialized, 0);
  const result = await client.generate(request()); await client.generate(request());
  assert.equal(initialized, 1); assert.equal(calls, 2); assert.equal(inputs[1].messages.length, 1);
  assert.ok(result.status === "completed"); assert.deepEqual(result.output, { category: "delivery" });
  assert.deepEqual(result, { status: "completed", output: { category: "delivery" } });
  assert.equal("tokenUsage" in responses[0].metadata, false, "fake complete() results are not a raw upstream usage report");
  assert.equal(responses[0].metadata.provider, model.provider); assert.equal(responses[0].metadata.model, model.id);
  assert.equal(records[0].callId, responses[0].callId); assert.notEqual(records[0].callId, records[1].callId);
  assert.ok(!JSON.stringify(inputs).includes(records[0].callId), "audit IDs do not pollute the model context/cache prefix");
  assert.equal(records[0].timeoutMs, timeoutMs);
  assert.deepEqual((records[0].parameters.text as {format:{schema:unknown}}).format.schema, request().outputSchema);
});

test("Pi rejects semantics-changing strict schemas locally, before initialization or a remote request", async () => {
  for (const schema of [
    { type: "object", properties: { x: { type: "string" } }, additionalProperties: false },
    { type: "object", properties: { x: { type: ["string", "null"] } }, additionalProperties: false },
    { type: "object", properties: { x: { type: "string" } }, required: ["x"] },
    { type: "object", properties: { x: { $ref: "#/definitions/text" } }, required: ["x"], additionalProperties: false, definitions: { text: { type: "string" } } },
    { type: "string" },
    { type: "object", properties: { x: { type: ["object", "null"], properties: {}, additionalProperties: false } }, required: ["x"], additionalProperties: false },
    { type: "object", properties: { x: { type: "array", items: true } }, required: ["x"], additionalProperties: false },
    { type: "object", properties: { x: { type: "array", items: [{ type: "string" }], minItems: 1, maxItems: 1 } }, required: ["x"], additionalProperties: false },
  ]) {
    let calls = 0;
    const transport = mockSdk(async () => { calls++; throw new Error("must not initialize"); });
    const result = await mockPiClient(transport).generate({ ...request(), outputSchema: schema as JsonSchema });
    assert.ok("error" in result); assert.equal(result.error.code, "UNSUPPORTED_SCHEMA"); assert.equal(calls, 0);
  }
});

test("explicit required nullability is preserved, not reinterpreted as omission", async () => {
  const input = request(); input.outputSchema = { type: "object", properties: { category: { type: ["string", "null"] } }, required: ["category"], additionalProperties: false };
  const result = await mockPiClient(mockComplete(async (selected, _ctx, options) => {
    const payload = await options!.onPayload!({}, selected) as {text:{format:{schema:unknown}}};
    assert.deepEqual(payload.text.format.schema, { ...input.outputSchema, properties: { category: { anyOf: [{ type: "string" }, { type: "null" }] } } });
    return { ...response(), content: [{ type: "text", text: '{"category":null}' }] };
  })).generate(input);
  assert.ok(result.status === "completed"); assert.deepEqual(result.output, { category: null });
});

test("nested arrays, closed empty objects and scalar unions reach the SDK without changing omission semantics", async () => {
  const input = request(); input.outputSchema = {
    type: "object", properties: {
      rows: { type: "array", items: { type: "object", properties: { label: { anyOf: [{ type: "string" }, { type: "null" }] }, count: { type: "integer" } }, required: ["count", "label"], additionalProperties: false } },
      empty: { type: "object", additionalProperties: false },
    }, required: ["empty", "rows"], additionalProperties: false,
  };
  const original = structuredClone(input), output = { rows: [{ label: null, count: 1 }], empty: {} };
  const result = await mockPiClient(mockComplete(async (selected, _context, options) => {
    const payload = await options!.onPayload!({}, selected) as {text:{format:{schema:{required:string[]}}}};
    assert.deepEqual(payload.text.format.schema.required, ["rows", "empty"]);
    return { ...response(), content: [{ type: "text", text: JSON.stringify(output) }] };
  })).generate(input);
  assert.deepEqual(result, { status: "completed", output }); assert.deepEqual(input, original);
});

test("Pi accepts only a complete final JSON answer, rejects tool calls, and validates the schema locally", async () => {
  for (const content of [[], [{ type: "text" as const, text: '```json\n{"category":"delivery"}\n```' }],
    [{ type: "toolCall" as const, name: "bash", id: "c", arguments: { command: "anything" } }],
    [{ type: "toolCall" as const, name: "return_result", namespace: "foreign", id: "c", arguments: { category: "delivery" } }],
    [{ type: "text" as const, text: '{"category":"invalid"}' }]]) {
    const result = await mockPiClient(mockComplete(async () => ({ ...response(), content }))).generate(request());
    assert.ok("error" in result); assert.equal(result.error.code, "INVALID_OUTPUT");
  }
});

test("refusal, truncation, provider errors and aborts map to neutral statuses; prose alone is not a refusal signal", async () => {
  const cases = [
    { stopReason: "length", rawStopReason: "incomplete.max_output_tokens", expected: "incomplete", code: "INCOMPLETE" },
    { stopReason: "length", rawStopReason: "incomplete.content_filter", expected: "refused", code: "REFUSED" },
    { stopReason: "error", expected: "failed", code: "TRANSPORT" },
    { stopReason: "aborted", expected: "failed", code: "TRANSPORT" },
    { stopReason: "stop", expected: "failed", code: "INVALID_OUTPUT" },
    { stopReason: "deferred", expected: "incomplete", code: "INCOMPLETE" },
    { stopReason: "pending", expected: "incomplete", code: "INCOMPLETE" },
    { stopReason: "stop", rawStopReason: "refused", expected: "refused", code: "REFUSED" },
  ] as const;
  for (const example of cases) {
    const result = await mockPiClient(mockComplete(async () => ({ ...response(), stopReason: example.stopReason,
      ...("rawStopReason" in example ? { rawStopReason: example.rawStopReason } : {}), content: [{ type: "text", text: "I cannot answer." }] }))).generate(request());
    assert.equal(result.status, example.expected); assert.ok("error" in result); assert.equal(result.error.code, example.code);
    assert.equal("output" in result, false);
  }
});

test("partial responses remain in private audit, while SDK signatures, model headers and prices stay out", async () => {
  let record!: LlmRequestRecord, saved!: LlmResponseRecord;
  const selected = { ...model, baseUrl: "https://fixture.invalid/?secret=SECRET", headers: { Authorization: "SECRET" } };
  const result = await mockPiClient(mockSdk(async () => ({ model: selected, runtime: { complete: async () => ({ ...response(), stopReason: "length",
    errorMessage: "provider detail", content: [
      { type: "text", text: "partial text", textSignature: "OPAQUE" },
      { type: "thinking", thinking: "available summary", redacted: true, thinkingSignature: "OPAQUE" },
      { type: "toolCall", name: "return_result", id: "call1", arguments: { category: "other" }, thoughtSignature: "OPAQUE" },
    ],
  }) } })), { audit: async (entry) => {
    const { event, payload: r } = entry;
    if (event === "llm.request") {
      record = r;
    }
    if (event === "llm.response") {
      saved = r;
    }
  } }).generate(request());
  assert.equal(result.status, "incomplete");
  assert.match(JSON.stringify(saved), /partial text|available summary|provider detail/);
  assert.doesNotMatch(JSON.stringify([record, saved, result]), /OPAQUE|SECRET|Authorization|baseUrl|"cost"/);
});

test("structured HTTP failures map to auth/rate-limit codes with one attempt and safe diagnostics", async () => {
  for (const status of [401, 403, 429, 503]) {
    let calls = 0, saved!: LlmResponseRecord;
    const result = await mockPiClient(mockComplete(async () => {
      calls++; throw Object.assign(new Error("provider private detail"), { status, config: { key: "SECRET" } });
    }), { audit: async (entry) => { const { event, payload: r } = entry;  if (event === "llm.response") { saved = r; } } }).generate(request());
    assert.ok("error" in result);
    assert.equal(result.error.code, status === 429 ? "RATE_LIMIT" : status === 503 ? "TRANSPORT" : "AUTHENTICATION");
    assert.equal(calls, 1); assert.doesNotMatch(JSON.stringify([result, saved]), /SECRET/);
    assert.doesNotMatch(JSON.stringify(result), /provider private detail/);
  }
});

test("error codes and non-Error provider failures stay classified without serializing arbitrary objects", async () => {
  for (const [error, code] of [[{ statusCode: 403 }, "AUTHENTICATION"], [{ code: "invalid_api_key" }, "AUTHENTICATION"],
    [{ code: "rate_limit_exceeded" }, "RATE_LIMIT"], ["opaque failure", "TRANSPORT"], [null, "TRANSPORT"]] as const) {
    const result = await mockPiClient(mockComplete(async () => { throw error; })).generate(request());
    assert.ok("error" in result); assert.equal(result.error.code, code);
  }
});

test("initialization happens only after audit success and may recover on a later explicit call", async () => {
  let loads = 0;
  const transport = mockSdk(async () => {
    if (++loads === 1) throw new LlmCallError("CONFIGURATION", "private initialization detail");
    return { model, runtime: { complete: async () => response() } };
  });
  await assert.rejects(() => mockPiClient(transport, { audit: async ({ event }) => { if (event === "llm.request") { throw new Error("disk"); } } }).generate(request()));
  assert.equal(loads, 0);
  const client = mockPiClient(transport); const first = await client.generate(request());
  assert.ok("error" in first); assert.equal(first.error.code, "CONFIGURATION");
  assert.equal((await client.generate(request())).status, "completed"); assert.equal(loads, 2);
});

test("concurrent calls keep separate contexts and internal deadlines", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls: { input: string; signal: AbortSignal }[] = [];
  let started!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  const client = mockPiClient(mockComplete(async (_model, context, options) => {
    const input = context.messages[0].content as string, signal = options!.signal!;
    calls.push({ input, signal });
    if (input === "slow") {
      started();
      await new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    }
    return response();
  }));
  const slow = client.generate({ ...request(), input: "slow" });
  await entered;
  t.mock.timers.tick(150_000);
  assert.equal(calls[0].signal.aborted, false, "the slow call remains active beyond two minutes");
  assert.equal((await client.generate({ ...request(), input: "fast" })).status, "completed");
  t.mock.timers.tick(150_000);
  const expired = await slow; assert.ok("error" in expired); assert.equal(expired.error.code, "TIMEOUT");
  assert.equal(calls.length, 2); assert.notEqual(calls[0].signal, calls[1].signal);
  assert.deepEqual(calls.map(c => c.input), ["slow", "fast"]);
  assert.equal(calls[0].signal.aborted, true); assert.equal(calls[1].signal.aborted, false);
});

test("initialization shares the fixed request deadline and a late initializer cannot start inference", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let loads = 0, calls = 0, started!: () => void, finishLoad!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  const runtime: Pick<Models, "complete"> = { complete: async () => { calls++; return response(); } };
  const client = mockPiClient(mockSdk(async () => {
    if (++loads === 1) {
      started();
      await new Promise<void>(resolve => { finishLoad = resolve; });
    }
    return { model, runtime };
  }));
  const first = client.generate(request()); await entered;
  t.mock.timers.tick(300_000);
  const expired = await first; assert.ok("error" in expired); assert.equal(expired.error.code, "TIMEOUT");
  assert.equal(calls, 0);
  finishLoad(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 0, "late initialization never launches the expired request");
  assert.equal((await client.generate(request())).status, "completed");
  assert.equal(loads, 2); assert.equal(calls, 1, "only a new explicit call may try again");
});

test("generation keeps one five-minute budget across initialization and inference", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let enterLoad!: () => void, finishLoad!: () => void, enterSend!: () => void, finishSend!: (reply: AssistantMessage) => void;
  const loading = new Promise<void>(resolve => { enterLoad = resolve; });
  const sending = new Promise<void>(resolve => { enterSend = resolve; });
  let signal!: AbortSignal, calls = 0;
  const records: LlmResponseRecord[] = [];
  const transport = mockSdk(async currentSignal => {
    signal = currentSignal; enterLoad();
    await new Promise<void>(resolve => { finishLoad = resolve; });
    return { model, runtime: { complete: async (_model, _context, options) => {
      calls++; assert.equal(options!.signal, signal); assert.equal(options!.timeoutMs, 300_000);
      enterSend(); return new Promise<AssistantMessage>(resolve => { finishSend = resolve; });
    } } };
  });
  const pending = mockPiClient(transport, { audit: async (entry) => { const { event, payload: record } = entry;  if (event === "llm.response") { records.push(record); } } }).generate(request());
  await loading;
  t.mock.timers.tick(200_000);
  assert.equal(signal.aborted, false); finishLoad(); await sending;
  t.mock.timers.tick(99_999);
  assert.equal(signal.aborted, false); assert.equal(records.length, 0);
  t.mock.timers.tick(1);
  const result = await pending;
  assert.ok("error" in result); assert.equal(result.error.code, "TIMEOUT");
  assert.equal(signal.aborted, true); assert.equal(calls, 1);
  finishSend(response()); await new Promise(resolve => setImmediate(resolve));
  assert.equal(records.length, 1, "late inference cannot replace the timeout or cause a retry");
});

test("real SDK HTTP failures retain their status and do not turn placeholder usage into measured zero", async () => {
  const token = `fixture.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } })).toString("base64")}.fixture`;
  for (const status of [401, 403, 429, 503]) {
    let calls = 0, saved!: LlmResponseRecord;
    const runtime: Pick<Models, "complete"> = { complete: async (_selected, context, options) => stream(model, normalizeContext(context), {
      ...options as OpenAICodexResponsesOptions, apiKey: token,
      fetch: async () => { calls++; return new Response(JSON.stringify({ error: { message: "fixture failure" } }), {
        status, headers: { "set-cookie": "SECRET_FIXTURE" },
      }); },
    }).result() };
    const result = await mockPiClient(mockSdk(async () => ({ runtime, model })), { audit: async (entry) => { const { event, payload: r } = entry;  if (event === "llm.response") { saved = r; } } }).generate(request());
    assert.ok("error" in result);
    assert.equal(result.error.code, status === 429 ? "RATE_LIMIT" : status === 503 ? "TRANSPORT" : "AUTHENTICATION", `HTTP ${status}`);
    assert.equal(saved.diagnostics?.httpStatus, status);
    assert.equal("tokenUsage" in saved.metadata, false, "SDK's initial zero counters are not an upstream usage report");
    assert.doesNotMatch(JSON.stringify(saved), /SECRET_FIXTURE|set-cookie/);
    assert.equal(calls, 1);
  }
});

test("SDK-normalized complete() usage is ignored unless raw terminal SSE usage was observed", async () => {
  for (const stopReason of ["stop", "error"] as const) {
    let saved!: LlmResponseRecord;
    const result = await mockPiClient(mockComplete(async () => ({ ...response(), stopReason })), {
      audit: async (entry) => { const { event, payload: r } = entry;  if (event === "llm.response") { saved = r; } },
    }).generate(request());
    assert.equal(result.status, stopReason === "stop" ? "completed" : "failed");
    assert.equal("tokenUsage" in saved.metadata, false);
  }
});

test("raw terminal SSE token usage preserves presence, explicit zeros and reasoning subsets for generate", async () => {
  const token = `fixture.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } })).toString("base64")}.fixture`;
  const usage = { input_tokens: 18, output_tokens: 6, total_tokens: 24,
    input_tokens_details: { cached_tokens: 0, cache_write_tokens: 3 }, output_tokens_details: { reasoning_tokens: 4 } };
  let saved!: LlmResponseRecord, calls = 0;
  const runtime: Pick<Models, "complete"> = { complete: async (_selected, context, options) => stream(model, normalizeContext(context), {
    ...options as OpenAICodexResponsesOptions, apiKey: token,
  }).result() };
  const item = { id: "msg", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: '{"category":"delivery"}', annotations: [] }] };
  const transport = mockSdk(async () => ({ runtime, model }), async () => { calls++; return new Response([
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: "resp_raw", model: model.id, status: "completed", output: [item], usage } },
  ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } }); });
  const result = await mockPiClient(transport, { audit: async (entry) => { const { event, payload: r } = entry;  if (event === "llm.response") { saved = r; } } }).generate(request());
  assert.equal(calls, 1); assert.equal(result.status, "completed");
  assert.deepEqual(saved.metadata.tokenUsage, { inputTokens: 18, outputTokens: 6, cacheReadTokens: 0, cacheWriteTokens: 3, reasoningTokens: 4 });
  assert.equal("totalTokens" in saved.metadata.tokenUsage!, false);
});

for (const issue of ["observation limit", "invalid UTF-8 in an ignored SSE comment"] as const) {
  test(`usage observation failure preserves the SDK business result: ${issue}`, async () => {
    const token = `fixture.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } })).toString("base64url")}.fixture`;
    const runtime: Pick<Models, "complete"> = { complete: async (_selected, context, options) => stream(model, normalizeContext(context), {
      ...options as OpenAICodexResponsesOptions, apiKey: token,
    }).result() };
    const item = { id: "msg", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: '{"category":"delivery"}', annotations: [] }] };
    const frames = [{ type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id: "resp", status: "completed", model: model.id, output: [item], usage: { input_tokens: 1, output_tokens: 2 } } }]
      .map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
    const prefix = issue === "observation limit" ? Buffer.from(`: ${"x".repeat(10_000_000)}\n\n`) : Buffer.from([58, 32, 255, 10, 10]);
    let saved!: LlmResponseRecord, calls = 0;
    const client = mockPiClient(mockSdk(async () => ({ runtime, model }), async () => {
      calls++; return new Response(Buffer.concat([prefix, Buffer.from(frames)]), { headers: { "Content-Type": "text/event-stream" } });
    }), { audit: async (entry) => { const { event, payload: record } = entry;  if (event === "llm.response") { saved = record; } } });
    assert.deepEqual(await client.generate(request()), { status: "completed", output: { category: "delivery" } });
    assert.equal(calls, 1); assert.equal(saved.metadata.tokenUsage, undefined);
    assert.ok(saved.diagnostics?.tokenUsageObservationError);
  });
}

test("real Pi request construction matches the audit record using injected HTTP and fake auth only", async () => {
  const token = `fixture.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } })).toString("base64")}.fixture`;
  let calls = 0, recorded!: LlmRequestRecord;
  const runtime: Pick<Models, "complete"> = { complete: async (_selected, context, options) => stream(model, normalizeContext(context), {
    ...options as OpenAICodexResponsesOptions, apiKey: token,
    fetch: async () => { calls++; return new Response(JSON.stringify({ error: { message: "offline fixture" } }), { status: 400 }); },
    onPayload: async (payload, selected) => {
      const p = await options!.onPayload!(payload, selected) as Record<string, unknown>;
      assert.ok(recorded.operation === "generate");
      assert.equal(p.instructions, recorded.request.instructions);
      const messages = p.input as {role:string; content:{type:string;text:string}[]}[];
      assert.equal(messages.find(m => m.role === "user")!.content.find(c => c.type === "input_text")!.text, recorded.request.input);
      assert.deepEqual(p.tools, []); assert.deepEqual(p.text, recorded.parameters.text);
      assert.equal(p.parallel_tool_calls, false); assert.equal(p.tool_choice, "none");
      return p;
    },
  }).result() };
  const client = mockPiClient(mockSdk(async () => ({ runtime, model })), { audit: async (entry) => { const { event, payload: r } = entry;  if (event === "llm.request") { recorded = r; } } });
  const result = await client.generate(request()); assert.equal(calls, 1); assert.equal(result.status, "failed");
});
