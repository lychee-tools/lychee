/** Runs with either an empty or polluted environment; every provider call is synthetic. */
import { createAuditScope, createClient } from "@lychee-tools/contract";
import assert from "node:assert/strict";
import { zstdDecompressSync } from "node:zlib";
import { createChatService, createLlmService, type LlmGenerateRequest } from "../../index.ts";
import { emptyCredentials } from "./credentials.ts";
import { chatEvents, chatRequest } from "./chat.ts";
import { fixtureToken, jsonResponse, sse } from "./http.ts";

const credentials = emptyCredentials();
const generate: LlmGenerateRequest = { instructions: "Return an object.", input: "Synthetic", outputSchema: { type: "object", properties: {}, additionalProperties: false } };
let sends = 0;
globalThis.fetch = async (url, init) => {
  assert.equal(String(url), "https://chatgpt.com/backend-api/codex/responses");
  const headers = new Headers(init?.headers);
  assert.equal(headers.get("authorization"), `Bearer ${fixtureToken}`);
  const body = typeof init?.body === "string" ? init.body : zstdDecompressSync(init?.body as Uint8Array).toString();
  sends++;
  return JSON.parse(body).text ? jsonResponse({}) : sse(...chatEvents());
};
await using scope = createAuditScope({ record: async () => {} });
await using llm = await createClient({ service: createLlmService({ credentials, model: { id: "gpt-6-luna", thinking: "medium" }, timeoutMs: 300_000 }), scope, source: 'llm' });
await using chat = await createClient({ service: createChatService({ credentials, model: { id: "gpt-6.1-terra", thinking: "high" }, timeoutMs: 300_000 }), scope, source: 'chat' });
for (const result of [await llm.generate(generate), await chat.chat(chatRequest())]) {
  assert.equal(result.status, "failed");
  assert.ok("error" in result && result.error.code === "AUTHENTICATION");
}
assert.equal(sends, 0);
await credentials.modify("openai-codex", async () => ({
  type: "oauth", access: fixtureToken, refresh: "synthetic-refresh", expires: Date.now() + 3_600_000,
}));
assert.equal((await llm.generate(generate)).status, "completed");
assert.equal((await chat.chat(chatRequest())).status, "completed");
assert.equal(sends, 2);
console.log("injected-auth-ok");
