/** Public business schemas and audit-only references. Header text retains its original meaning. */
import { Type, type TSchema } from "typebox";

const closed = { additionalProperties: false } as const;
const text = Type.String();
const nonempty = Type.String({ pattern: "\\S" });
const count = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const subjects = () => Type.Array(text, { minItems: 1 });

// Business text is validated for well-formed Unicode and nonblank content (where required) by the client.
const businessNonempty = Type.String({ minLength: 1 });

export const gmailSearchRequestSchema = Type.Object({ query: businessNonempty }, closed);
export const gmailThreadRequestSchema = Type.Object({ threadId: businessNonempty }, closed);
export const gmailThreadSummarySchema = Type.Object({ threadId: businessNonempty, messageCount: count,
  subjects: subjects(), date: text, snippet: text }, closed);
export const gmailMessageSchema = Type.Object({ messageId: businessNonempty, threadId: businessNonempty,
  subject: text, from: text, to: text, date: text, text: businessNonempty }, closed);
export const gmailSearchResponseSchema = Type.Array(gmailThreadSummarySchema);
export const gmailThreadResponseSchema = Type.Array(gmailMessageSchema, { minItems: 1 });

// Audit records use nonblank call IDs and preserve the original header text.
export const gmailThreadReferenceSchema = Type.Object({ threadId: nonempty, messageCount: count,
  subjects: subjects() }, closed);
export const gmailMessageReferenceSchema = Type.Object({ messageId: nonempty, threadId: nonempty, subject: text }, closed);
const searchAuditRequest = Type.Object({ query: nonempty }, closed);
const threadAuditRequest = Type.Object({ threadId: nonempty }, closed);
export const gmailFailureSchema = Type.Object({ status: Type.Literal("failed"), error: Type.Object({
  code: Type.Enum(["INVALID_REQUEST", "CONFIGURATION", "INVALID_RESPONSE", "READ_FAILED"]), message: nonempty,
}, closed) }, closed);
const identity = { callId: nonempty };
const searchOperation = "search", threadOperation = "thread";
export const gmailRequestRecordSchema = Type.Union([
  Type.Object({ ...identity, operation: Type.Literal(searchOperation), request: searchAuditRequest }, closed),
  Type.Object({ ...identity, operation: Type.Literal(threadOperation), request: threadAuditRequest }, closed),
]);
const response = { ...identity, metadata: Type.Object({ elapsedMs: Type.Number({ minimum: 0 }) }, closed) };
const auditOutcome = <Result extends TSchema>(result: Result) => Type.Union([
  Type.Object({ status: Type.Literal("completed"), result }, closed), gmailFailureSchema,
]);
export const gmailResponseRecordSchema = Type.Union([
  Type.Object({ ...response, operation: Type.Literal(searchOperation),
    response: auditOutcome(Type.Array(gmailThreadReferenceSchema)) }, closed),
  Type.Object({ ...response, operation: Type.Literal(threadOperation),
    response: auditOutcome(Type.Array(gmailMessageReferenceSchema, { minItems: 1 })) }, closed),
]);

function freeze(value: object): void {
  for (const child of Object.values(value)) if (child !== null && typeof child === "object" && !Object.isFrozen(child)) freeze(child);
  Object.freeze(value);
}
for (const schema of [gmailSearchRequestSchema, gmailThreadRequestSchema, gmailSearchResponseSchema, gmailThreadResponseSchema,
  gmailRequestRecordSchema, gmailResponseRecordSchema, gmailFailureSchema]) freeze(schema);
