/** Host-selected model routing and separate audit surfaces, through synthetic local transport. */
import { createClient } from "@lychee-tools/contract";
import { testAuditScope } from "./fixtures/audit-scope.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Ajv } from "ajv";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { createLlmService, createChatService, type LlmModelConfig, type LlmAuditEntry, type LlmChatAuditEntry, type LlmRequestRecord, type LlmResponseRecord } from "../index.ts";
import { loadCodexRuntime } from "../pi/runtime.ts";
import { emptyCredentials } from "./fixtures/credentials.ts";
import { mockLlmHttp, jsonResponse, sse } from "./fixtures/http.ts";
import { chatRequest, chatEvents, reasoningItem, textItem, openChat, mockChatHttp } from "./fixtures/chat.ts";

const luna = "gpt-6-luna", terra = "gpt-6.1-terra";
const schema = { type: "object" as const, properties: {}, required: [], additionalProperties: false as const };
test("concurrent auxiliary and native chat calls use their bound models, distinct provenance, and only explicit calls", async t => {
  const http = await mockLlmHttp(t, body => {
    if (body.text) {
      assert.equal(body.model, luna); assert.deepEqual(body.reasoning, { effort: "medium", summary: "auto" });
      assert.equal(body.text.format.strict, true); assert.deepEqual(body.text.format.schema, schema);
      if (!body.tools.length) {
        assert.equal(body.instructions, "Synthetic");
        assert.deepEqual(body.input, [{ role: "user", content: [{ type: "input_text", text: "fixture" }] }]);
        return jsonResponse({});
      }
      return sse({ type: "response.completed", response: { id: "search", model: luna, status: "completed", output: [
        { type: "web_search_call", id: "ws_one", status: "completed", action: { type: "search", query: "synthetic" } }, textItem("{}"),
      ] } });
    }
    assert.equal(body.model, terra);
    assert.deepEqual(body.reasoning, { effort: "high", summary: "auto" });
    const native = body as unknown as { include: unknown; stream: unknown; store: unknown; parallel_tool_calls: unknown };
    assert.deepEqual(native.include, ["reasoning.encrypted_content"]);
    assert.equal(native.stream, true); assert.equal(native.store, false); assert.equal(native.parallel_tool_calls, true);
    return sse(...chatEvents([reasoningItem(), textItem()], false, terra));
  }, [luna, terra]);
  const before: LlmRequestRecord[] = [], after: LlmResponseRecord[] = [], audit: LlmChatAuditEntry[] = [];
  const options = { credentials: http.credentials, timeoutMs: 300_000 };
  const chatService = createChatService({ ...options, model: { id: terra, thinking: "high" } });
  const llmService = createLlmService({ ...options, model: { id: luna, thinking: "medium" } });
  const ajv = new Ajv({ strict: true, ownProperties: true });
  const validators = {
    "chat.request": ajv.compile(chatService.audits["chat.request"].payloadSchema),
    "chat.response": ajv.compile(chatService.audits["chat.response"].payloadSchema),
    "llm.request": ajv.compile(llmService.audits["llm.request"].payloadSchema),
    "llm.response": ajv.compile(llmService.audits["llm.response"].payloadSchema),
  };
  // Match the retention boundary: validate and reduce JSON, not in-memory adapter objects.
  const retained = <E extends LlmAuditEntry | LlmChatAuditEntry>(entry: E): E => {
    const saved: E = JSON.parse(JSON.stringify(entry));
    const validate = validators[saved.event];
    assert.ok(validate(saved.payload), JSON.stringify(validate.errors));
    return saved;
  };
  await using chatScope = testAuditScope<LlmChatAuditEntry>(async entry => { audit.push(retained(entry)); });
  await using chat = await createClient({ service: chatService, scope: chatScope, source: "chat" });
  await using llmScope = testAuditScope<LlmAuditEntry>(async entry => {
    const { event, payload } = retained(entry);
    if (event === "llm.request") before.push(payload);
    else after.push(payload);
  });
  await using auxiliary = await createClient({ service: llmService, scope: llmScope, source: "llm" });
  for (let round=0; round<2; round++) {
    const results=await Promise.all([chat.chat(chatRequest()),auxiliary.generate({instructions:"Synthetic",input:"fixture",outputSchema:schema}),
      auxiliary.search({query:"synthetic",outputSchema:schema})]);
    assert(results.every(result=>result.status==="completed"), JSON.stringify(results));
  }
  assert.equal(http.calls,6);assert.equal(before.length,4);assert.equal(after.length,4);assert.equal(audit.length,4);
  assert.equal(http.requests.filter(body=>body.model===terra).length,2);
  for(const record of before) {
    const response=after.find(row=>row.callId===record.callId)!;
    assert.equal(response.operation, record.operation);
    assert.equal(response.metadata.model,luna);assert.equal(response.metadata.provider,"openai-codex");
    assert.equal(record.model,luna);assert.equal(record.parameters.reasoningEffort,"medium");assert.equal(record.parameters.maxRetries,0);
  }
  for(const row of audit) {
    if(row.event==="chat.request") {assert.equal(row.payload.provider,"openai-codex");assert.equal(row.payload.model,terra);}
    else assert.equal(row.payload.status,"completed");
  }
  assert.doesNotMatch(JSON.stringify(audit),/opaque-test-only|Synthetic question/);
  const llmTotals = await llmService.summarizeAudit((async function* () {
    for (const payload of before) yield { event: "llm.request", payload } as const;
    for (const payload of after) yield { event: "llm.response", payload } as const;
  })());
  assert.deepEqual(llmTotals, {
    tokenUsage: { requests: 4, incompleteRequests: 4, inputTokens: 30, outputTokens: 6, cacheReadTokens: 10, cacheWriteTokens: 0, reasoningTokens: 0 },
    webSearchUsage: { searchCalls: 2, incompleteRequests: 0 },
  });
  assert.deepEqual(await chatService.summarizeAudit((async function* () { yield* audit; })()), {
    tokenUsage: { requests: 2, incompleteRequests: 2, inputTokens: 34, outputTokens: 18, cacheReadTokens: 6, cacheWriteTokens: 0, reasoningTokens: 8 },
    webSearchUsage: { searchCalls: 0, incompleteRequests: 0 },
  });
});

test("the built-in Terra model preserves the Codex endpoint, limits and thinking policy offline", async t => {
  const http = await mockLlmHttp(t, () => assert.fail("metadata lookup must stay offline"));
  const { model } = await loadCodexRuntime(terra, new AbortController().signal, http.credentials);
  assert.deepEqual({ id: model.id, provider: model.provider, api: model.api, name: model.name, baseUrl: model.baseUrl,
    reasoning: model.reasoning, input: model.input, contextWindow: model.contextWindow, maxTokens: model.maxTokens },
  { id: terra, provider: "openai-codex", api: "openai-codex-responses", name: "GPT-6.1 Terra", baseUrl: "https://chatgpt.com/backend-api",
    reasoning: true, input: ["text", "image"], contextWindow: 500000, maxTokens: 128000 });
  assert.deepEqual(model.cost, { input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25,
    tiers: [{ inputTokensAbove: 272000, input: 2, output: 7.5, cacheRead: 0.1, cacheWrite: 2.5 }] });
  assert.deepEqual(model.thinkingLevelMap, { off: "none", minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" });
  assert.deepEqual(getSupportedThinkingLevels(model), ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(model.inputLimits, { images: { resize: { maxWidth: 2000, maxHeight: 2000, maxBytes: 4718592, jpegQuality: 80 } } });
  await assert.rejects(loadCodexRuntime("other", new AbortController().signal, http.credentials), { code: "CONFIGURATION" });
  assert.equal(http.calls, 0);
});


test("Service factories reject invalid model configuration synchronously without credential or HTTP work", t => {
  const credentials = emptyCredentials();
  const read = t.mock.method(credentials, "read", async () => assert.fail("Configuration must not resolve credentials"));
  const fetch = t.mock.method(globalThis, "fetch", async () => assert.fail("Configuration must stay offline"));
  for (const factory of [createLlmService, createChatService]) {
    const reject = (options: unknown, message: RegExp) =>
      assert.throws(() => Reflect.apply(factory, undefined, [options]), { code: "CONFIGURATION", message });
    reject({ credentials }, /model.*id and thinking/);
    reject({ credentials, model: { id: "other", thinking: "low" } }, /model\.id.*openai-codex/);
    reject({ credentials, model: { id: luna } }, /model\.thinking/);
    reject({ credentials, model: { id: terra, thinking: "extreme" } }, /model\.thinking/);
    reject({ credentials, model: { id: "gpt-6.1-sol", thinking: "off" } }, /model\.thinking.*gpt-6\.1-sol/);
    reject({ credentials, model: { id: luna, get thinking() { return assert.fail("Must not invoke getter"); } } }, /model.*id and thinking/);
    reject({ credentials, model: { id: luna, thinking: "low", provider: "other" } }, /model.*id and thinking/);
  }
  assert.equal(read.mock.callCount(), 0);
  assert.equal(fetch.mock.callCount(), 0);
});

test("Services snapshot distinct selections and send the resolved native thinking effort", async t => {
  const priorLuna = "gpt-5.6-luna";
  const http = await mockLlmHttp(t, body => {
    if (!body.text) {
      assert.equal(body.model, priorLuna);
      assert.equal(body.reasoning?.effort, "low");
      return sse(...chatEvents([textItem()], false, priorLuna));
    }
    assert.equal(body.reasoning?.effort, body.model === terra ? "none" : "low");
    if (!body.tools.length) return jsonResponse({}, body.model);
    return sse({ type: "response.completed", response: { id: "lookup", model: body.model, status: "completed", output: [
      { type: "web_search_call", id: "ws_one", status: "completed", action: { type: "search", query: "synthetic" } }, textItem("{}"),
    ] } });
  }, [priorLuna, terra]);
  const options: { credentials: typeof http.credentials; model: LlmModelConfig; timeoutMs: number } = {
    credentials: http.credentials, model: { id: terra, thinking: "off" }, timeoutMs: 300_000,
  };
  const auxiliary = createLlmService(options);
  // Overwrite the original configuration before creating a client; the first Service must retain both values.
  options.model = { id: priorLuna, thinking: "minimal" };
  const other = createLlmService(options), conversation = createChatService(options);
  const audit: LlmRequestRecord[] = [], responses: LlmResponseRecord[] = [], chatAudit: LlmChatAuditEntry[] = [];
  const save = async ({event, payload}: LlmAuditEntry) => {
    if (event === "llm.request") audit.push(payload);
    else responses.push(payload);
  };
  await using llmScope = testAuditScope(save);
  await using chatScope = testAuditScope<LlmChatAuditEntry>(async entry => { chatAudit.push(entry); });
  await using first = await createClient({ service: auxiliary, scope: llmScope, source: "auxiliary" });
  await using second = await createClient({ service: other, scope: llmScope, source: "other" });
  await using chat = await createClient({ service: conversation, scope: chatScope, source: "chat" });
  const generate = { instructions: "Synthetic", input: "fixture", outputSchema: schema };
  const results = await Promise.all([first.generate(generate), second.generate(generate),
    first.search({ query: "synthetic", outputSchema: schema }), chat.chat(chatRequest())]);
  assert.ok(results.every(result => result.status === "completed"), JSON.stringify(results));
  assert.equal(http.calls, 4);
  assert.deepEqual(audit.map(row => [row.model, row.parameters.reasoningEffort, row.operation]).sort(), [
    [priorLuna, "low", "generate"], [terra, "none", "generate"], [terra, "none", "search"],
  ]);
  assert.equal(responses.length, 3);
  for (const row of audit) assert.equal(responses.find(response => response.callId === row.callId)?.metadata.model, row.model);
  assert.equal(chatAudit.find(row => row.event === "chat.request")?.payload.model, priorLuna);
});

test("wrong response model fails closed rather than relabeling or replaying output", async t => {
  const http=await mockChatHttp(t,()=>sse(...chatEvents([reasoningItem(),textItem()],false,luna)));
  const audit: LlmChatAuditEntry[]=[];
  const chat=await openChat(t, async entry=>{audit.push(entry);}, http.credentials);
  const reply=await chat.chat(chatRequest());
  assert(reply.status==="failed"&&reply.error.code==="INVALID_OUTPUT");
  assert.equal(http.calls,1);assert.equal(audit.length,2);
  assert.doesNotMatch(JSON.stringify(audit),/opaque-test-only/);
});
