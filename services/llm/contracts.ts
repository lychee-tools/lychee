/** Structured generate/search contracts and shared model error and usage metadata. */
import { Type, type Static } from "typebox";
import type { JsonValue } from "@lychee-tools/contract";
import { tokenUsageSchema } from "./usage.ts";
import type { JsonObject, JsonSchema } from "./types.ts";
export { tokenUsageSchema };

const closed = { additionalProperties: false } as const;
const text = Type.String();
const nonempty = Type.String({ pattern: "\\S" });
const json = Type.Unsafe<JsonValue>(Type.Ref("#/$defs/jsonValue"));
const jsonObject = Type.Record(Type.String({ pattern: "^[\\s\\S]*$" }), json, closed);
const definitions = { jsonValue: Type.Union([Type.Null(), Type.Boolean(), Type.Number(), text, Type.Array(json), jsonObject]) };
const wire = { ...closed, $defs: definitions };
const natural = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
export const llmErrorSchema = Type.Object({ code: Type.Enum([
  "INVALID_REQUEST", "INVALID_SCHEMA", "UNSUPPORTED_SCHEMA", "CONFIGURATION", "AUTHENTICATION", "RATE_LIMIT",
  "TIMEOUT", "TRANSPORT", "INVALID_OUTPUT", "REFUSED", "INCOMPLETE",
]), message: nonempty }, closed);
const modelFailureSchema = Type.Object({ status: Type.Enum(["refused", "incomplete", "failed"]), error: llmErrorSchema }, closed);
export const webSearchUsageSchema = Type.Object({ searchCalls: natural, complete: Type.Boolean() }, closed);
export const metadataSchema = Type.Object({ elapsedMs: Type.Number({ minimum: 0 }), tokenUsage: Type.Optional(tokenUsageSchema),
  webSearchUsage: Type.Optional(webSearchUsageSchema), responseId: Type.Optional(text), provider: Type.Optional(text), model: Type.Optional(text) }, closed);

// Native producers emit UUIDs; the independently validated persisted envelope accepts historical nonempty IDs.
const auditId = Type.String({ pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\\s\\S])" });
const modelRequestRecordFields = { callId: auditId, timeoutMs: natural, provider: Type.Optional(text), model: Type.Optional(text),
  parameters: Type.Unsafe<JsonObject>(jsonObject) };
const modelResponseRecordFields = { callId: auditId, metadata: metadataSchema,
  diagnostics: Type.Optional(Type.Unsafe<JsonObject>(jsonObject)), candidate: Type.Optional(json) };

// Audit shapes preserve historical JSON, not the current output-schema profile or PDF admission rules.
export const pdfInputSchema = Type.Object({ filename: nonempty, dataBase64: nonempty }, closed);
export const generateRequestSchema = Type.Object({ instructions: nonempty,
  input: Type.Union([text, pdfInputSchema]), outputSchema: Type.Unsafe<JsonObject>(jsonObject) }, wire);
export const searchRequestSchema = Type.Object({ query: nonempty, outputSchema: Type.Unsafe<JsonObject>(jsonObject) }, wire);
export const searchSourceSchema = Type.Object({ title: text, url: text }, closed);
export const generateResponseSchema = Type.Union([
  Type.Object({ status: Type.Literal("completed"), output: json }, closed), modelFailureSchema,
], { $defs: definitions });
export const searchResponseSchema = Type.Union([
  Type.Object({ status: Type.Literal("completed"), output: json, sources: Type.Array(searchSourceSchema) }, closed), modelFailureSchema,
], { $defs: definitions });
export const generateRequestRecordSchema = Object.assign(Type.Object({ ...modelRequestRecordFields,
  operation: Type.Literal("generate"), request: generateRequestSchema }, closed), { $defs: definitions });
export const searchRequestRecordSchema = Object.assign(Type.Object({ ...modelRequestRecordFields,
  operation: Type.Literal("search"), request: searchRequestSchema }, closed), { $defs: definitions });
export const generateResponseRecordSchema = Object.assign(Type.Object({ ...modelResponseRecordFields,
  operation: Type.Literal("generate"), response: generateResponseSchema }, closed), { $defs: definitions });
export const searchResponseRecordSchema = Object.assign(Type.Object({ ...modelResponseRecordFields,
  operation: Type.Literal("search"), response: searchResponseSchema }, closed), { $defs: definitions });

/** Public calls retain the neutral draft-07 schema and unknown business output boundaries.
 * Structural schema Check alone describes archival JSON, not a currently admissible request. */
export type LlmPdfInput = Static<typeof pdfInputSchema>;
export type LlmGenerateRequest = Omit<Static<typeof generateRequestSchema>, "outputSchema"> & { outputSchema: JsonSchema };
export type LlmSearchRequest = Omit<Static<typeof searchRequestSchema>, "outputSchema"> & { outputSchema: JsonSchema };
export type ValidatedGenerateResponse = Static<typeof generateResponseSchema>;
export type ValidatedSearchResponse = Static<typeof searchResponseSchema>;
type BusinessResponse<T> = T extends { status: "completed" } ? Omit<T, "output"> & { output: unknown } : T;
export type LlmGenerateResponse = BusinessResponse<ValidatedGenerateResponse>;
export type LlmSearchResponse = BusinessResponse<ValidatedSearchResponse>;
/** Hooks receive admitted actual requests; wire schemas also support broad historical outputSchema objects. */
export type LlmGenerateRequestRecord = Omit<Static<typeof generateRequestRecordSchema>, "request"> & { request: LlmGenerateRequest };
export type LlmGenerateResponseRecord = Omit<Static<typeof generateResponseRecordSchema>, "response"> & { response: LlmGenerateResponse };
export type LlmSearchRequestRecord = Omit<Static<typeof searchRequestRecordSchema>, "request"> & { request: LlmSearchRequest };
export type LlmSearchResponseRecord = Omit<Static<typeof searchResponseRecordSchema>, "response"> & { response: LlmSearchResponse };

function freeze(value: object, seen = new Set<object>()): void {
  if (seen.has(value)) return; seen.add(value);
  for (const child of Object.values(value)) if (child && typeof child === "object") freeze(child, seen);
  Object.freeze(value);
}
for (const schema of [llmErrorSchema, metadataSchema, tokenUsageSchema, webSearchUsageSchema, pdfInputSchema, generateRequestSchema, searchRequestSchema, searchSourceSchema, generateResponseSchema, searchResponseSchema,
  generateRequestRecordSchema, searchRequestRecordSchema, generateResponseRecordSchema, searchResponseRecordSchema]) freeze(schema);
