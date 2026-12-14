/** Select the Job envelope or the Conversation protocol for single-row fixture assertions. */
import { isProxy } from "node:util/types";
import { checkCapturedJobRecordEnvelope, type JobRecord } from "../job/record-schema.ts";
import { checkCaptured } from "../value.ts";
import { checkConversationRecord, conversationRecordSchema, type ConversationRecord } from "../index.ts";

export type FixtureRecord = JobRecord | ConversationRecord;
/** Fixture adapters validate the wire envelope themselves, regardless of the caller's registry. */
export type ObservedJobs<Row = unknown> = { subscribeRecords(input: { runId: string; signal: AbortSignal }): AsyncIterable<Row> };

export { conversationRecordSchema };
export function checkFixtureRecord(input: unknown): input is FixtureRecord {
  if (!input || typeof input !== "object" || isProxy(input)) return false;
  return Object.hasOwn(input, "conversationId") ? checkConversationRecord(input) : checkCaptured(input, checkCapturedJobRecordEnvelope);
}
