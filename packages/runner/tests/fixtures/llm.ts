/** Synthetic auxiliary model used to test Runner admission and audit ordering; never loads a provider. */
import { randomUUID } from "node:crypto";
import { boolean, event, number, payload as auditPayload, text } from "./audit-events.ts";
import { tokenUsage } from "./chat.ts";
import type { AuditCallback, ChatError, JsonValue } from "@lychee-tools/contract";
import type { JSONSchema7 } from "json-schema";
import { fakeClient } from "./disposable.ts";
import { summarizeLlmAudit, type LlmTokenUsage, type LlmWebSearchUsage } from "./usage.ts";
export type { LlmTokenUsage, LlmWebSearchUsage } from "./usage.ts";
export type LlmGenerateRequest = { instructions: string; input: JsonValue; outputSchema: JSONSchema7 };
export type LlmSearchRequest = { query: string; outputSchema: JSONSchema7 };
export type LlmGenerateResponse = { status: "completed"; output: JsonValue } | { status: "failed" | "refused" | "incomplete"; error: ChatError };
export type LlmSearchResponse = { status: "completed"; output: JsonValue; sources: { title: string; url: string }[] } | Exclude<LlmGenerateResponse, { status: "completed" }>;
export interface LlmClient {
  generate(request: LlmGenerateRequest): Promise<LlmGenerateResponse>;
  search(request: LlmSearchRequest): Promise<LlmSearchResponse>;
  [Symbol.asyncDispose](): Promise<void>;
}
export type LlmRequestRecord = { callId: string; operation: "generate" | "search"; request: (LlmGenerateRequest | LlmSearchRequest) & { input?: JsonValue }; timeoutMs: number; parameters: { reasoningEffort?: string }; model?: string };
export type LlmResponseRecord = { callId: string; operation: "generate" | "search"; response: LlmGenerateResponse | LlmSearchResponse;
  candidate?: JsonValue; diagnostics?: JsonValue; metadata: { elapsedMs: number; tokenUsage?: LlmTokenUsage; webSearchUsage?: LlmWebSearchUsage } };
export type LlmAuditEntry = { event: "llm.request"; payload: LlmRequestRecord } | { event: "llm.response"; payload: LlmResponseRecord };
export type LlmClientOptions = { audit?: AuditCallback<LlmAuditEntry> };
export class LlmAuditError extends Error {
  readonly code = "AUDIT_FAILED";
  readonly phase: "beforeRequest" | "afterResponse";
  readonly record: LlmRequestRecord | LlmResponseRecord;
  constructor(phase: "beforeRequest" | "afterResponse", cause: unknown, record: LlmRequestRecord | LlmResponseRecord) {
    super("Synthetic model audit failed", { cause });
    this.name = "LlmAuditError";
    this.phase = phase;
    this.record = record;
  }
}
export const llmClient: { create(options?: LlmClientOptions): LlmClient } = { create({ audit } = {}) {
  return fakeClient({
    async generate(input): Promise<LlmGenerateResponse> {
      const callId = randomUUID();
      if (!input?.instructions) {
        const response = { status: "failed", error: { code: "INVALID_REQUEST", message: "Missing fixture instructions" } } as const;
        await audit?.({ event: "llm.response", payload: { callId, operation: "generate", response, metadata: { elapsedMs: 0 } } });
        return response;
      }
      throw new Error("No synthetic generate response configured");
    },
    async search(): Promise<LlmSearchResponse> { throw new Error("No synthetic search response configured"); },
  } satisfies Pick<LlmClient, "generate" | "search">);
} };
const schema = { type: "object", properties: {}, additionalProperties: true } as const;
const input = { $ref: "#/$defs/json" };
const definitions = { $defs: { json: { anyOf: [
  { type: "string" }, { type: "number" }, { type: "boolean" }, { type: "null" },
  { type: "array", items: { $ref: "#/$defs/json" } }, { type: "object", additionalProperties: { $ref: "#/$defs/json" } },
] } }, additionalProperties: false } as const;
const operations = {
  generate: { kind: "read" as const, description: "Generate synthetic structured data", inputSchema: { type: "object", required: ["instructions", "input", "outputSchema"], properties: { instructions: { type: "string" }, input, outputSchema: schema }, ...definitions } as const, outputSchema: {} },
  search: { kind: "read" as const, description: "Find synthetic structured data", inputSchema: { type: "object", required: ["query", "outputSchema"], properties: { query: { type: "string" }, outputSchema: schema }, additionalProperties: false } as const, outputSchema: {} },
};
const llmCall = { callId: text, operation: { enum: ["generate", "search"] } } as const;
const llmReply = { anyOf: [
  auditPayload({ status: { const: "completed" }, output: {}, sources: { type: "array", items: auditPayload({ title: text, url: text }, ["title", "url"]) } }, ["status", "output"]),
  auditPayload({ status: { enum: ["failed", "refused", "incomplete"] }, error: auditPayload({ code: text, message: text }, ["code", "message"]) }, ["status", "error"]),
] } as const;
export const llmResponseAudit = event("Finished a synthetic model call.", auditPayload({
  ...llmCall, response: llmReply, candidate: {}, diagnostics: {}, metadata: auditPayload({
    elapsedMs: number, tokenUsage, webSearchUsage: auditPayload({ searchCalls: number, complete: boolean }, ["searchCalls", "complete"]),
  }, ["elapsedMs"]),
}, ["callId", "operation", "response", "metadata"]));
const llmAudits = {
  "llm.request": event("Prepared a synthetic model call.", auditPayload({
    ...llmCall, request: { anyOf: [
      auditPayload({ instructions: text, input: {}, outputSchema: schema }, ["instructions", "input", "outputSchema"]),
      operations.search.inputSchema,
    ] },
    timeoutMs: number, parameters: auditPayload({ reasoningEffort: text }, []), model: text,
  }, ["callId", "operation", "request", "timeoutMs", "parameters"])),
  "llm.response": llmResponseAudit,
};
export function createLlmService() {
  return { description: "Synthetic auxiliary model", audits: llmAudits, operations, async clientFactory(audit: AuditCallback<LlmAuditEntry>) { return llmClient.create({ audit }); }, summarizeAudit: summarizeLlmAudit };
}
