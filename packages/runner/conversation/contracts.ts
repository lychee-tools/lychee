/** Closed Conversation record envelopes and the minimum chat audit protocol. */
import { Type } from "typebox";
import { Compile } from "typebox/compile";
import { absent, closed, definitions, freezeSchema, json, jsonObject, logFields, nonempty, recordEntry, recordSequence,
  schemaOptions, serviceAuditEntry, text, toolLogFields, utcTime, objectSchema, type SchemaProperties, type WithServiceAudits } from "../schema.ts";
import { checkCaptured, timestamp } from "../value.ts";
import type { ServiceDefinitions } from "../types.ts";
import type { ChatAuditEntry, SchemaValue } from "@lychee-tools/contract";
import type { ChatDefinition } from "./types.ts";
const CHAT_SOURCE = "chat";

function entry<const Kind extends string, const Fields extends SchemaProperties, const R extends readonly (keyof Fields & string)[]>(
  kind: Kind, fields: Fields, required: R,
) { return recordEntry("conversationId", kind, recordSequence, fields, required); }
// Open auxiliary names still use a closed envelope, with chat reserved for its own branches.
const conversationAuditEnvelope = serviceAuditEntry("conversationId", { type: "string", pattern: "^(?!chat(?![\\s\\S]))" } as const);
const nativeId = { type: "string", pattern: "^[a-zA-Z0-9_-]{1,128}(?![\\s\\S])" } as const;
const turn = { turnSequence: recordSequence };
const date = { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}(?![\\s\\S])" } as const;
const conversationTimeSchema = { anyOf: [
  { type: "object", required: ["capturedAt", "timeZone", "timeZoneSource", "inputLocalDate", "capturedLocalDate"], properties: { capturedAt: utcTime, timeZone: { type: "null" }, timeZoneSource: { type: "string", const: "unknown" }, inputLocalDate: { type: "null" }, capturedLocalDate: { type: "null" } }, ...closed },
  { type: "object", required: ["capturedAt", "timeZone", "timeZoneSource", "inputLocalDate", "capturedLocalDate"], properties: { capturedAt: utcTime, timeZone: { type: "string", pattern: "^[A-Za-z0-9_+./-]{1,128}(?![\\s\\S])" },
    timeZoneSource: { type: "string", pattern: "^(?!unknown(?![\\s\\S]))[a-z][a-z0-9-]{0,127}(?![\\s\\S])" }, inputLocalDate: date, capturedLocalDate: date }, ...closed },
] } as const;
export const conversationErrorCodeSchema = { enum: ["MODEL_FAILED", "TOOL_FAILED", "RECORDING_FAILED", "INTERRUPTED"] } as const;
export type ConversationErrorCode = SchemaValue<typeof conversationErrorCodeSchema>;
const decision = { callIds: { type: "array", items: nativeId, minItems: 1, uniqueItems: true }, decision: { enum: ["approve", "reject"] }, reason: text } as const;
const decisionRequired = ["callIds", "decision"] as const;
export const toolDecisionCommandSchema = freezeSchema(objectSchema(decision, decisionRequired, closed));
export type ToolDecision = SchemaValue<typeof toolDecisionCommandSchema>;
const toolDecisionRecordSchema = freezeSchema(objectSchema({ type: { type: "string", const: "tool.decision" }, ...decision }, ["type", ...decisionRequired], closed));
export type ToolDecisionRecord = SchemaValue<typeof toolDecisionRecordSchema>;
export const conversationToolResultSchema = freezeSchema(objectSchema({ status: { enum: ["completed", "failed"] }, result: json },
  ["status", "result"], { ...closed, $defs: definitions }));
export type ConversationToolResult = SchemaValue<typeof conversationToolResultSchema>;
const auditPayload = { additionalProperties: json };
const call = { callId: nonempty };
const requestAudit = { type: "object", required: ["callId"], properties: call, ...auditPayload } as const;
const responseAudit = { anyOf: [
  { type: "object", required: ["callId", "status"], properties: { ...call, status: { enum: ["completed", "cancelled"] }, error: absent }, ...auditPayload },
  { type: "object", required: ["callId", "status", "error"], properties: { ...call, status: { enum: ["failed", "refused", "incomplete"] },
    error: { type: "object", required: ["code", "message"], properties: { code: nonempty, message: nonempty }, ...closed } }, ...auditPayload },
] } as const;
const chatService = { type: "string", const: CHAT_SOURCE } as const;
const chatAuditRequired = ["service", "event", "payload"] as const;
const chatRequestAudit = entry("service.audit", { service: chatService, event: { type: "string", const: "chat.request" }, payload: requestAudit }, chatAuditRequired);
const chatResponseAudit = entry("service.audit", { service: chatService, event: { type: "string", const: "chat.response" }, payload: responseAudit }, chatAuditRequired);
const coreSchemas = [
  recordEntry("conversationId", "conversation.info", { type: "number", const: 1 }, {}, []),
  entry("turn.user", { message: nonempty }, ["message"]),
  entry("turn.start", { ...turn, instructions: nonempty, time: conversationTimeSchema }, ["turnSequence"]),
  entry("turn.assistant", { message: text, itemId: nativeId }, ["message"]),
  entry("turn.reasoning", { itemId: nativeId, encryptedContent: { anyOf: [{ type: "null" }, text] }, summary: { type: "array", items: text } },
    ["itemId", "encryptedContent", "summary"]),
  entry("turn.end", { ...turn, status: { type: "string", const: "completed" } }, ["turnSequence", "status"]),
  entry("turn.end", { ...turn, status: { type: "string", const: "stopped" } }, ["turnSequence", "status"]),
  entry("turn.end", { ...turn, status: { type: "string", const: "failed" }, errorCode: conversationErrorCodeSchema, errorMessage: nonempty },
    ["turnSequence", "status", "errorCode", "errorMessage"]),
  entry("tool.request", { callId: nativeId, itemId: nativeId, name: { type: "string", pattern: "^[a-zA-Z0-9_-]{1,64}(?![\\s\\S])" }, arguments: jsonObject, kind: { enum: ["read", "write"] } },
    ["callId", "name", "arguments", "kind"]),
  entry(toolDecisionRecordSchema.properties.type.const, decision, decisionRequired),
  entry("tool.start", { callId: nativeId }, ["callId"]),
  entry("tool.response", { callId: nativeId, status: { enum: ["completed", "failed", "skipped"] }, result: json }, ["callId", "status", "result"]),
  entry("tool.log", toolLogFields, ["level", "event", "callId"]),
  entry("runner.log", logFields, ["level", "event"]),
] as const;
const envelope = freezeSchema({ anyOf: [...coreSchemas, conversationAuditEnvelope], ...schemaOptions } as const);
type AuditHeader = Omit<SchemaValue<typeof conversationAuditEnvelope>, "service" | "event" | "payload">;
export type ChatAuditFor<S extends ServiceDefinitions> =
  S extends { readonly chat: ChatDefinition<infer E> } ? E : ChatAuditEntry;
export type ConversationRecord<S extends ServiceDefinitions = ServiceDefinitions> = S extends unknown
  ? WithServiceAudits<SchemaValue<typeof envelope>, Omit<S, typeof CHAT_SOURCE>>
    | (AuditHeader & { service: typeof CHAT_SOURCE } & ChatAuditFor<S>)
  : never;
export const conversationRecordSchema = freezeSchema({
  ...envelope, anyOf: [...coreSchemas, conversationAuditEnvelope, chatRequestAudit, chatResponseAudit],
} as const);
// The chat branches' minimum wire protocol corresponds to the independently declared ChatAuditEntry.
const validator = Compile(Type.Unsafe<ConversationRecord>(conversationRecordSchema));
export function checkConversationRecord(input: unknown): input is ConversationRecord { return checkCaptured(input, checkCapturedConversationRecord); }
export function checkCapturedConversationRecord(value: unknown): value is ConversationRecord {
  if (!validator.Check(value) || !timestamp(value.at)) return false;
  if (value.type === "turn.start" && value.time) {
    const time = value.time;
    if (!timestamp(time.capturedAt) || (time.timeZone !== null &&
        (!timestamp(`${time.inputLocalDate}T00:00:00.000Z`) || !timestamp(`${time.capturedLocalDate}T00:00:00.000Z`)))) return false;
  }
  return true;
}
