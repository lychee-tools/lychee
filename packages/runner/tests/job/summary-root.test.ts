/** Persisted Job summaries require an open object root; individual Service values remain arbitrary JSON. */
import assert from "node:assert/strict";
import test from "node:test";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { Compile } from "typebox/compile";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createJobRunner, RunnerError, type JobRunSummary, type JobRunner } from "../../index.ts";
import type { JsonValue } from "@lychee-tools/contract";
import { checkJobRunResult, checkJobSummary, jobRunResultSchema, jobSummarySchema } from "../../job/result-schema.ts";
import { stringifyJson } from "../../json.ts";
import { summaryLimits } from "../../result-summary.ts";
import { temporaryHistory } from "../fixtures/temporary-history.ts";

const ajv = new Ajv({ strict: true, ownProperties: true }); addFormats(ajv);
const schemas = [jobRunResultSchema, jobSummarySchema].map(schema => ({
  native: Compile(schema), independent: ajv.compile(JSON.parse(JSON.stringify(schema))),
}));
const at = "2026-01-01T00:00:00.000Z";
function result(summary: unknown) { return { type: "run.result", logCounts: { info: 0, warning: 0, error: 0 }, jobId: "summary-root", runId: "synthetic", status: "completed", startedAt: at, endedAt: at, summary }; }
function overview(row: ReturnType<typeof result>) { return { jobId: row.jobId, runCount: 1, latestResult: row, updatedAt: row.endedAt }; }
function validators(summary: unknown, expected: boolean): void {
  const row = result(summary), job = overview(row);
  for (const [index, value] of [row, job].entries()) {
    assert.equal(schemas[index].native.Check(value), expected, `TypeBox schema ${index}`);
    assert.equal(schemas[index].independent(value), expected, `independent schema ${index}`);
  }
  assert.equal(checkJobRunResult(row), expected); assert.equal(checkJobSummary(job), expected);
}
const invalidRoots: JsonValue[] = [null, false, true, 0, -0, 123, "", "not-a-mapping", [], [{}], [null, 1]];
for (const [index, value] of invalidRoots.entries()) test(`schema and safe checks reject non-mapping Job summary root ${index}`, () => validators(value, false));

// Deliberately cover own special keys, empty names, controls, line separators and regexp metacharacters.
const names = ["", "__proto__", "constructor", "type", "summary", "normal", "service.with:punctuation/[]^$.*+?\\", "\n", "\u0000", "\u2028\u2029", "服务😀"];
const values: JsonValue[] = [null, false, 3.5, -0, "", [null, false, -0, { type: "business" }], JSON.parse('{"__proto__":{"safe":true},"constructor":{"type":"kept"},"summary":{"value":0}}')];
const openMapping: JobRunSummary = Object.fromEntries(names.map((name, index) => [name, values[index % values.length]]));
for (const summary of [{}, { service: null }, { service: false }, { service: 123 }, { service: "value" }, { service: [] }, openMapping]) {
  test(`open mapping and unrestricted Service values pass independent schemas: ${stringifyJson(summary)}`, () => validators(summary, true));
}

test("public get/list reject a non-mapping root without source reads, statistics or repair", async t => {
  const f = await temporaryHistory(t); let factories = 0, reductions = 0, executions = 0;
  const runner = createJobRunner({ recordDirectory: f.directory, services: { custom: { description: "Synthetic scoped test service.", audits: {},
    clientFactory: async () => { factories++; return { async [Symbol.asyncDispose]() {} }; },
    summarizeAudit: async () => { reductions++; return null; },
  } } });
  const history: Pick<JobRunner, "getRunResult" | "listRunResults" | "listJobs"> = runner;
  const run = await runner.run({ jobId: "summary-root", async execute() { executions++; } });
  const rawPath = join(f.directory, "jobs", "summary-root", `${run.runId}.jsonl`), source = await readFile(rawPath);
  const path = join(f.directory, "results", "jobs", "summary-root.jsonl");
  const invalid = (cause: unknown) => RunnerError.is(cause) && cause.code === "INVALID_DATA";
  // Result queries require safe source metadata but must neither open nor validate its body.
  await writeFile(rawPath, "INTENTIONALLY_NOT_JSON\n");
  for (const summary of invalidRoots) {
    const bytes = stringifyJson({ ...run, summary }) + "\n"; await writeFile(path, bytes);
    await assert.rejects(runner.getRunResult(run.runId), invalid);
    await assert.rejects(runner.listRunResults(), invalid);
    await assert.rejects(runner.listJobs(), invalid);
    assert.equal(await readFile(path, "utf8"), bytes);
  }
  for (const summary of [{}, { service: null }, openMapping]) {
    await writeFile(path, stringifyJson({ ...run, summary }) + "\n");
    const saved = await history.getRunResult(run.runId); assert(saved);
    assert.deepEqual(saved.summary, summary); assert.deepEqual(await runner.listRunResults(), [saved]);
    assert.deepEqual((await runner.listJobs())[0].latestResult, saved);
    if (Object.hasOwn(summary, "type")) {
      assert.equal(Object.is(saved.summary.type, -0), true);
      assert.equal(Object.getPrototypeOf(saved.summary), Object.prototype);
      saved.summary.type = "mutated local copy";
      assert.equal(Object.is((await history.getRunResult(run.runId))!.summary.type, -0), true);
    }
  }
  assert.deepEqual([factories, reductions, executions], [1, 1, 1]);
  await writeFile(rawPath, source);
  await writeFile(path, JSON.stringify({ ...run, summary: null }) + "\n");
  await assert.rejects(runner.run({ jobId: "summary-root", async execute() { assert.fail("invalid saved roots cannot admit new business"); } }),
    cause => RunnerError.is(cause) && cause.code === "INVALID_DATA" && cause.jobStarted === false);
  assert.deepEqual([factories, reductions, executions], [1, 1, 1]);
  await runner.rebuildJobResults();
  assert.deepEqual(await runner.getRunResult(run.runId), run); assert.deepEqual(await readFile(rawPath), source);
  assert.deepEqual([factories, reductions, executions], [1, 2, 1]);
});

test("root tightening preserves JSON safety and the total mapping budget", () => {
  let calls = 0;
  const getter = Object.defineProperty({}, "value", { enumerable: true, get() { calls++; return 0; } });
  const proxy = new Proxy({}, { ownKeys() { calls++; return []; } });
  for (const value of [getter, proxy, new Date(), { service: undefined }, { service: { fn() {} } },
    { service: "x".repeat(summaryLimits.bytes) }, { service: Array(summaryLimits.nodes).fill(0) },
    { service: Array.from({ length: summaryLimits.depth }).reduce<JsonValue>(value => [value], 0) }]) {
    const row = result(value); assert.equal(checkJobRunResult(row), false); assert.equal(checkJobSummary(overview(row)), false);
  }
  assert.equal(calls, 0);
  assert.equal(checkJobRunResult(result(Object.assign(Object.create(null), { service: null }))), true);
});
