/** Public business schemas and audit-only references. Header text retains its original meaning. */
import type { JsonSchema } from "@lychee-tools/contract";

const closed = { additionalProperties: false } as const;
const text = { type: "string" } as const;
const nonempty = { type: "string", pattern: "\\S" } as const;
const count = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER } as const;
const subjects = () => ({ type: "array", items: text, minItems: 1 } as const);

// Business text is validated for well-formed Unicode and nonblank content (where required) by the client.
const businessNonempty = { type: "string", minLength: 1 } as const;

export const gmailSearchRequestSchema = { type: "object", required: ["query"], properties: { query: businessNonempty }, ...closed } as const;
export const gmailThreadRequestSchema = { type: "object", required: ["threadId"], properties: { threadId: businessNonempty }, ...closed } as const;
export const gmailThreadSummarySchema = { type: "object", required: ["threadId", "messageCount", "subjects", "date", "snippet"], properties: { threadId: businessNonempty, messageCount: count,
  subjects: subjects(), date: text, snippet: text }, ...closed } as const;
export const gmailMessageSchema = { type: "object", required: ["messageId", "threadId", "subject", "from", "to", "date", "text"], properties: { messageId: businessNonempty, threadId: businessNonempty,
  subject: text, from: text, to: text, date: text, text: businessNonempty }, ...closed } as const;
export const gmailSearchResponseSchema = { type: "array", items: gmailThreadSummarySchema } as const;
export const gmailThreadResponseSchema = { type: "array", items: gmailMessageSchema, minItems: 1 } as const;

// Audit records use nonblank call IDs and preserve the original header text.
export const gmailThreadReferenceSchema = { type: "object", required: ["threadId", "messageCount", "subjects"], properties: { threadId: nonempty, messageCount: count,
  subjects: subjects() }, ...closed } as const;
export const gmailMessageReferenceSchema = { type: "object", required: ["messageId", "threadId", "subject"], properties: { messageId: nonempty, threadId: nonempty, subject: text }, ...closed } as const;
const searchAuditRequest = { type: "object", required: ["query"], properties: { query: nonempty }, ...closed } as const;
const threadAuditRequest = { type: "object", required: ["threadId"], properties: { threadId: nonempty }, ...closed } as const;
export const gmailFailureSchema = { type: "object", required: ["status", "error"], properties: { status: { type: "string", const: "failed" }, error: { type: "object", required: ["code", "message"], properties: {
  code: { enum: ["INVALID_REQUEST", "CONFIGURATION", "INVALID_RESPONSE", "READ_FAILED"] }, message: nonempty,
}, ...closed } }, ...closed } as const;
const identity = { callId: nonempty };
const searchOperation = "search", threadOperation = "thread";
export const gmailRequestRecordSchema = { anyOf: [
  { type: "object", required: ["callId", "operation", "request"], properties: { ...identity, operation: { type: "string", const: searchOperation }, request: searchAuditRequest }, ...closed },
  { type: "object", required: ["callId", "operation", "request"], properties: { ...identity, operation: { type: "string", const: threadOperation }, request: threadAuditRequest }, ...closed },
] } as const;
const response = { ...identity, metadata: { type: "object", required: ["elapsedMs"], properties: { elapsedMs: { type: "number", minimum: 0 } }, ...closed } as const };
const auditOutcome = <const Result extends JsonSchema>(result: Result) => ({ anyOf: [
  { type: "object", required: ["status", "result"], properties: { status: { type: "string", const: "completed" }, result }, ...closed }, gmailFailureSchema,
] } as const);
export const gmailResponseRecordSchema = { anyOf: [
  { type: "object", required: ["callId", "metadata", "operation", "response"], properties: { ...response, operation: { type: "string", const: searchOperation },
    response: auditOutcome({ type: "array", items: gmailThreadReferenceSchema } as const) }, ...closed },
  { type: "object", required: ["callId", "metadata", "operation", "response"], properties: { ...response, operation: { type: "string", const: threadOperation },
    response: auditOutcome({ type: "array", items: gmailMessageReferenceSchema, minItems: 1 } as const) }, ...closed },
] } as const;

function freeze(value: object): void {
  for (const child of Object.values(value)) if (child !== null && typeof child === "object" && !Object.isFrozen(child)) freeze(child);
  Object.freeze(value);
}
for (const schema of [gmailSearchRequestSchema, gmailThreadRequestSchema, gmailSearchResponseSchema, gmailThreadResponseSchema,
  gmailRequestRecordSchema, gmailResponseRecordSchema, gmailFailureSchema]) freeze(schema);
