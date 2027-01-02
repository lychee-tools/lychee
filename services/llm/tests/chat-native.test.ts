/** Real Chat Service + synthetic OAuth and HTTP; no outside requests. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatRequest } from "../index.ts";
import { sse, fixtureToken } from "./fixtures/http.ts";
import { chatRequest, chatEvents, eventStream, reasoningItem, textItem, toolItem, sumTool, mockChatHttp, openChat, type ChatResponseAudit } from "./fixtures/chat.ts";

test("ordered native output and complete input replay stay separate from durable metadata", async t => {
  const initial = [reasoningItem(), textItem("checking", "msg_comment"), toolItem(), toolItem('{"a":"4","extra":true}', "fc_bad", "call_bad")];
  const wire = await mockChatHttp(t, () => sse(...chatEvents(wire.calls === 1 ? initial : [textItem("complete", "msg_final")], true)));
  const audits: ChatResponseAudit[] = [];
  const request = { ...chatRequest(), instructions: "Synthetic system", tools: [sumTool] };
  const chat = await openChat(t, async ({ event, payload }) => { if (event === "chat.response") audits.push(payload); }, wire.credentials);
  const first = await chat.chat(request);
  assert(first.status === "completed");
  assert.deepEqual(structuredClone(first.output), initial);
  assert.deepEqual(audits[0].tokenUsage, { inputTokens: 17, outputTokens: 9, cacheReadTokens: 3, reasoningTokens: 4 });
  assert.equal(wire.calls, 1, "the native service never invokes tools or retries");
  const results = [
    { type: "function_call_output" as const, call_id: "call_one", output: JSON.stringify({ status: "completed", result: { value: 5, warning: false }, review: { decision: "approve" } }) },
    { type: "function_call_output" as const, call_id: "call_bad", output: JSON.stringify({ status: "failed", result: { code: "INVALID_ARGUMENT" }, review: { decision: "reject", reason: "" } }) },
  ];
  const replay = JSON.parse(JSON.stringify([...request.input, ...first.output, ...results, { role: "user", content: "Finish" }]));
  assert.equal((await (await openChat(t, undefined, wire.credentials)).chat({ instructions: request.instructions, input: replay, tools: [] })).status, "completed");
  assert.equal(wire.requests[1].instructions, "Synthetic system");
  assert.deepEqual(wire.requests[1].input, replay);
  assert.deepEqual(wire.requests[1].tools, []);
  assert.doesNotMatch(JSON.stringify(audits), /Synthetic system|checking|opaque-test-only|INVALID_ARGUMENT|fixture\.ey/);
});

test("native text part boundaries survive decoding; item completion arrival does not reorder output", async t => {
  const item = { ...textItem("one"), content: [...textItem("one").content, ...textItem("two 🦊").content] };
  const events = chatEvents([item, textItem("other", "msg_other")], true);
  [events[1], events[2]] = [events[2], events[1]];
  const httpFixture = await mockChatHttp(t, () => sse(...events));
  const result = await (await openChat(t, undefined, httpFixture.credentials)).chat(chatRequest());
  assert(result.status === "completed");
  assert.deepEqual(structuredClone(result.output), [item, textItem("other", "msg_other")]);
});

test("SSE supports UTF-8 byte splits, CRLF, comments, multiline data and final EOF frame", async t => {
  const text = eventStream(chatEvents([textItem("你好 🦊")]), "\r\n\r\n").replace('data: {"type":', ': heartbeat\r\nevent: message\r\ndata: {\r\ndata: "type":').trimEnd();
  const bytes = new TextEncoder().encode(text);
  const httpFixture = await mockChatHttp(t, () => new Response(new ReadableStream({ start(controller) { for (const byte of bytes) controller.enqueue(Uint8Array.of(byte)); controller.close(); } })));
  assert.equal((await (await openChat(t, undefined, httpFixture.credentials)).chat(chatRequest())).status, "completed");
});

const noIdCall = { type: "function_call", call_id: "call_one", name: "sum", arguments: '{"a":2,"b":3}', status: "completed" };
const addedCall = (item: object) => ({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "", status: "in_progress" } });
test("streamed function calls are associated by index without fabricating an optional id", async t => {
  let events: unknown[] = [];
  const httpFixture = await mockChatHttp(t, () => sse(...events));
  const client = await openChat(t, undefined, httpFixture.credentials);
  for (const [added, completed, terminal, expected] of [
    [noIdCall, noIdCall, [noIdCall], noIdCall],
    [noIdCall, noIdCall, [], noIdCall],
    [toolItem(), noIdCall, [noIdCall], noIdCall],
    [noIdCall, toolItem(), [noIdCall], noIdCall],
    [noIdCall, noIdCall, [toolItem()], toolItem()],
  ] as const) {
    const [created, done, end] = chatEvents([completed]);
    assert("response" in end);
    events = [created, addedCall(added), done, { ...end, response: { ...end.response, output: terminal } }];
    const result = await client.chat({ ...chatRequest(), tools: [sumTool] });
    assert(result.status === "completed");
    assert.deepEqual(structuredClone(result.output), [expected]);
  }
});

const invalidCases: Record<string, { events: unknown[]; request?: ChatRequest }> = {
  duplicateIndex: { events: (() => { const e = chatEvents(); return [e[0], e[1], e[1], e[2]]; })() },
  indexGap: { events: [{ type: "response.created", response: { id: "resp_one" } }, { type: "response.output_item.done", output_index: 1, item: textItem() }, ...chatEvents().slice(-1).map(e => ({ ...e, response: { id: "resp_one", status: "completed", output: [] } }))] },
  wrongIdentity: { events: [{ type: "response.created", response: { id: "different" } }, ...chatEvents().slice(1)] },
  malformedTerminalStatus: { events: [{ type: "response.completed", response: { id: "resp_one", status: { toString: null, valueOf: null }, output: [textItem()] } }] },
  conflictingOutput: { events: [...chatEvents().slice(0, 2), { type: "response.completed", response: { id: "resp_one", status: "completed", output: [textItem("changed")] } }] },
  duplicateTerminal: { events: [...chatEvents(), ...chatEvents().slice(-1)] },
  startedButUnfinished: { events: [...chatEvents().slice(0, 2), { type: "response.output_item.added", output_index: 1, item: { ...toolItem(), status: "in_progress" } }, ...chatEvents().slice(-1)] },
  unclosedInEmptyTerminal: { events: [...chatEvents().slice(0, 2), { type: "response.output_item.added", output_index: 1, item: { ...toolItem(), status: "in_progress" } }, ...chatEvents(undefined, true).slice(-1)] },
  deltaIdentityConflict: { events: [chatEvents()[0], { type: "response.output_text.delta", output_index: 0, item_id: "foreign", delta: "partial" }, ...chatEvents().slice(1)] },
  lateDelta: { events: [...chatEvents().slice(0, 2), { type: "response.output_text.delta", output_index: 0, item_id: "msg_one", delta: "too late" }, ...chatEvents().slice(-1)] },
  unknownItem: { events: chatEvents([{ type: "web_search_call", id: "ws_a", status: "completed" }]) },
  incompleteItem: { events: chatEvents([{ ...textItem(), status: "in_progress" }]) },
  forgedRole: { events: chatEvents([{ ...textItem(), role: "system" }]) },
  incompleteTool: { events: chatEvents([{ ...toolItem(), status: "in_progress" }]), request: { ...chatRequest(), tools: [sumTool] } },
  duplicateProtocolCall: { events: chatEvents([toolItem(), toolItem('{"a":1,"b":2}', "fc_other")]), request: { ...chatRequest(), tools: [sumTool] } },
  duplicateCallWithoutItemId: { events: chatEvents([noIdCall, noIdCall], true) },
  missingFunctionCallId: { events: chatEvents([{ ...noIdCall, call_id: undefined }]) },
  missingMessageItemId: { events: chatEvents([{ ...textItem(), id: undefined }]) },
  conflictingStreamCallId: { events: [addedCall({ ...noIdCall, call_id: "different_call" }), ...chatEvents([noIdCall])] },
  conflictingStreamItemId: { events: [addedCall({ ...noIdCall, id: "different_item" }), ...chatEvents([toolItem()])] },
  conflictingTerminalItemId: { events: [...chatEvents([toolItem()]).slice(0, -1), ...chatEvents([toolItem(undefined, "different_item")]).slice(-1)] },
};
for (const [label, scenario] of Object.entries(invalidCases)) test(`native chat rejects ${label}`, async t => {
  const state = await mockChatHttp(t, () => sse(...scenario.events));
  const result = await (await openChat(t, undefined, state.credentials)).chat(scenario.request ?? chatRequest());
  assert.ok(result.status === "failed", JSON.stringify(result)); assert.equal(result.error.code, "INVALID_OUTPUT"); assert.equal(state.calls, 1);
});


test("a native call ID or item ID may not be reused across request history", async t => {
  let item = toolItem('{"a":2,"b":3}', "fc_new", "old");
  const state = await mockChatHttp(t, () => sse(...chatEvents([item])));
  const request: ChatRequest = { ...chatRequest(), input: [...chatRequest().input,
    { type: "function_call", id: "fc_old", call_id: "old", name: "sum", arguments: '{"a":1,"b":1}' },
    { type: "function_call_output", call_id: "old", output: '{"status":"completed","result":2}' },
  ], tools: [sumTool] };
  const client = await openChat(t, undefined, state.credentials);
  for (const duplicate of [item, toolItem('{"a":1,"b":1}', "fc_old", "new")]) {
    item = duplicate;
    const result = await client.chat(request);
    assert(result.status === "failed" && result.error.code === "INVALID_OUTPUT");
  }
  assert.equal(state.calls, 2);
});

for (const [label, response, expected] of [
  ["refusal", { id: "resp_one", status: "completed", output: [{ ...textItem(), content: [{ type: "refusal", refusal: "no" }] }] }, "refused"],
  ["incomplete", { id: "resp_one", status: "incomplete", output: [], incomplete_details: { reason: "max_output_tokens" } }, "incomplete"],
  ["failed", { id: "resp_one", status: "failed", output: [], error: { message: fixtureToken } }, "failed"],
] as const) test(`native ${label} never exposes partial tools as success`, async t => {
  const httpFixture = await mockChatHttp(t, () => sse({ type: "response.completed", response })); const audit: ChatResponseAudit[] = [];
  const result = await (await openChat(t, async ({ event, payload }) => { if (event === "chat.response") audit.push(payload); }, httpFixture.credentials)).chat(chatRequest());
  assert.equal(result.status, expected); assert.equal("output" in result, false); assert.equal(JSON.stringify(audit).includes(fixtureToken), false);
});

test("invalid token usage does not override Chat refusal or completion", async t => {
  let respond!: () => Response;
  const httpFixture = await mockChatHttp(t, () => respond());
  const records: ChatResponseAudit[] = [];
  const client = await openChat(t, async ({ event, payload }) => { if (event === "chat.response") records.push(payload); }, httpFixture.credentials);
  for (const [status, output, usage] of [
    ["refused", [{ ...textItem(), content: [{ type: "refusal", refusal: "synthetic refusal" }] }], { input_tokens: -1, output_tokens: 2 }],
    ["completed", [textItem()], { input_tokens: 1, output_tokens: 2, input_tokens_details: { cached_tokens: 3 } }],
    ["completed", [textItem()], { input_tokens: Number.MAX_SAFE_INTEGER, output_tokens: 1 }],
  ] as const) {
    respond = () => sse({ type: "response.completed", response: { id: "resp_one", status: "completed", output, usage } });
    const result = await client.chat(chatRequest());
    assert.equal(result.status, status);
    if ("error" in result) assert.equal(result.error.code, "REFUSED");
    assert.equal(records.at(-1)?.status, status);
    assert.equal(records.at(-1)?.tokenUsage, undefined);
  }
});

test("stream truncation is incomplete and transport corruption/overflow terminate without retries", async t => {
  let respond = () => sse({ type: "response.created", response: { id: "resp_one" } });
  const state = await mockChatHttp(t, () => respond());
  assert.equal((await (await openChat(t, undefined, state.credentials)).chat(chatRequest())).status, "incomplete");
  respond = () => sse(...chatEvents([toolItem()]).slice(0, -1));
  assert.equal((await (await openChat(t, undefined, state.credentials)).chat({ ...chatRequest(), tools: [sumTool] })).status, "incomplete");
  for (const body of ["data: {bad json}\n\n", ":" + "x".repeat(10_000_000), new Uint8Array([0xff])]) {
    respond = () => new Response(body, { headers: { "Content-Type": "text/event-stream" } }); const result = await (await openChat(t, undefined, state.credentials)).chat(chatRequest());
    assert.ok(result.status === "failed" && result.error.code === "TRANSPORT");
  }
  assert.equal(state.calls, 5);
});

test("credential echoes fail instead of corrupting opaque replay; HTTP diagnostics are bounded and redacted", async t => {
  let respond = () => sse(...chatEvents([textItem(fixtureToken)]));
  const state = await mockChatHttp(t, () => respond()), audit: ChatResponseAudit[] = [];
  const client = await openChat(t, async ({ event, payload }) => { if (event === "chat.response") audit.push(payload); }, state.credentials);
  assert.equal((await client.chat(chatRequest())).status, "failed");
  respond = () => new Response(fixtureToken + "x".repeat(30_000), { status: 429 });
  const result = await client.chat(chatRequest()); assert.ok(result.status === "failed" && result.error.code === "RATE_LIMIT");
  assert.equal(state.calls, 2); assert.equal(JSON.stringify(audit).includes(fixtureToken), false); assert.ok(JSON.stringify(audit).length < 20_000);
});

test("HTTP error clipping never adds provider diagnostics to chat audit", async t => {
  const httpFixture = await mockChatHttp(t, () => new Response("x".repeat(16_383) + "🦊tail", { status: 429 }));
  const records: ChatResponseAudit[] = [], client = await openChat(t, async ({ event, payload }) => { if (event === "chat.response") records.push(payload); }, httpFixture.credentials);
  const result = await client.chat(chatRequest());
  assert(result.status === "failed" && result.error.code === "RATE_LIMIT" && result.error.message.isWellFormed());
  assert.equal("diagnostics" in records[0], false);
  assert.doesNotMatch(JSON.stringify(records), /🦊tail|xxxxx/);
});

test("native error codes, rather than free text, classify rate limits and authentication", async t => {
  let event: unknown = {};
  const state = await mockChatHttp(t, () => sse(event));
  for (const [code, expected] of [["rate_limit_exceeded", "RATE_LIMIT"], ["invalid_api_key", "AUTHENTICATION"], ["server_error", "TRANSPORT"]]) {
    for (const terminal of [false, true]) {
      event = terminal ? { type: "response.failed", response: { id: "resp_one", status: "failed", output: [], error: { code, message: "rate limit authentication" } } }
        : { type: "error", code, message: "rate limit authentication" };
      const result = await (await openChat(t, undefined, state.credentials)).chat(chatRequest()); assert.ok(result.status === "failed"); assert.equal(result.error.code, expected);
    }
  }
  assert.equal(state.calls, 6);
});

test("bare CR framing and a long split comment are consumed without rebuilding a growing prefix", async t => {
  const raw = ":" + "x".repeat(50_000) + "\r\r" + eventStream(chatEvents(), "\r\r");
  const httpFixture = await mockChatHttp(t, () => new Response(new ReadableStream({ start(controller) {
    const bytes = new TextEncoder().encode(raw);
    for (let offset = 0; offset < bytes.length; offset += 7) controller.enqueue(bytes.subarray(offset, offset + 7));
    controller.close();
  } })));
  assert.equal((await (await openChat(t, undefined, httpFixture.credentials)).chat(chatRequest())).status, "completed");
});

test("native chat forwards optional-root, open and negation schemas without enabling strict", async t => {
  const submitted: unknown[] = [];
  const state = await mockChatHttp(t, body => {
    submitted.push(...body.tools);
    return sse(...chatEvents([textItem("Synthetic response")]));
  });
  const client = await openChat(t, undefined, state.credentials);
  const schemas = [
    { type: "object", properties: { a: { type: "number" } }, required: [], additionalProperties: false },
    { type: "object", properties: {}, required: [], additionalProperties: true },
    { type: "object", properties: { a: { type: "number", not: { const: 0 } } }, required: ["a"], additionalProperties: false },
  ];
  const expected = schemas.map(parameters => ({ type: sumTool.type, name: sumTool.name, description: sumTool.description, parameters }));
  for (const strict of [undefined, true, false]) for (const tool of expected) {
    const declaration = strict === undefined ? tool : { ...tool, strict };
    assert.equal((await client.chat({ ...chatRequest(), tools: [declaration] })).status, "completed");
  }
  assert.equal(state.calls, expected.length * 3);
  assert.deepEqual(submitted, [...expected, ...expected, ...expected]);
});

test("omitted, true and false strict hints all select the same compatible or projected declaration", async t => {
  const submitted: unknown[] = [];
  const state = await mockChatHttp(t, body => {
    submitted.push(...body.tools);
    return sse(...chatEvents());
  });
  const client = await openChat(t, undefined, state.credentials);
  const { strict: _fixtureStrict, ...tool } = sumTool;
  void _fixtureStrict;
  // An unsupported string constraint is dropped; the authored schema remains unchanged.
  const projected = { ...tool, parameters: { ...tool.parameters, properties: { ...tool.parameters.properties, a: { type: "string", pattern: "^(?=a)" } } } };
  for (const strict of [undefined, true, false]) for (const declaration of [tool, projected]) {
    const request = strict === undefined ? declaration : { ...declaration, strict };
    assert.equal((await client.chat({ ...chatRequest(), tools: [request] })).status, "completed");
  }
  assert.equal(state.calls, 6);
  const pair = [{ ...tool, strict: true }, { ...projected, strict: true, parameters: {
    ...projected.parameters, properties: { ...tool.parameters.properties, a: { type: "string" } },
  } }];
  assert.deepEqual(submitted, [...pair, ...pair, ...pair]);
});
