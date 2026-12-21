/** Structured generate/search contracts and shared model error and usage metadata. */
import type { SchemaValue } from "@lychee-tools/contract";
import { tokenUsageSchema } from "./usage.ts";
import type { JsonObject, JsonSchema } from "./types.ts";
export { tokenUsageSchema };

const closed = { additionalProperties: false } as const;
const text = { type: "string" } as const;
const nonempty = { type: "string", pattern: "\\S" } as const;
const json = { $ref: "#/$defs/jsonValue" } as const;
const jsonObject = { type: "object", patternProperties: { "^[\\s\\S]*$": json }, ...closed } as const;
const definitions = { jsonValue: { anyOf: [{ type: "null" }, { type: "boolean" }, { type: "number" }, text, { type: "array", items: json }, jsonObject] } as const };
const wire = { ...closed, $defs: definitions };
const natural = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;
export const llmErrorSchema = { type: "object", required: ["code", "message"], properties: { code: { enum: [
  "INVALID_REQUEST", "INVALID_SCHEMA", "UNSUPPORTED_SCHEMA", "CONFIGURATION", "AUTHENTICATION", "RATE_LIMIT",
  "TIMEOUT", "TRANSPORT", "INVALID_OUTPUT", "REFUSED", "INCOMPLETE",
] }, message: nonempty }, ...closed } as const;
const modelFailureSchema = { type: "object", required: ["status", "error"], properties: { status: { enum: ["refused", "incomplete", "failed"] }, error: llmErrorSchema }, ...closed } as const;
export const webSearchUsageSchema = { type: "object", required: ["searchCalls", "complete"], properties: { searchCalls: natural, complete: { type: "boolean" } }, ...closed } as const;
export const metadataSchema = { type: "object", required: ["elapsedMs"], properties: { elapsedMs: { type: "number", minimum: 0 }, tokenUsage: tokenUsageSchema,
  webSearchUsage: webSearchUsageSchema, responseId: text, provider: text, model: text }, ...closed } as const;

// Native producers emit UUIDs; the independently validated persisted envelope accepts historical nonempty IDs.
const auditId = { type: "string", pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\\s\\S])" } as const;
const modelRequestRecordFields = { callId: auditId, timeoutMs: natural, provider: text, model: text,
  parameters: jsonObject };
const modelResponseRecordFields = { callId: auditId, metadata: metadataSchema,
  diagnostics: jsonObject, candidate: json };

// Audit shapes preserve historical JSON, not the current output-schema profile or PDF admission rules.
export const pdfInputSchema = { type: "object", required: ["filename", "dataBase64"], properties: { filename: nonempty, dataBase64: nonempty }, ...closed } as const;
export const generateRequestSchema = { type: "object", required: ["instructions", "input", "outputSchema"], properties: { instructions: nonempty,
  input: { anyOf: [text, pdfInputSchema] }, outputSchema: jsonObject }, ...wire } as const;
export const searchRequestSchema = { type: "object", required: ["query", "outputSchema"], properties: { query: nonempty, outputSchema: jsonObject }, ...wire } as const;
export const searchSourceSchema = { type: "object", required: ["title", "url"], properties: { title: text, url: text }, ...closed } as const;
export const generateResponseSchema = { anyOf: [
  { type: "object", required: ["status", "output"], properties: { status: { type: "string", const: "completed" }, output: json }, ...closed }, modelFailureSchema,
], $defs: definitions } as const;
export const searchResponseSchema = { anyOf: [
  { type: "object", required: ["status", "output", "sources"], properties: { status: { type: "string", const: "completed" }, output: json, sources: { type: "array", items: searchSourceSchema } }, ...closed }, modelFailureSchema,
], $defs: definitions } as const;
export const generateRequestRecordSchema = Object.assign({ type: "object", required: ["callId", "timeoutMs", "parameters", "operation", "request"], properties: { ...modelRequestRecordFields,
  operation: { type: "string", const: "generate" }, request: generateRequestSchema }, ...closed } as const, { $defs: definitions });
export const searchRequestRecordSchema = Object.assign({ type: "object", required: ["callId", "timeoutMs", "parameters", "operation", "request"], properties: { ...modelRequestRecordFields,
  operation: { type: "string", const: "search" }, request: searchRequestSchema }, ...closed } as const, { $defs: definitions });
export const generateResponseRecordSchema = Object.assign({ type: "object", required: ["callId", "metadata", "operation", "response"], properties: { ...modelResponseRecordFields,
  operation: { type: "string", const: "generate" }, response: generateResponseSchema }, ...closed } as const, { $defs: definitions });
export const searchResponseRecordSchema = Object.assign({ type: "object", required: ["callId", "metadata", "operation", "response"], properties: { ...modelResponseRecordFields,
  operation: { type: "string", const: "search" }, response: searchResponseSchema }, ...closed } as const, { $defs: definitions });

/** Public calls retain the neutral draft-07 schema and unknown business output boundaries.
 * Structural schema Check alone describes archival JSON, not a currently admissible request. */
export type LlmPdfInput = SchemaValue<typeof pdfInputSchema>;
export type LlmGenerateRequest = Omit<SchemaValue<typeof generateRequestSchema>, "outputSchema"> & { outputSchema: JsonSchema };
export type LlmSearchRequest = Omit<SchemaValue<typeof searchRequestSchema>, "outputSchema"> & { outputSchema: JsonSchema };
export type ValidatedGenerateResponse = SchemaValue<typeof generateResponseSchema>;
export type ValidatedSearchResponse = SchemaValue<typeof searchResponseSchema>;
type BusinessResponse<T> = T extends { status: "completed" } ? Omit<T, "output"> & { output: unknown } : T;
export type LlmGenerateResponse = BusinessResponse<ValidatedGenerateResponse>;
export type LlmSearchResponse = BusinessResponse<ValidatedSearchResponse>;
/** Hooks receive admitted actual requests; wire schemas also support broad historical outputSchema objects. */
export type LlmGenerateRequestRecord = Omit<SchemaValue<typeof generateRequestRecordSchema>, "request" | "parameters"> & { request: LlmGenerateRequest; parameters: JsonObject };
export type LlmGenerateResponseRecord = Omit<SchemaValue<typeof generateResponseRecordSchema>, "response" | "diagnostics"> & { response: LlmGenerateResponse; diagnostics?: JsonObject };
export type LlmSearchRequestRecord = Omit<SchemaValue<typeof searchRequestRecordSchema>, "request" | "parameters"> & { request: LlmSearchRequest; parameters: JsonObject };
export type LlmSearchResponseRecord = Omit<SchemaValue<typeof searchResponseRecordSchema>, "response" | "diagnostics"> & { response: LlmSearchResponse; diagnostics?: JsonObject };

function freeze(value: object, seen = new Set<object>()): void {
  if (seen.has(value)) return; seen.add(value);
  for (const child of Object.values(value)) if (child && typeof child === "object") freeze(child, seen);
  Object.freeze(value);
}
for (const schema of [llmErrorSchema, metadataSchema, tokenUsageSchema, webSearchUsageSchema, pdfInputSchema, generateRequestSchema, searchRequestSchema, searchSourceSchema, generateResponseSchema, searchResponseSchema,
  generateRequestRecordSchema, searchRequestRecordSchema, generateResponseRecordSchema, searchResponseRecordSchema]) freeze(schema);
