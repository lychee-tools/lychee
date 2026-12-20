import type { LlmError, LlmErrorCode, LlmRequestRecord, LlmResponseRecord } from "./types.ts";

/** Internal transport/preflight failure, normalized to a public response rather than thrown to callers. */
export class LlmCallError extends Error {
  readonly name = "LlmCallError";
  readonly code: LlmErrorCode;
  constructor(code: LlmErrorCode, message: string) { super(message); this.code = code; }
}
/** Audit failures are caller IO failures, not model failures. No automatic retry is performed. */
export class LlmAuditError extends Error {
  readonly name = "LlmAuditError";
  readonly code = "AUDIT_FAILED";
  readonly phase: "beforeRequest" | "afterResponse";
  /** Original failed audit record, isolated from hook mutations; recover persistence without replaying inference. */
  readonly record: LlmRequestRecord | LlmResponseRecord;
  constructor(phase: "beforeRequest", cause: unknown, record: LlmRequestRecord);
  constructor(phase: "afterResponse", cause: unknown, record: LlmResponseRecord);
  constructor(phase: "beforeRequest" | "afterResponse", cause: unknown, record: LlmRequestRecord | LlmResponseRecord) {
    super(`LLM ${phase} audit failed.`, { cause });
    this.phase = phase;
    this.record = structuredClone(record);
  }
}
const messages: Record<LlmErrorCode, string> = {
  INVALID_REQUEST: "LLM request must contain valid instructions, input and a JSON schema object.",
  INVALID_SCHEMA: "outputSchema is not a supported, valid JSON Schema draft-07 document.",
  UNSUPPORTED_SCHEMA: "The configured LLM service cannot faithfully enforce outputSchema.",
  CONFIGURATION: "Model configuration is unavailable or unsupported; maintain it outside the caller workflow.",
  AUTHENTICATION: "Model authentication failed; maintain credentials outside the caller workflow.",
  RATE_LIMIT: "The model service rate limit was reached.",
  TIMEOUT: "The model request exceeded its deadline.",
  TRANSPORT: "The model request failed; consult private diagnostics if available.",
  INVALID_OUTPUT: "The model did not return a complete JSON value matching outputSchema.",
  REFUSED: "The model service explicitly refused the request.",
  INCOMPLETE: "The model response is incomplete.",
};
const chatMessages: Partial<Record<LlmErrorCode, string>> = {
  INVALID_REQUEST: "Chat requires valid messages, an explicit tools array and an optional AbortSignal.",
  INVALID_SCHEMA: "Tool parameters must be a valid JSON Schema draft-07 document.",
  UNSUPPORTED_SCHEMA: "The configured LLM service cannot faithfully enforce the tool parameter schema.",
  INVALID_OUTPUT: "The model did not return a complete, valid chat response.",
};
export function publicError(code: LlmErrorCode, operation?: "chat"): LlmError {
  const known = Object.hasOwn(messages, code) ? code : "TRANSPORT";
  return { code: known, message: operation === "chat" && Object.hasOwn(chatMessages, known) ? chatMessages[known]! : messages[known] };
}
/** Select diagnostic fields explicitly; never stringify an exception or its headers/config/cause. */
export function errorDetails(error: unknown): Record<string, string> {
  return { name: error instanceof Error ? error.name : "UnknownError",
    message: error instanceof Error ? error.message : typeof error === "string" ? error : "Unknown failure",
    ...(error && typeof error === "object" && "code" in error && typeof error.code === "string" ? { code: error.code } : {}) };
}
