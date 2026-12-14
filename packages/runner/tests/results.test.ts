/** Saved result validation and common statistics need neither source history nor business services. */
import assert from "node:assert/strict";
import test from "node:test";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { Check } from "typebox/value";
import { checkRunResult, runResultSchema } from "./result-check.ts";
import { checkJobRunResult, checkJobSummary, jobSummarySchema, type JobRunResult } from "../job/result-schema.ts";
import { checkConversationRunResult, checkConversationInfo, checkConversationSummary, conversationInfoSchema } from "../conversation/results.ts";
import { checkFixtureRecord as checkRunRecord } from "./record-check.ts";
import { fingerprint, stringifyJson } from "../json.ts";
import { copyJson } from "../value.ts";

const at = "2026-01-01T00:00:00.000Z";
const counter = (value = 0) => ({ totals: { value } });
function assertSignedCounter(value: unknown) {
  assert.deepEqual(structuredClone(value), counter(-0));
}
const job = (): JobRunResult => ({ type: "run.result", logCounts: { info: 0, warning: 0, error: 0 }, jobId: "example", runId: "r1", status: "completed", startedAt: at, endedAt: at, summary: { counter: counter() } });
const conversation = () => ({ type: "run.result", conversationId: "c1", turnSequence: 3, status: "completed", startedAt: at, endedAt: at,
  summary: { counter: counter(), lookup: { matches: [] } } });
const failedConversation = () => ({ ...conversation(), status: "failed", errorCode: "INTERRUPTED", errorMessage: "The turn was interrupted." });
const stoppedConversation = () => ({ ...conversation(), status: "stopped" });
const ajv = new Ajv({ strict: true, allErrors: true }); addFormats(ajv);
const validate = ajv.compile(JSON.parse(JSON.stringify(runResultSchema)));
function structural(value: unknown, expected: boolean): void {
  assert.equal(validate(value), expected, JSON.stringify(validate.errors));
  assert.equal(Check(runResultSchema, value), expected);
  assert.equal(checkRunResult(value), expected);
}

test("all five result branches are complete, closed and owner-specific across validators", () => {
  for (const value of [job(), { ...job(), status: "failed", errorCode: "JOB_FAILED", errorMessage: "The job failed." },
    conversation(), failedConversation(), stoppedConversation()]) {
    structural(value, true);
    assert.equal(checkJobRunResult(value), "jobId" in value); assert.equal(checkConversationRunResult(value), "conversationId" in value);
    for (const key of Object.keys(value)) { const missing = { ...value }; Reflect.deleteProperty(missing, key); structural(missing, false); }
    structural({ ...value, extra: true }, false);
    structural({ ...value, status: "finished" }, false);
    structural({ ...value, ["jobId" in value ? "conversationId" : "runId"]: "other" }, false);
  }
  structural({ ...job(), status: "stopped" }, false);
  structural({ ...job(), status: "failed", errorCode: "MODEL_FAILED", errorMessage: "failed" }, false);
  structural({ ...failedConversation(), errorCode: "JOB_FAILED" }, false);
  structural({ ...conversation(), attention: false }, false);
  structural({ ...conversation(), turnSequence: 0 }, false);
  for (const legacy of [{ outcome: "completed" }, { inputSequence: 3 }, { failure: { code: "INTERRUPTED", message: "The turn was interrupted." } }]) {
    structural({ ...conversation(), ...legacy }, false);
  }
  structural({ ...job(), failure: { code: "JOB_FAILED", message: "failed" } }, false);
});

test("saved results preserve canonical UTC and safe statistics without chronological assumptions", () => {
  structural({ ...job(), startedAt: "2026-01-02T00:00:00.000Z", endedAt: at }, true);
  for (const date of ["2026-02-30T00:00:00.000Z", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00.000+00:00"]) {
    assert(!checkRunResult({ ...job(), startedAt: date })); assert(!checkRunResult({ ...job(), endedAt: date }));
  }
  for (const field of ["jobId", "runId"]) for (const badIdentity of ["", "../escape", "x\n", "x".repeat(129)]) assert(!checkRunResult({ ...job(), [field]: badIdentity }));
  for (const badIdentity of ["", "../escape", "x\n"]) assert(!checkRunResult({ ...conversation(), conversationId: badIdentity }));
  const sample = { ...conversation(), summary: {
    counter: counter(2), lookup: { matches: ["α", "β"], incomplete: 1 },
  } };
  structural(sample, true);
  for (const summary of [{}, { arbitrary: null, scalar: 7 }, { counter: counter(-3) }]) {
    structural({ ...sample, summary }, true);
  }
  for (const summary of [null, [], 0, { count: Infinity }, { count: undefined }, { large: "x".repeat(1_000_000) }]) {
    assert(!checkRunResult({ ...sample, summary }));
  }
  const before = structuredClone(sample); assert(checkRunResult(sample)); assert.deepEqual(sample, before);
});

test("result-file info is distinct from raw info and summaries validate empty and populated owners", () => {
  const info = { type: "conversation.info", conversationId: "c1", createdAt: at, updatedAt: at };
  assert(ajv.compile(JSON.parse(JSON.stringify(conversationInfoSchema)))(info)); assert(checkConversationInfo(info)); assert(!checkRunResult(info)); assert(!checkRunRecord(info));
  assert(!checkConversationInfo({ ...info, updatedAt: "2026-01-02T00:00:00.000Z" }));
  assert(!checkConversationInfo({ ...info, sequence: 1 }));
  const empty = { jobId: "example", runCount: 0, latestResult: null, updatedAt: null };
  assert(checkJobSummary(empty)); assert(!checkJobSummary({ ...empty, latestResult: job() }));
  assert(!checkJobSummary({ ...empty, writeStats: { commits: 1 } }));
  assert(checkJobSummary({ ...empty, runCount: 1, latestResult: job(), updatedAt: at }));
  assert(!checkJobSummary({ ...empty, runCount: 1, latestResult: { ...job(), jobId: "other" }, updatedAt: at }));
  const zero = { conversationId: "c1", createdAt: at, updatedAt: at, runCount: 0, latestResult: null, results: [] };
  assert(checkConversationSummary(zero)); assert(!checkConversationSummary({ ...zero, completedTurnCount: 0 }));
  assert(!checkConversationSummary({ ...zero, updatedAt: "2025-01-01T00:00:00.000Z" }));
  assert(!checkConversationSummary({ ...zero, totals: { count: 1 } }));
  const latestResult = { ...conversation(), turnSequence: 5, endedAt: "2025-01-01T00:00:00.000Z" };
  const populated = { ...zero, runCount: 2, updatedAt: latestResult.endedAt, latestResult, results: [conversation(), latestResult] };
  assert(checkConversationSummary(populated));
  assert(!checkConversationSummary({ ...populated, runCount: 1 }));
  assert(!checkConversationSummary({ ...populated, latestResult: conversation() }));
});

test("JobSummary keeps null semantics and accepts Job results while rejecting every Conversation outcome", () => {
  const empty = { jobId: "example", runCount: 0, latestResult: null, updatedAt: null };
  assert(Check(jobSummarySchema, empty)); assert(checkJobSummary(empty));
  assert(!checkJobSummary({ ...empty, runCount: 1, updatedAt: at }));
  for (const latestResult of [job(), { ...job(), status: "failed", errorCode: "JOB_FAILED", errorMessage: "The job failed." }]) {
    const summary = { ...empty, runCount: 1, latestResult, updatedAt: at }, before = structuredClone(summary);
    assert(Check(jobSummarySchema, summary)); assert(checkJobSummary(summary));
    assert.deepEqual(summary, before);
    assert.equal(summary.latestResult.jobId, summary.jobId);
  }
  for (const latestResult of [conversation(), failedConversation(), stoppedConversation()]) {
    assert(checkRunResult(latestResult));
    const summary = { ...empty, runCount: 1, latestResult, updatedAt: at };
    assert(!Check(jobSummarySchema, summary)); assert(!checkJobSummary(summary));
  }
});

test("unknown result validation does not invoke getter/proxy/toJSON and safe copies preserve signed zero", () => {
  let calls = 0;
  const getter = Object.defineProperty({}, "type", { enumerable: true, get() { calls++; return "run.result"; } });
  const proxy = new Proxy({}, { ownKeys() { calls++; throw new Error("trap"); }, getPrototypeOf() { calls++; throw new Error("trap"); } });
  for (const input of [getter, proxy, { ...job(), toJSON() { calls++; } }]) {
    assert(!checkRunResult(input)); assert(!checkConversationInfo(input)); assert(!checkJobSummary(input)); assert(!checkConversationSummary(input));
  }
  assert.equal(calls, 0);
  const row = conversation();
  const captured = copyJson({ ...row, summary: { ...row.summary, counter: counter(-0) } });
  assert(checkConversationRunResult(captured)); assertSignedCounter(captured.summary.counter);
  assert.notEqual(fingerprint(-0), fingerprint(0));
});

test("Node 24 JSONL serialization preserves nested signed zero and uses the same byte budget", () => {
  const input = copyJson({ zero: -0, positive: 0, string: "-0", array: [-0, { negative: -0 }], unicode: "中文" });
  const encoded = stringifyJson(input), decoded = JSON.parse(encoded);
  assert(Object.is(decoded.zero, -0)); assert(Object.is(decoded.positive, 0));
  assert(Object.is(decoded.array[0], -0)); assert(Object.is(decoded.array[1].negative, -0));
  assert.equal(decoded.string, "-0"); assert.equal(decoded.unicode, "中文");
  assert.equal(Buffer.byteLength(encoded), Buffer.byteLength(JSON.stringify(input)) + 3);
  assert.equal(stringifyJson(-0), "-0"); assert.equal(stringifyJson(null), "null");
  const rowResult = conversation();
  const result = copyJson({ ...rowResult, summary: { ...rowResult.summary, counter: counter(-0) } });
  const persisted = JSON.parse(stringifyJson(result)); assert(checkConversationRunResult(persisted)); assertSignedCounter(persisted.summary.counter);
  const raw = copyJson({ runId: "r1", sequence: 2, at, type: "job.log", level: "info", event: "signed zero", payload: { amount: -0 } });
  const row = JSON.parse(stringifyJson(raw)); assert(checkRunRecord(row)); assert((row.type === "job.log" && row.level === "info"));
  assert(row.payload && typeof row.payload === "object" && !Array.isArray(row.payload)); assert(Object.is(row.payload.amount, -0));
});
