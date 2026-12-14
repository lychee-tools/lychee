import { jobResult } from "./assertions.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { FactsAccumulator } from "../../facts.ts";
import { checkFixtureRecord as checkRunRecord } from "../record-check.ts";
import { copyJson } from "../../value.ts";
import { error } from "../../errors.ts";
import { code, fixture, rawRecords, saveRun } from "../fixtures.ts";

const request = { runId: "rfixture", sequence: 1, at: "2026-01-01T00:00:00Z", type: "service.audit" as const,
  service: "messageBuffer", event: "message.request", payload: { callId: "same-id", message: "retired.topic" } };
const response = { ...request, event: "message.response", payload: { ...request.payload, outcome: "buffered" } };
function observe(facts: FactsAccumulator, input: unknown) {
  let value: unknown;
  try { value = copyJson(input, "INVALID_DATA", "facts"); } catch (cause) { throw error("INVALID_DATA", "facts", cause); }
  if (!checkRunRecord(value) || value.type !== "service.audit") throw error("INVALID_DATA", "facts");
  facts.observe(value);
}

test("message facts include incomplete and buffered operations, independent of usage, and deduplicate identical stages", () => {
  for (const entries of [[request], [response], [request, response], [request, request, response, response]]) {
    const facts = new FactsAccumulator(); entries.forEach(entry => observe(facts, entry));
  }
});

test("message facts reject malformed records and duplicate conflicts, not stage order or cross-stage content", () => {
  assert.throws(() => observe(new FactsAccumulator(), { ...request, service: null }), code("INVALID_DATA"));
  observe(new FactsAccumulator(), { ...response, payload: { ...response.payload, message: "archived", outcome: "unrecognized" } });
  const facts = new FactsAccumulator(); observe(facts, response); observe(facts, { ...request, payload: { ...request.payload, message: "other" } });
  assert.throws(() => observe(facts, request), code("INVALID_DATA"));
});

test("history and rebuilt summaries accept message records and failure codes with an empty current bus", async t => {
  const f = await fixture(t);
  for (const [i, entries] of [[request], [response], [request, response], []].entries()) {
    const runId = `message-${i}`, raw = rawRecords(runId);
    entries.forEach(entry => raw.push(entry));
    raw.push(i === 3 ? { type: "job.end", status: "failed", errorCode: "JOB_FAILED", errorMessage: "The job failed." }
      : { type: "job.end", status: "completed" });
    await saveRun(f.directory, runId, raw.result);
    await f.runner.rebuildJobResults();
    const run = (jobResult(await f.runner.getRunResult(runId)))!;
    assert.equal(run.status, i === 3 ? "failed" : "completed"); assert.equal(run.summary.llm.tokenUsage.requests, 0); assert.equal(run.summary.llm.webSearchUsage.searchCalls, 0);
    const replay = await Array.fromAsync(f.runner.subscribeRecords({ runId: runId, signal: new AbortController().signal }));
    assert.deepEqual(replay, raw.result);
    await f.runner.rebuildJobResults();
    assert.deepEqual(jobResult(await f.runner.getRunResult(runId)), run);
  }
  const raw = rawRecords("bad-message"); raw.push(request);
  raw.push({ ...response, payload: { ...response.payload, outcome: "delivered" } });
  await saveRun(f.directory, "bad-message", raw.result);
  const prefix = [], controller = new AbortController();
  try {
    for await (const row of f.runner.subscribeRecords({ runId: "bad-message", signal: controller.signal })) {
      prefix.push(row); if (prefix.length === raw.result.length) break;
    }
  } finally { controller.abort(); }
  assert.equal(prefix.length, 3);
  assert.deepEqual(prefix, raw.result);
});
