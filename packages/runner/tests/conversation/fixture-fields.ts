/** Domain-level assertions select only the current flat fact fields they intend to compare. */
import type { ConversationRecord } from "../../index.ts";
type Row<K extends ConversationRecord["type"]> = Extract<ConversationRecord, { type: K }>;

export function requestFields(record: Row<"tool.request">): Pick<Row<"tool.request">, "name" | "arguments">;
export function requestFields(record: Row<"tool.request"> | undefined): Pick<Row<"tool.request">, "name" | "arguments"> | undefined;
export function requestFields(record: Row<"tool.request"> | undefined) {
  return record && { name: record.name, arguments: record.arguments };
}
export function outcomeFields(record: Row<"tool.response">): Pick<Row<"tool.response">, "status" | "result">;
export function outcomeFields(record: Row<"tool.response"> | undefined): Pick<Row<"tool.response">, "status" | "result"> | undefined;
export function outcomeFields(record: Row<"tool.response"> | undefined) {
  return record && { status: record.status, result: record.result };
}
type ReviewFields = Pick<Row<"tool.decision">, "decision" | "reason">;
export function decisionFields(record: ReviewFields): ReviewFields;
export function decisionFields(record: ReviewFields | undefined): ReviewFields | undefined;
export function decisionFields(record: ReviewFields | undefined) {
  return record && { decision: record.decision, ...(record.reason === undefined ? {} : { reason: record.reason }) };
}
