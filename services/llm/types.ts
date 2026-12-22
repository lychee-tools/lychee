/** Project JSON API for fixed Pi/Codex execution; SDK runtime objects stay inside the implementation. */
import type { AuditCallback, AuditEntryOf, SchemaValue } from "@lychee-tools/contract";
import type { JSONSchema7 } from "json-schema";
import type { LlmGenerateRequest, LlmGenerateResponse, LlmSearchRequest, LlmSearchResponse,
  llmAudits, llmErrorSchema, metadataSchema, webSearchUsageSchema } from "./contracts.ts";
import type { TokenUsage } from "./usage.ts";
export type { LlmPdfInput, LlmGenerateRequest, LlmGenerateResponse, LlmSearchRequest, LlmSearchResponse } from "./contracts.ts";
export type { JsonValue } from "@lychee-tools/contract";
/** A JSON Schema draft-07 object. Runtime validation determines validity and Codex support. */
export type JsonSchema = JSONSchema7;
/** Audit payloads are JSON objects, not schemas; their contents are checked at runtime. */
export type JsonObject = Readonly<Record<string, unknown>>;

/** Input totals include cache subsets; output totals include the reasoning subset. */
export type LlmTokenUsage = TokenUsage;
export type LlmWebSearchUsage = SchemaValue<typeof webSearchUsageSchema>;
export type LlmError = SchemaValue<typeof llmErrorSchema>;
export type LlmErrorCode = LlmError["code"];
/** Audit-only observations, independently of the business result. */
export type LlmMetadata = SchemaValue<typeof metadataSchema>;
export interface LlmClient {
  [Symbol.asyncDispose](): Promise<void>;
  generate(request: LlmGenerateRequest): Promise<LlmGenerateResponse>;
  search(request: LlmSearchRequest): Promise<LlmSearchResponse>;
}

/** Retained evidence is JSON, independent of programmatic request and result types. */
export type LlmAuditEntry = AuditEntryOf<typeof llmAudits>;
export type LlmRequestRecord = Extract<LlmAuditEntry, { event: "llm.request" }>["payload"];
export type LlmResponseRecord = Extract<LlmAuditEntry, { event: "llm.response" }>["payload"];
export type LlmGenerateRequestRecord = Extract<LlmRequestRecord, { operation: "generate" }>;
export type LlmSearchRequestRecord = Extract<LlmRequestRecord, { operation: "search" }>;
export type LlmGenerateResponseRecord = Extract<LlmResponseRecord, { operation: "generate" }>;
export type LlmSearchResponseRecord = Extract<LlmResponseRecord, { operation: "search" }>;
export type LlmClientOptions = { audit?: AuditCallback<LlmAuditEntry> };
