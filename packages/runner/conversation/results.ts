/** Conversation-only persisted results and metering schemas. */
import type { SchemaValue } from "@lychee-tools/contract";
import { compileSchema } from "../compile-schema.ts";
import { closed, freezeSchema, identity, natural, nonempty, recordSequence } from "../schema.ts";
import { canonical, resultFields, resultSummary, resultTime } from "../result-fields.ts";
import { summaryIsSafe } from "../result-summary.ts";
import { copyJson } from "../value.ts";
import type { ConversationRunResult, ConversationSummary } from "./types.ts";
import { conversationErrorCodeSchema } from "./contracts.ts";

const conversation = { ...resultFields, summary: resultSummary, conversationId: identity, turnSequence: recordSequence };
export const conversationRunResultSchema = freezeSchema({ anyOf: [
  { type: "object", required: ["type", "startedAt", "endedAt", "summary", "conversationId", "turnSequence", "status"], properties: { ...conversation, status: { type: "string", const: "completed" } }, ...closed },
  { type: "object", required: ["type", "startedAt", "endedAt", "summary", "conversationId", "turnSequence", "status", "errorCode", "errorMessage"], properties: { ...conversation, status: { type: "string", const: "failed" }, errorCode: conversationErrorCodeSchema, errorMessage: nonempty }, ...closed },
  { type: "object", required: ["type", "startedAt", "endedAt", "summary", "conversationId", "turnSequence", "status"], properties: { ...conversation, status: { type: "string", const: "stopped" } }, ...closed },
] } as const);
/** Result-file header, distinct from the raw conversation.info envelope. */
export const conversationInfoSchema = freezeSchema({ type: "object", required: ["type", "conversationId", "createdAt", "updatedAt"], properties: { type: { type: "string", const: "conversation.info" }, conversationId: identity,
  createdAt: resultTime, updatedAt: resultTime }, ...closed } as const);
export type ConversationResultInfo = SchemaValue<typeof conversationInfoSchema>;
const summarySchema = freezeSchema({ type: "object", required: ["conversationId", "createdAt", "updatedAt", "runCount", "latestResult", "results"], properties: { conversationId: identity, createdAt: resultTime, updatedAt: resultTime, runCount: natural, latestResult: { anyOf: [conversationRunResultSchema, { type: "null" }] },
  results: { type: "array", items: conversationRunResultSchema } }, ...closed } as const);
const result = compileSchema(conversationRunResultSchema), info = compileSchema(conversationInfoSchema), checkSummary = compileSchema(summarySchema);

export function checkConversationRunResult(value: unknown): value is ConversationRunResult {
  try {
    const captured: unknown = copyJson(value, "INVALID_DATA", "results");
    return result.Check(captured) && canonical(captured.startedAt) && canonical(captured.endedAt) && summaryIsSafe(captured.summary);
  } catch { return false; }
}
export function checkConversationInfo(value: unknown): value is ConversationResultInfo {
  try {
    const captured = copyJson(value, "INVALID_DATA", "results");
    return info.Check(captured) && canonical(captured.createdAt) && captured.updatedAt === captured.createdAt;
  } catch { return false; }
}
export function checkConversationSummary(value: unknown): value is ConversationSummary {
  try {
    const captured = copyJson(value, "INVALID_DATA", "results");
    if (!checkSummary.Check(captured) || !canonical(captured.createdAt) || !canonical(captured.updatedAt)) return false;
    if (captured.runCount !== captured.results.length || !captured.results.every(row => checkConversationRunResult(row) && row.conversationId === captured.conversationId)) return false;
    const latest = captured.results.at(-1);
    if (!latest) return captured.latestResult === null && captured.updatedAt === captured.createdAt;
    return captured.latestResult !== null && checkConversationRunResult(captured.latestResult)
      && captured.latestResult.turnSequence === latest.turnSequence && captured.updatedAt === latest.endedAt;
  } catch { return false; }
}
