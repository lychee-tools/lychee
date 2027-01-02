/** Real Chat Service clients with synthetic preparation, or native Codex SSE fixtures. */
import type { TestContext } from "node:test";
import { createClient, type AuditScope, type ChatOutputItem, type ChatRequest } from "@lychee-tools/contract";
import { createChatService, type CredentialStore, type JsonObject, type LlmChatAuditEntry } from "../../index.ts";
import { testAuditScope } from "./audit-scope.ts";
import { emptyCredentials } from "./credentials.ts";
import { PiClient } from "../../pi/client.ts";
import type { ChatReply, PreparedChat } from "../../pi/types.ts";
import { mockLlmHttp, type NativeRequest } from "./http.ts";
export const chatRequest = (): ChatRequest => ({ instructions: "Synthetic policy", input: [{ role: "user", content: "Synthetic question" }], tools: [] });
type ChatRecorder = (entry: LlmChatAuditEntry) => Promise<void>;
const acquireChat = (scope: AuditScope, credentials: CredentialStore = emptyCredentials(), timeoutMs = 300_000) =>
  createClient({ service: createChatService({ credentials, model: { id: "gpt-6.1-terra", thinking: "high" }, timeoutMs }), scope, source: "chat" });
function ownClient(t: TestContext, client: AsyncDisposable, scope: AuditScope) {
  t.after(async () => {
    await using ownedScope = scope;
    await using ownedClient = client;
    void ownedScope; void ownedClient;
  });
}
export async function openChat(t: TestContext, record: ChatRecorder = async () => {}, credentials?: CredentialStore) {
  const scope = testAuditScope(record);
  const client = await acquireChat(scope, credentials);
  ownClient(t, client, scope);
  return client;
}
export const mockChatHttp = (t: TestContext, response: (body: NativeRequest) => Response | Promise<Response>) =>
  mockLlmHttp(t, response, ["gpt-6.1-terra"]);

export const sumTool = { type: "function" as const, strict: true as const, name: "sum", description: "Add synthetic values", parameters: { type: "object" as const,
  properties: { a: { type: "integer" as const }, b: { type: "integer" as const } }, required: ["a", "b"], additionalProperties: false as const } };
export type ChatResponseAudit = Extract<LlmChatAuditEntry, { event: "chat.response" }>["payload"];
export async function chatFixture(t: TestContext, reply: ChatReply<ChatOutputItem> = { status: "completed", output: [textItem()] },
  audit?: ChatRecorder, { timeoutMs = 300_000, expectAuditFailure = false } = {}) {
  const requests: Extract<LlmChatAuditEntry, { event: "chat.request" }>["payload"][] = [], responses: ChatResponseAudit[] = [];
  const send = t.mock.fn<PreparedChat<ChatOutputItem>["send"]>(async () => reply);
  const prepare = t.mock.method(PiClient.prototype, "prepareResponse", (body: JsonObject) => { if (!body.model) throw new Error("Missing prepared model policy"); return { send, observations: () => ({}) }; });
  const record: ChatRecorder = async entry => {
    if (entry.event === "chat.request") requests.push(structuredClone(entry.payload));
    else responses.push(structuredClone(entry.payload));
    await audit?.(entry);
  };
  const scope = testAuditScope(record);
  const client = await acquireChat(scope, undefined, timeoutMs);
  if (!expectAuditFailure) ownClient(t, client, scope);
  return { client, scope, send, prepare, requests, responses };
}
export function textItem(text = "ok", id = "msg_one") { return { type: "message", id, status: "completed", role: "assistant", phase: "final_answer",
  content: [{ type: "output_text", text, annotations: [], logprobs: [] }] } satisfies ChatOutputItem; }
export function reasoningItem() { return { type: "reasoning", id: "rs_one", summary: [{ type: "summary_text", text: "Synthetic reasoning" }], encrypted_content: "opaque-test-only" }; }
export function toolItem(args = '{"a":2,"b":3}', id = "fc_one", call = "call_one") { return { type: "function_call", id, call_id: call, name: "sum", arguments: args, status: "completed" }; }
export function chatEvents(output: unknown[] = [textItem()], emptyTerminal = false, model = "gpt-6.1-terra") {
  return [{ type: "response.created", response: { id: "resp_one", status: "in_progress" } },
    ...output.map((item, output_index) => ({ type: "response.output_item.done", output_index, item })),
    { type: "response.completed", response: { id: "resp_one", model, status: "completed", output: emptyTerminal ? [] : output,
      usage: { input_tokens: 17, output_tokens: 9, input_tokens_details: { cached_tokens: 3 }, output_tokens_details: { reasoning_tokens: 4 } } } }];
}
export function eventStream(events: unknown[], separator = "\n\n") { return events.map(event => `data: ${JSON.stringify(event)}${separator}`).join(""); }
