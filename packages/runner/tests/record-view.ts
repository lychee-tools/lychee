/** Test-only semantic projection. The input is always the new validated wire contract.
 * Domain assertions can compare native service facts independently of the persistence envelope.
 */
import assert from "node:assert/strict";
import { checkFixtureRecord as checkRunRecord, type FixtureRecord } from "./record-check.ts";
import { copyJson } from "../value.ts";
import { stringifyJson } from "../json.ts";
import type { JsonValue } from "@lychee-tools/contract";
import type { LlmRequestRecord, LlmResponseRecord } from "./fixtures/llm.ts";
import type { LedgerAuditEntry } from "./fixtures/ledger.ts";

// Archive fixtures intentionally include events that Runner never interprets. Only the
// assertions on synthetic producers below know a payload shape.
type NativeData = {
  "llm.request": Omit<LlmRequestRecord, "callId">; "llm.response": Omit<LlmResponseRecord, "callId">;
  "ledger.request": Omit<LedgerAuditEntry["payload"], "callId">; "ledger.response": Omit<LedgerAuditEntry["payload"], "callId">;
  "gmail.request": { operation: string; request: Record<string, JsonValue> }; "gmail.response": { operation: string; response: Record<string, JsonValue> };
  "receipts.request": { operation: string; request: Record<string, JsonValue> }; "receipts.response": { operation: string; response: Record<string, JsonValue> };
  "storage.read.request": { request: Record<string, JsonValue> }; "storage.read.response": { response: Record<string, JsonValue> };
  "storage.beforeTransaction": { filePath: string }; "storage.beforeCommit": { changed: boolean; filePath: string; before?: JsonValue; after?: JsonValue };
  "storage.afterTransaction": { outcome: string; elapsedMs?: number; error?: { code: string; message: string } };
  "message.request": { message: string }; "message.response": { message: string; outcome: string };
};
type Native<K extends keyof NativeData = keyof NativeData> = K extends keyof NativeData ?
  ({ runId: string } | { conversationId: string }) & { sequence: number; at: string; service: string; type: K; callId: string; data: NativeData[K] } : never;
export type FactRecord = FixtureRecord | Native;
// Test projections inspect optional native payloads even when iterating over other record kinds.
type WithOptionalData<R> = R extends unknown ? "data" extends keyof R ? R : R & { data?: never } : never;
export type TestRecord = WithOptionalData<FactRecord>;
export type TestJobRecord = Extract<TestRecord, { runId: string }>;
export type RecordOf<K extends TestRecord["type"]> = Extract<TestRecord, { type: K }>;
export type OperationRecord<K extends TestRecord["type"], Op extends string> = RecordOf<K> & { data: RecordOf<K>["data"] & { operation: Op } };
export type ConversationRecordOf<K extends TestRecord["type"]> = Extract<RecordOf<K>, { conversationId: string }>;
export type ConversationOperationRecord<K extends TestRecord["type"], Op extends string> = ConversationRecordOf<K> & { data: Extract<ConversationRecordOf<K>["data"], { operation: Op }> };
/** Explicit synthetic default registrations, not production provenance inference. */
const fixtureOwners: Readonly<Record<string, string>> = {
  "llm.request": "llm", "llm.response": "llm", "ledger.request": "ledger", "ledger.response": "ledger",
  "gmail.request": "gmail", "gmail.response": "gmail", "receipts.request": "receipts", "receipts.response": "receipts",
  "storage.read.request": "storage", "storage.read.response": "storage", "storage.beforeTransaction": "storage",
  "storage.beforeCommit": "storage", "storage.afterTransaction": "storage", "message.request": "messageBuffer", "message.response": "messageBuffer",
};
export function fixtureOwner(value: Record<string, JsonValue>): Record<string, JsonValue> {
  const kind = String(value.type);
  const event = kind === "service.audit" ? String(value.event) : kind;
  const owner = Object.hasOwn(fixtureOwners, event) ? fixtureOwners[event] : undefined;
  return owner === undefined && kind !== "service.audit" ? value : { ...value, service: Object.hasOwn(value, "service") ? value.service : owner ?? "ledger" };
}
/** Fixture builder input uses native fact fields; all files it emits use only the current wire envelope. */
export function fixtureWire(input: unknown): Record<string, JsonValue> {
  const captured = copyJson(input);
  assert.ok(captured && typeof captured === "object" && !Array.isArray(captured));
  const value = fixtureOwner(captured);
  const { type, callId, data, ...envelope } = value;
  if (typeof type !== "string" || !Object.hasOwn(fixtureOwners, type) || data === null || typeof data !== "object"
    || Array.isArray(data) || callId === undefined || Object.hasOwn(data, "callId")) return value;
  return { ...envelope, type: "service.audit", event: type, payload: { ...data, callId } };
}
export function recordsJsonl(records: readonly unknown[]): string { return records.map(record => stringifyJson(fixtureWire(record)) + "\n").join(""); }
export function checkedFixtureRecord(input: unknown): FixtureRecord {
  const wire: unknown = JSON.parse(stringifyJson(fixtureWire(input))); assert.ok(checkRunRecord(wire)); return wire;
}
export function conversationRecord(input: unknown) {
  const record = recordView(checkedFixtureRecord(input)); assert.ok("conversationId" in record); return record;
}
export function present<T>(value: T | undefined | null): T { assert.ok(value !== undefined && value !== null); return value; }
export function jsonObject(value: unknown): Record<string, JsonValue> {
  assert.ok(value !== null && typeof value === "object" && !Array.isArray(value)); copyJson(value);
  return value as Record<string, JsonValue>;
}
export function jsonArray(value: unknown): JsonValue[] {
  assert.ok(Array.isArray(value)); copyJson(value); return value as JsonValue[];
}
export function requireRecord<K extends TestRecord["type"]>(record: TestRecord | undefined, type: K): Extract<TestRecord, { type: K }> {
  assert.ok(record?.type === type, `Expected ${type}`); return record as Extract<TestRecord, { type: K }>;
}
export function toFactRecord(record: FixtureRecord): FactRecord {
  if (record.type !== "service.audit" || !Object.hasOwn(fixtureOwners, record.event)) return record;
  const { type: _type, event, payload, ...envelope } = record; void _type;
  const { callId, ...data } = payload as Record<string, JsonValue>;
  return { ...envelope, type: event, callId, data } as FactRecord;
}

export function recordView(record: unknown): TestRecord {
  assert.ok(checkRunRecord(record));
  return toFactRecord(record);
}
