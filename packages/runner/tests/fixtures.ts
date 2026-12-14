import { fakeClient as withFakeLifecycle } from "./fixtures/disposable.ts";
import assert from "node:assert/strict";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { temporaryHistory } from "./fixtures/temporary-history.ts";
import type { TestContext } from "node:test";
import type { LlmClient, LlmClientOptions, LlmRequestRecord, LlmResponseRecord, LlmTokenUsage, LlmWebSearchUsage, LlmGenerateRequest, LlmSearchRequest } from "./fixtures/llm.ts";

import { createJobRunner, RunnerError } from "../index.ts";
import { createMessageBus, createMessageBufferService, type MessageBus } from "./fixtures/messages.ts";
import { createLedgerService } from "./fixtures/ledger.ts";
import { createStorageService } from "./fixtures/storage.ts";
import { createGmailService } from "./fixtures/gmail.ts";
import { createReceiptsReadService } from "./fixtures/receipts.ts";
import { createLlmService } from "./fixtures/llm.ts";
import type { ClientsOf, SummaryOf } from "../index.ts";
import type { JsonValue } from "@lychee-tools/contract";
import type { ObservedJobs } from "./record-check.ts";

import type { JobRunResult } from "../job/result-schema.ts";
import { stringifyJson } from "../json.ts";
import { copyJson } from "../value.ts";
import { recordView, fixtureWire, fixtureOwner, type TestJobRecord, type TestRecord } from "./record-view.ts";

export const request: LlmGenerateRequest = { instructions: "Fixture only.", input: "synthetic", outputSchema: { type: "object" } };
export function configuration<M extends string = "fixture.changed">(recordDirectory: string, ledgerFile: string, messageBus?: MessageBus<M>) {
  const bus = messageBus ?? createMessageBus({ messageTypes: [] as M[], handler() {} });
  return { recordDirectory, services: {
    ledger: createLedgerService(), storage: createStorageService(ledgerFile), llm: createLlmService(),
    gmail: createGmailService("fixture@example.test"), receipts: createReceiptsReadService(ledgerFile), messageBuffer: createMessageBufferService(bus),
  } };
}
export async function fixture(t: TestContext) {
  const { parent, directory } = await temporaryHistory(t);
  const ledgerFile = join(parent, "ledger.yaml");
  await writeFile(ledgerFile, JSON.stringify({ procurements: [], transactions: [], fulfillments: [] }), { mode: 0o600 });
  const options = configuration(directory, ledgerFile);
  return { parent, directory, ledgerFile, gmailAccount: "fixture@example.test", options, runner: createJobRunner(options),
    withMessages: <M extends string>(messageBus: MessageBus<M>) => configuration(directory, ledgerFile, messageBus) };
}
export function code(expected: string, jobStarted?: boolean) {
  return (cause: unknown) => {
    assert.ok(cause instanceof RunnerError);
    assert.equal(cause.code, expected);
    if (jobStarted !== undefined) assert.equal(cause.jobStarted, jobStarted);
    assert.doesNotMatch(cause.message, /PRIVATE/);
    return true;
  };
}
type TestEntry = Record<string, JsonValue> & { type: string; runId: string; data?: JsonValue; message?: string };
/** Finite terminal Job replay. For live prefixes, consume subscribeRecords with an explicit stop condition. */
export async function runRecords(runner: ObservedJobs, runId: string): Promise<TestJobRecord[]> {
  const controller = new AbortController(), rows: TestJobRecord[] = [];
  try {
    for await (const record of runner.subscribeRecords({ runId, signal: controller.signal })) {
      const view = recordView(record); assert.ok("runId" in view); rows.push(view);
    }
  } finally { controller.abort(); }
  return rows;
}
export async function logsOf(runner: ObservedJobs, runId: string): Promise<TestEntry[]> {
  return (await runRecords(runner, runId)).filter(record => record.type !== "job.start" && record.type !== "job.end") as unknown as TestEntry[];
}
/** Observe one saved prefix without requiring a terminal result or cancelling execution. */
export async function prefixRecords(runner: ObservedJobs, runId: string, count: number): Promise<TestRecord[]> {
  const controller = new AbortController(), rows: TestRecord[] = [];
  try {
    for await (const record of runner.subscribeRecords({ runId, signal: controller.signal })) {
      rows.push(recordView(record)); if (rows.length >= count) break;
    }
  } finally { controller.abort(); }
  return rows;
}
export type FixtureClients<M extends string = "fixture.changed"> = ClientsOf<ReturnType<typeof configuration<M>>["services"]>;
export type FixtureRunSummary = SummaryOf<ReturnType<typeof configuration>["services"]>;
export function assertJobResult(value: JobRunResult<FixtureRunSummary>): asserts value is JobRunResult<FixtureRunSummary> { assert.ok("jobId" in value); }
export function job<M extends string = "fixture.changed">(execute: (services: Readonly<FixtureClients<M>>, logger: import("../index.ts").Logger) => Promise<void>, jobId = "example") {
  return { jobId, execute };
}
export async function records(directory: string, name: string, runId: string): Promise<Array<Record<string, JsonValue>>> {
  return (await readFile(join(directory, "jobs", name, `${runId}.jsonl`), "utf8")).trim().split("\n").map(line => {
    const value: unknown = JSON.parse(stringifyJson(recordView(JSON.parse(line))));
    assert.ok(value && typeof value === "object" && !Array.isArray(value)); return value as Record<string, JsonValue>;
  });
}
export function rawRecords(runId: string, jobId = "example", at = "2026-01-01T00:00:00.000Z") {
  const result: Array<Record<string, JsonValue>> = [];
  const push = (record: Record<string, JsonValue>) => { result.push(fixtureOwner({ ...record, runId, sequence: result.length + 1, at })); };
  push({ type: "job.start", jobId });
  return { result, push };
}
export async function saveRun(directory: string, runId: string, values: Array<Record<string, JsonValue>>, name = "example", suffix = "") {
  const folder = join(directory, "jobs", name);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const path = join(folder, `${runId}.jsonl`);
  await writeFile(path, values.map(value => stringifyJson(fixtureWire(value)) + "\n").join("") + suffix, { mode: 0o600 });
  return path;
}
/** Native service fact builder; rawRecords/saveRun encode it to the current wire envelope. */
export function auditEntry<const Kind extends string>(type: Kind, record: unknown): Record<string, JsonValue> & { type: Kind } {
  const captured = copyJson(record);
  if (!captured || typeof captured !== "object" || Array.isArray(captured)) return { type, data: captured };
  const { callId, ...data } = captured;
  if (callId === undefined) return { type, data };
  return { type, callId, data };
}
export function llmAudit(record: LlmRequestRecord | LlmResponseRecord, stage: "request" | "response"): Record<string, JsonValue> {
  const captured = copyJson(record); assert.ok(captured && typeof captured === "object" && !Array.isArray(captured));
  const { callId, ...data } = captured; assert.equal(typeof callId, "string");
  return { type: `llm.${stage}`, callId, data };
}
export function audits(callId: string, tokenUsage?: LlmTokenUsage, operation: "generate" | "search" = "generate", webSearchUsage?: LlmWebSearchUsage) {
  const before = { callId, operation, timeoutMs: 120000, parameters: {}, request: operation === "generate" ? request : { query: "synthetic", outputSchema: {} } } as LlmRequestRecord;
  const after = { callId, operation, response: { status: "completed", output: { ok: true }, ...(operation === "search" ? { sources: [] } : {}) },
    metadata: { elapsedMs: 10, ...(tokenUsage ? { tokenUsage } : {}), ...(webSearchUsage ? { webSearchUsage } : {}) } } as LlmResponseRecord;
  return { before, after };
}
export function fakeFactory(state: { factories: number; sends: number; hooks?: LlmClientOptions }, tokenUsage?: LlmTokenUsage, webSearchUsage?: LlmWebSearchUsage): (options?: LlmClientOptions) => LlmClient {
  let sequence = 0;
  return options => {
    state.factories++; state.hooks = options;
    const call = async (operation: "generate" | "search", input: LlmGenerateRequest | LlmSearchRequest) => {
      const { before, after } = audits(`call-${++sequence}`, tokenUsage, operation, operation === "search" ? webSearchUsage : undefined);
      before.request = input;
      await options?.audit?.({ event: "llm.request", payload: before });
      state.sends++;
      await options?.audit?.({ event: "llm.response", payload: after });
      return { status: "completed" as const, output: { ok: true }, sources: [] };
    };
    return withFakeLifecycle({ generate: input => call("generate", input), search: input => call("search", input), } satisfies Pick<import("./fixtures/llm.ts").LlmClient, "generate" | "search">);
  };
}
export const isRawJobPath = (path: unknown): boolean => /(?<!\/results)\/jobs\//.test(String(path));
export const isRawConversationPath = (path: unknown): boolean => /(?<!\/results)\/conversations\//.test(String(path));
