import assert from "node:assert/strict";
import test from "node:test";
import { readSearchResponse } from "../pi/search-response.ts";
import { createResponsesUsageObserver, observingUsageFetch } from "../pi/usage.ts";

const search = { type: "web_search_call", id: "search-1", status: "completed", action: { type: "search", queries: ["fixture"] } };
const answer = { type: "message", id: "answer-1", role: "assistant", status: "completed",
  content: [{ type: "output_text", text: '{"ok":true}' }] };
const end = (output: unknown[] = [search, answer]) => ({ type: "response.completed", response: {
  id: "response-1", status: "completed", output, usage: { input_tokens: 10, output_tokens: 3,
    input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 }, output_tokens_details: { reasoning_tokens: 1 } },
} });
const sse = (...events: unknown[]) => events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
async function read(body: string) {
  return readSearchResponse(new Response(body, { headers: { "content-type": "text/event-stream" } }), new AbortController().signal);
}

for (const [name, body] of Object.entries({
  "unknown action": sse(end([{ ...search, action: { type: "new_provider_action" } }, answer])),
  "missing tool id": sse(end([{ ...search, id: "" }, answer])),
  "unattributed progress": sse({ type: "response.web_search_call.completed" }, end()),
  "duplicate terminal": sse(end(), end()),
  "trailing malformed frame": sse(end()) + "data: broken\n\n",
  "malformed output": sse({ type: "response.output_item.done", item: search }, { ...end(), response: { ...end().response, output: null } }),
  "duplicate final id": sse(end([search, search, answer])),
})) {
  test(`unverifiable search evidence stays incomplete: ${name}`, async () => {
    const result = await read(body);
    assert.notEqual(result.webSearchUsage?.complete, true);
    if (["duplicate terminal", "trailing malformed frame", "malformed output", "duplicate final id"].includes(name)) {
      assert.equal(result.status, "failed"); assert.equal(result.webSearchUsage?.searchCalls, 1);
    }
  });
}

test("empty terminals without response binding cannot complete prior search evidence", async () => {
  const done = { type: "response.output_item.done", item: search };
  const reply = await read(sse(done, end([])));
  assert.ok(reply.status === "failed" && reply.error.code === "INVALID_OUTPUT");
  assert.deepEqual(reply.webSearchUsage, { searchCalls: 1, complete: false });
  assert.equal((await read(sse(end([])))).webSearchUsage, undefined);
  assert.equal((await read(sse({ type: "response.created", response: { id: "response-1" } }, end([])))).webSearchUsage, undefined);
  const created = { type: "response.created", response: { id: "response-1" } };
  assert.deepEqual((await read(sse(done, created, end([])))).webSearchUsage, { searchCalls: 1, complete: false });
  const bound = await read(sse(created, done,
    { type: "response.output_item.done", item: answer }, end([])));
  assert.equal(bound.status, "completed");
  assert.deepEqual(bound.webSearchUsage, { searchCalls: 1, complete: true });
  const unlinked = await read(sse(done, end([{ ...search, id: "other-search" }, answer])));
  assert.equal(unlinked.status, "completed");
  assert.deepEqual(unlinked.webSearchUsage, { searchCalls: 2, complete: false });
  assert.deepEqual((await read(sse(end([answer])))).webSearchUsage, { searchCalls: 0, complete: true });
});

test("generation usage observation rejects foreign or repeated terminal responses", async () => {
  for (const events of [
    [{ type: "response.created", response: { id: "other" } }, end()],
    [end(), end()],
    [{ type: "response.created", response: { id: "response-1" } }, { type: "response.created", response: { id: "other" } }, end()],
  ]) {
    const observer = createResponsesUsageObserver();
    const fetcher = observingUsageFetch(async () => new Response(sse(...events), { headers: { "content-type": "text/event-stream" } }), observer);
    const response = await fetcher("https://example.invalid/fixture");
    await response.text();
    assert.ok(observer.error, "Corrupt generation stream must not be treated as a valid usage source");
  }
});

test("wrong terminal response identity cannot contribute its usage or search count", async () => {
  const result = await read(sse({ type: "response.created", response: { id: "expected-response" } },
    { type: "response.output_item.done", item: search }, end([{ ...search, id: "foreign-tool" }, answer])));
  assert.equal(result.status, "failed");
  assert.equal(result.tokenUsage, undefined);
  assert.equal(result.responseId, undefined);
  assert.deepEqual(result.webSearchUsage, { searchCalls: 1, complete: false });
});
