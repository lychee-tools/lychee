/** Public server-side boundary. Hosts select models; transport stays internal. */
export type {
  JsonObject, JsonSchema, JsonValue, LlmClient, LlmError, LlmPdfInput,
  LlmGenerateRequest, LlmGenerateResponse, LlmSearchRequest, LlmSearchResponse,
  LlmAuditEntry, LlmRequestRecord, LlmResponseRecord, LlmMetadata, LlmTokenUsage, LlmWebSearchUsage,
  LlmGenerateRequestRecord, LlmGenerateResponseRecord, LlmSearchRequestRecord, LlmSearchResponseRecord,
} from "./types.ts";
export type { CredentialStore, LlmModelConfig, LlmServiceOptions } from "./service-options.ts";
export { summarizeChatAudit, summarizeLlmAudit } from "./summarize-audit.ts";
export { createLlmService, type LlmService } from "./service.ts";
export { createChatService, ChatAuditError } from "./chat/service.ts";
export type { LlmChatAuditEntry, ChatModel, ChatOutputItem, ChatRequest, ChatResult } from "./chat/types.ts";
export { LlmAuditError } from "./errors.ts";
export { llmUsageTotalsSchema, checkLlmUsageTotals, type LlmUsageTotals } from "./usage.ts";
