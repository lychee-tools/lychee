import { LlmCallError } from "../errors.ts";
import { projectStrictParameters } from "../strict-schema.ts";
import type { JsonSchema, JsonValue } from "../types.ts";

/** Prepare the same strict generation schema as Chat, leaving local validation to the caller. */
export function textFormat(input: JsonSchema) {
  const schema = projectStrictParameters(input);
  if (!schema) throw new LlmCallError("UNSUPPORTED_SCHEMA", "Structured output cannot be projected to the strict schema profile.");
  // The strict projection has checked the whole schema document; record it as JSON.
  return { type: "json_schema", name: "llm_result", strict: true, schema: schema as typeof schema & Record<string, JsonValue> } as const;
}

/** Parse the entire final answer, without stripping fences, repairing or extracting JSON fragments. */
export function parseOutput(text: string): unknown {
  try { return JSON.parse(text); }
  catch { throw new LlmCallError("INVALID_OUTPUT", "The final answer is not a complete JSON value."); }
}
