/** LLM-local HTTP fixture: real public client, synthetic credentials and no network. */
import assert from "node:assert/strict";
import { zstdDecompressSync } from "node:zlib";
import type { TestContext } from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { emptyCredentials } from "./credentials.ts";

export const fixtureToken = `fixture.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } })).toString("base64url")}.fixture`;
export type NativeRequest = { model: string; instructions: string; tools: unknown[]; reasoning?: { effort: string };
  input: { role: string; content: { type: string; text: string }[] }[];
  text: { format: { schema: unknown; strict: boolean } } };
export function assistantResponse(message: AssistantMessage): Response {
  const items = message.content.filter(block => block.type === "text").map((block, index) => ({
    type: "message", role: "assistant", status: "completed", id: `msg_${index}`,
    content: [{ type: "output_text", text: block.text, annotations: [] }],
  }));
  const u = message.usage;
  const response = { id: message.responseId ?? "response_fixture", model: message.responseModel ?? message.model, status: "completed", output: items,
    usage: { input_tokens: u.input + u.cacheRead + u.cacheWrite, output_tokens: u.output, total_tokens: u.totalTokens,
      input_tokens_details: { cached_tokens: u.cacheRead, cache_write_tokens: u.cacheWrite } } };
  return sse({ type: "response.created", response: { ...response, status: "in_progress", output: [] } },
    ...items.map((item, output_index) => ({ type: "response.output_item.done", output_index, item })),
    { type: "response.completed", response });
}
export function sse(...events: unknown[]): Response {
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } });
}
export function jsonResponse(output: unknown, model = "gpt-6-luna"): Response {
  return assistantResponse({ role: "assistant", api: "openai-codex-responses", provider: "openai-codex", model, stopReason: "stop", timestamp: 1,
    content: [{ type: "text", text: JSON.stringify(output) }],
    usage: { input: 10, output: 3, cacheRead: 5, cacheWrite: 0, totalTokens: 18, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
}
export async function mockLlmHttp(t: TestContext, respond: (body: NativeRequest) => Response | Promise<Response>,
  allowedModels: readonly string[] = ["gpt-6-luna"]) {
  const credentials = emptyCredentials();
  await credentials.modify("openai-codex", async () => ({ type: "oauth", access: fixtureToken, refresh: "fixture-refresh", expires: Date.now() + 3_600_000 }));
  const state = { credentials, token: fixtureToken, calls: 0, requests: [] as NativeRequest[] };
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    assert.equal(String(url), "https://chatgpt.com/backend-api/codex/responses", "only synthetic Codex inference is allowed");
    assert.equal(new Headers(init!.headers).get("authorization"), `Bearer ${state.token}`);
    const bytes = typeof init!.body === "string" ? Buffer.from(init!.body) : Buffer.from(init!.body as Uint8Array);
    const json = new Headers(init!.headers).get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : bytes;
    const body = JSON.parse(json.toString("utf8")) as NativeRequest;
    assert.ok(allowedModels.includes(body.model), "offline requests must use an explicitly expected model");
    state.calls++; state.requests.push(body);
    return respond(body);
  });
  return state;
}
