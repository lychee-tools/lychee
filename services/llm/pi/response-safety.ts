import type { JsonObject, JsonValue } from "../types.ts";
import { captureBoundedJson } from "../bounded-json.ts";
import { LlmCallError, errorDetails, publicError } from "../errors.ts";
import { responseJsonLimits } from "../limits.ts";
import type { PiReply } from "./types.ts";

type Redact = (value: string) => string;

function containsEcho(value: unknown, redact: Redact): boolean {
  // Business values come from JSON.parse or from the native source parser.
  // Check decoded strings and keys, including inside deeply nested JSON.
  const pending = [value];
  while (pending.length) {
    const item = pending.pop();
    if (typeof item === "string" && redact(item) !== item) return true;
    if (item && typeof item === "object") for (const [key, field] of Object.entries(item)) {
      if (redact(key) !== key) return true;
      pending.push(field);
    }
  }
  return false;
}

function redactDiagnostics(value: JsonValue, redact: Redact): JsonValue {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map(item => redactDiagnostics(item, redact));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => redact(key) === key)
    .map(([key, item]) => [key, redactDiagnostics(item, redact)]));
}

/** Never rewrite successful business values or audited identities to hide credential echoes. */
export function protectStructuredReply(reply: PiReply, redact: Redact): PiReply {
  const { diagnostics, sources, responseId, model, provider, tokenUsage, webSearchUsage, ...result } = reply;
  // The common client still validates the type and Unicode of identities from the SDK.
  const hasEcho = (value: unknown) => typeof value === "string" && redact(value) !== value;
  const metadata = {
    ...(responseId === undefined || hasEcho(responseId) ? {} : { responseId }),
    ...(model === undefined || hasEcho(model) ? {} : { model }),
    ...(provider === undefined || hasEcho(provider) ? {} : { provider }),
    ...(tokenUsage === undefined ? {} : { tokenUsage }),
    ...(webSearchUsage === undefined ? {} : { webSearchUsage }),
  };
  const failure = (error: LlmCallError): PiReply => ({ ...metadata, status: "failed", error: publicError(error.code),
    diagnostics: { error: errorDetails(error) } });
  if (result.status === "completed" && (containsEcho(result.output, redact) || containsEcho(sources, redact))) {
    // Raw diagnostic text may encode the same echo with JSON escapes; omit it.
    return failure(new LlmCallError("TRANSPORT", "Unsafe credential echo in response."));
  }
  let safeDiagnostics: JsonObject | undefined;
  try {
    if (diagnostics) safeDiagnostics = redactDiagnostics(captureBoundedJson(diagnostics, "TRANSPORT", responseJsonLimits.diagnostics), redact) as JsonObject;
  } catch {
    return failure(new LlmCallError("TRANSPORT", "Invalid Responses diagnostics."));
  }
  return { ...result, ...metadata, ...(sources === undefined ? {} : { sources }), ...(safeDiagnostics ? { diagnostics: safeDiagnostics } : {}) };
}
