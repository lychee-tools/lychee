import { Buffer } from "node:buffer";
import { Ajv } from "ajv";
import formatsModule, { type FormatsPlugin } from "ajv-formats";
import type { JsonSchema, LlmGenerateRequest, LlmGenerateRequestRecord, LlmSearchRequest, LlmSearchRequestRecord } from "./types.ts";
import { LlmCallError } from "./errors.ts";
import { captureBoundedJson } from "./bounded-json.ts";
import { maxPdfBase64Bytes, maxPdfBytes, requestJsonLimits } from "./limits.ts";

// Node exposes the CommonJS module.exports function as the ESM default, but NodeNext types it as the module.
const addFormats = formatsModule as unknown as FormatsPlugin;

/** JSON capture has already excluded accessors, invalid Unicode and non-plain objects. */
function validInput(input: LlmGenerateRequest["input"]): boolean {
  if (typeof input === "string") return true;
  if (!input || typeof input !== "object" || Array.isArray(input)
    || Object.keys(input).some(key => !["filename", "dataBase64"].includes(key))
    // eslint-disable-next-line no-control-regex -- Filename metadata excludes ASCII control characters.
    || typeof input.filename !== "string" || !/^[^/\\\u0000-\u001f\u007f]+\.pdf(?![\s\S])/i.test(input.filename)
    || typeof input.dataBase64 !== "string" || !input.dataBase64.length
    || input.dataBase64.length > maxPdfBase64Bytes) return false;
  const bytes = Buffer.from(input.dataBase64, "base64");
  // Buffer's decoder is permissive; round-tripping rejects whitespace, bad padding and data URIs.
  return bytes.length < maxPdfBytes && bytes.subarray(0, 5).equals(Buffer.from("%PDF-"))
    && bytes.toString("base64") === input.dataBase64;
}

export function captureRequest(value: LlmGenerateRequest): LlmGenerateRequest & LlmGenerateRequestRecord["request"] {
  try {
    const request = captureBoundedJson(value, "INVALID_REQUEST", requestJsonLimits.generate) as LlmGenerateRequest & LlmGenerateRequestRecord["request"];
    if (!request || typeof request !== "object" || Array.isArray(request)
      || Object.keys(request).some(key => !["instructions", "input", "outputSchema"].includes(key))
      || typeof request.instructions !== "string" || !request.instructions.trim()
      || !validInput(request.input) || !request.outputSchema || typeof request.outputSchema !== "object" || Array.isArray(request.outputSchema)) throw new Error("Invalid request.");
    return request;
  } catch { throw new LlmCallError("INVALID_REQUEST", "Invalid LLM request JSON."); }
}
export function captureSearchRequest(value: LlmSearchRequest): LlmSearchRequest & LlmSearchRequestRecord["request"] {
  try {
    const request = captureBoundedJson(value, "INVALID_REQUEST", requestJsonLimits.standard) as LlmSearchRequest & LlmSearchRequestRecord["request"];
    if (!request || typeof request !== "object" || Array.isArray(request)
      || Object.keys(request).some(key => !["query", "outputSchema"].includes(key))
      || typeof request.query !== "string" || !request.query.trim()
      || !request.outputSchema || typeof request.outputSchema !== "object" || Array.isArray(request.outputSchema)) throw new Error("Invalid request.");
    return request;
  } catch { throw new LlmCallError("INVALID_REQUEST", "Invalid LLM search request JSON."); }
}

/** Validate against the original schema, independently of the strict generation projection. */
export function compileOutputSchema(schema: JsonSchema): (value: unknown) => boolean {
  try {
    if ("$async" in schema) throw new Error("Asynchronous schemas are not part of this contract.");
    // Per-request instances avoid retaining every dynamic enum/schema for the lifetime of a client.
    const ajv = new Ajv({ strict: true, allowUnionTypes: true, ownProperties: true, allErrors: false, coerceTypes: false, useDefaults: false, removeAdditional: false });
    addFormats(ajv);
    const validate = ajv.compile(schema);
    return value => validate(value) === true;
  } catch { throw new LlmCallError("INVALID_SCHEMA", "Invalid or unsupported JSON Schema draft-07."); }
}
