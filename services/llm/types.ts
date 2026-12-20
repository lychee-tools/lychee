/** Project JSON API for fixed Pi/Codex execution; SDK runtime objects stay inside the implementation. */
import type { AuditCallback } from "@lychee-tools/contract";
import type { JSONSchema7 } from "json-schema";
import type { Static } from "typebox";
import type { LlmGenerateRequest, LlmGenerateResponse, LlmSearchRequest, LlmSearchResponse,
  LlmGenerateRequestRecord, LlmSearchRequestRecord, LlmGenerateResponseRecord, LlmSearchResponseRecord,
  llmErrorSchema, metadataSchema, webSearchUsageSchema } from "./contracts.ts";
import type { TokenUsage } from "./usage.ts";
export type { LlmPdfInput, LlmGenerateRequest, LlmGenerateResponse, LlmSearchRequest, LlmSearchResponse,
  LlmGenerateRequestRecord, LlmSearchRequestRecord, LlmGenerateResponseRecord, LlmSearchResponseRecord } from "./contracts.ts";
export type { JsonValue } from "@lychee-tools/contract";
/** A JSON Schema draft-07 object. Runtime validation determines validity and Codex support. */
export type JsonSchema = JSONSchema7;
/** Audit payloads are JSON objects, not schemas; their contents are checked at runtime. */
export type JsonObject = Readonly<Record<string, unknown>>;

/** Input totals include cache subsets; output totals include the reasoning subset. */
export type LlmTokenUsage = TokenUsage;
export type LlmWebSearchUsage = Static<typeof webSearchUsageSchema>;
export type LlmError = Static<typeof llmErrorSchema>;
export type LlmErrorCode = LlmError["code"];
/** Audit-only observations, independently of the business result. */
export type LlmMetadata = Static<typeof metadataSchema>;
export interface LlmClient {
  [Symbol.asyncDispose](): Promise<void>;
  generate(request: LlmGenerateRequest): Promise<LlmGenerateResponse>;
  search(request: LlmSearchRequest): Promise<LlmSearchResponse>;
}

/** Actual inputs and safe transport parameters; never a runtime/model/auth object. */
export type LlmRequestRecord = LlmGenerateRequestRecord | LlmSearchRequestRecord;
export type LlmResponseRecord = LlmGenerateResponseRecord | LlmSearchResponseRecord;
export type LlmAuditEntry = Readonly<
  | { event: "llm.request"; payload: LlmRequestRecord }
  | { event: "llm.response"; payload: LlmResponseRecord }
>;
export type LlmClientOptions = { audit?: AuditCallback<LlmAuditEntry> };
