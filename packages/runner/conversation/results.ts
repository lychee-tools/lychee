/** Conversation-only persisted results and metering schemas. */
import { Type, type Static } from "typebox";
import { Compile } from "typebox/compile";
import { closed, freezeSchema, identity, natural, nonempty, recordSequence } from "../schema.ts";
import { canonical, resultFields, resultSummary, resultTime } from "../result-fields.ts";
import { summaryIsSafe } from "../result-summary.ts";
import { copyJson } from "../value.ts";
import type { ConversationRunResult, ConversationSummary } from "./types.ts";
import { conversationErrorCodeSchema } from "./contracts.ts";

const conversation = { ...resultFields, summary: resultSummary, conversationId: identity, turnSequence: recordSequence };
export const conversationRunResultSchema = freezeSchema(Type.Union([
  Type.Object({ ...conversation, status: Type.Literal("completed") }, closed),
  Type.Object({ ...conversation, status: Type.Literal("failed"), errorCode: conversationErrorCodeSchema, errorMessage: nonempty }, closed),
  Type.Object({ ...conversation, status: Type.Literal("stopped") }, closed),
]));
/** Result-file header, distinct from the raw conversation.info envelope. */
export const conversationInfoSchema = freezeSchema(Type.Object({ type: Type.Literal("conversation.info"), conversationId: identity,
  createdAt: resultTime, updatedAt: resultTime }, closed));
export type ConversationResultInfo = Static<typeof conversationInfoSchema>;
const summarySchema = freezeSchema(Type.Object({ conversationId: identity, createdAt: resultTime, updatedAt: resultTime, runCount: natural, latestResult: Type.Union([conversationRunResultSchema, Type.Null()]),
  results: Type.Array(conversationRunResultSchema) }, closed));
const result = Compile(conversationRunResultSchema), info = Compile(conversationInfoSchema), checkSummary = Compile(summarySchema);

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
