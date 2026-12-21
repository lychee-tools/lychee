/** Closed Conversation record envelopes and the minimum chat audit protocol. */
import { Type, type Static, type TProperties } from "typebox";
import { Compile } from "typebox/compile";
import { absent, closed, definitions, freezeSchema, json, jsonObject, logFields, nonempty, recordEntry, recordSequence,
  schemaOptions, serviceAuditEntry, text, toolLogFields, utcTime, type WithServiceAudits } from "../schema.ts";
import { checkCaptured, timestamp } from "../value.ts";
import type { ServiceDefinitions } from "../types.ts";
import type { ChatAuditEntry, ChatModel, Service } from "@lychee-tools/contract";
const CHAT_SOURCE = "chat";

function entry<const Kind extends string, Fields extends TProperties>(kind: Kind, fields: Fields) { return recordEntry("conversationId", kind, fields); }
// Open auxiliary names still use a closed envelope, with chat reserved for its own branches.
const conversationAuditEnvelope = serviceAuditEntry("conversationId", Type.String({ pattern: "^(?!chat(?![\\s\\S]))" }));
const nativeId = Type.String({ pattern: "^[a-zA-Z0-9_-]{1,128}(?![\\s\\S])" });
const turn = { turnSequence: recordSequence };
const date = Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}(?![\\s\\S])" });
export const conversationTimeSchema = Type.Union([
  Type.Object({ capturedAt: utcTime, timeZone: Type.Null(), timeZoneSource: Type.Literal("unknown"), inputLocalDate: Type.Null(), capturedLocalDate: Type.Null() }, closed),
  Type.Object({ capturedAt: utcTime, timeZone: Type.String({ pattern: "^[A-Za-z0-9_+./-]{1,128}(?![\\s\\S])" }),
    timeZoneSource: Type.String({ pattern: "^(?!unknown(?![\\s\\S]))[a-z][a-z0-9-]{0,127}(?![\\s\\S])" }), inputLocalDate: date, capturedLocalDate: date }, closed),
]);
export const conversationErrorCodeSchema = Type.Enum(["MODEL_FAILED", "TOOL_FAILED", "RECORDING_FAILED", "INTERRUPTED"]);
export type ConversationErrorCode = Static<typeof conversationErrorCodeSchema>;
const decision = { callIds: Type.Array(nativeId, { minItems: 1, uniqueItems: true }), decision: Type.Enum(["approve", "reject"]), reason: Type.Optional(text) };
export const toolDecisionCommandSchema = freezeSchema(Type.Object(decision, closed));
export type ToolDecision = Static<typeof toolDecisionCommandSchema>;
const toolDecisionRecordSchema = freezeSchema(Type.Object({ type: Type.Literal("tool.decision"), ...decision }, closed));
export type ToolDecisionRecord = Static<typeof toolDecisionRecordSchema>;
export const conversationToolResultSchema = freezeSchema(Type.Object({ status: Type.Enum(["completed", "failed"]), result: json }, {
  ...closed, $defs: definitions,
}));
export type ConversationToolResult = Static<typeof conversationToolResultSchema>;
const auditPayload = { additionalProperties: json };
const call = { callId: nonempty };
const requestAudit = Type.Object(call, auditPayload);
const responseAudit = Type.Union([
  Type.Object({ ...call, status: Type.Enum(["completed", "cancelled"]), error: absent }, auditPayload),
  Type.Object({ ...call, status: Type.Enum(["failed", "refused", "incomplete"]),
    error: Type.Object({ code: nonempty, message: nonempty }, closed) }, auditPayload),
]);
const chatRequestAudit = entry("service.audit", { service: Type.Literal(CHAT_SOURCE), event: Type.Literal("chat.request"), payload: requestAudit });
const chatResponseAudit = entry("service.audit", { service: Type.Literal(CHAT_SOURCE), event: Type.Literal("chat.response"), payload: responseAudit });
const coreSchemas = [
  recordEntry("conversationId", "conversation.info", {}, Type.Literal(1)),
  entry("turn.user", { message: nonempty }),
  entry("turn.start", { ...turn, instructions: Type.Optional(nonempty), time: Type.Optional(conversationTimeSchema) }),
  entry("turn.assistant", { message: text, itemId: Type.Optional(nativeId) }),
  entry("turn.reasoning", { itemId: nativeId, encryptedContent: Type.Union([Type.Null(), text]), summary: Type.Array(text) }),
  entry("turn.end", { ...turn, status: Type.Literal("completed") }),
  entry("turn.end", { ...turn, status: Type.Literal("stopped") }),
  entry("turn.end", { ...turn, status: Type.Literal("failed"), errorCode: conversationErrorCodeSchema, errorMessage: nonempty }),
  entry("tool.request", { callId: nativeId, itemId: Type.Optional(nativeId), name: Type.String({ pattern: "^[a-zA-Z0-9_-]{1,64}(?![\\s\\S])" }), arguments: jsonObject, kind: Type.Enum(["read", "write"]) }),
  entry(toolDecisionRecordSchema.properties.type.const, decision),
  entry("tool.start", { callId: nativeId }),
  entry("tool.response", { callId: nativeId, status: Type.Enum(["completed", "failed", "skipped"]), result: json }),
  entry("tool.log", toolLogFields),
  entry("runner.log", logFields),
] as const;
const envelope = freezeSchema(Type.Union([...coreSchemas, conversationAuditEnvelope], schemaOptions));
type AuditHeader = Omit<Static<typeof conversationAuditEnvelope>, "service" | "event" | "payload">;
export type ChatAuditFor<S extends ServiceDefinitions> =
  S extends { readonly chat: Service<ChatModel, infer E extends ChatAuditEntry> } ? E : ChatAuditEntry;
export type ConversationRecord<S extends ServiceDefinitions = ServiceDefinitions> = S extends unknown
  ? WithServiceAudits<Static<typeof envelope>, Omit<S, typeof CHAT_SOURCE>>
    | (AuditHeader & { service: typeof CHAT_SOURCE } & ChatAuditFor<S>)
  : never;
// `Type.Unsafe` only annotates the static type; build the complete schema first and never mutate its result.
export const conversationRecordSchema = freezeSchema(Type.Unsafe<ConversationRecord>({
  ...envelope, ...schemaOptions, anyOf: [...coreSchemas, conversationAuditEnvelope, chatRequestAudit, chatResponseAudit],
}));
const validator = Compile(conversationRecordSchema);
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
