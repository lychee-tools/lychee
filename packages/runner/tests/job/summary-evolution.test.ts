import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createService, type AuditEntryOf } from "@lychee-tools/contract";
import { createJobRunner, rebuildJobResults } from "../../index.ts";

const sample = {
  description: "Observed a sample, with a duration in milliseconds when measured.",
  payloadSchema: {
    type: "object", properties: { units: { type: "integer" } }, required: ["units"], additionalProperties: false,
  },
} as const;
const legacyAudits = { sample } as const;
const currentAudits = { sample: { ...sample, payloadSchema: {
  ...sample.payloadSchema, properties: { ...sample.payloadSchema.properties, elapsedMs: { type: "integer", minimum: 0 } },
} } } as const;

async function summarizeCurrent(entries: AsyncIterable<AuditEntryOf<typeof currentAudits>>): Promise<Record<string, number>> {
  let units = 0, measured = 0, elapsedMs = 0;
  for await (const { payload } of entries) {
    units += payload.units;
    if (payload.elapsedMs !== undefined) {
      measured++;
      elapsedMs += payload.elapsedMs;
    }
  }
  return measured === 0 ? { units, measured } : { units, measured, elapsedMs };
}

test("Job rebuild applies additive audit evolution per run and registered source without replay", async t => {
  const recordDirectory = await mkdtemp(join(tmpdir(), "runner-job-evolution-"));
  t.after(() => rm(recordDirectory, { recursive: true, force: true }));
  let clientCreations = 0, executions = 0;
  const legacy = createService({
    description: "Fixture meter before recording durations.", audits: legacyAudits,
    async clientFactory(audit) {
      clientCreations++;
      return { record: (units: number) => audit({ event: "sample", payload: { units } }) };
    },
    async summarizeAudit(entries) {
      let units = 0;
      for await (const entry of entries) units += entry.payload.units;
      return { units };
    },
  });
  const current = createService({
    description: "Fixture meter with optional durations.", audits: currentAudits,
    async clientFactory(audit) {
      clientCreations++;
      return { record: (units: number, elapsedMs?: number) => audit({ event: "sample", payload: elapsedMs === undefined ? { units } : { units, elapsedMs } }) };
    },
    summarizeAudit: summarizeCurrent,
  });
  const { description, audits, clientFactory } = legacy;
  const evidenceOnly = { description, audits, clientFactory };
  const jobId = "samples";
  const oldRunner = createJobRunner({ recordDirectory, services: { primary: legacy, secondary: legacy, empty: legacy, evidenceOnly } });
  const old = await oldRunner.run({ jobId, async execute({ primary, secondary, evidenceOnly }) {
    executions++;
    await primary.record(3);
    await secondary.record(20);
    await evidenceOnly.record(100);
  } });
  const currentRunner = createJobRunner({ recordDirectory, services: { primary: current, secondary: current, empty: current, evidenceOnly } });
  const recent = await currentRunner.run({ jobId, async execute({ primary, secondary }) {
    executions++;
    await primary.record(7, 0); // An observed zero, unlike an absent duration.
    await primary.record(2);
    await secondary.record(9, 12);
  } });
  assert.equal(old.status, "completed");
  assert.equal(recent.status, "completed");
  assert.deepEqual(old.summary, { primary: { units: 3 }, secondary: { units: 20 }, empty: { units: 0 } });
  assert.deepEqual(recent.summary, {
    primary: { units: 9, measured: 1, elapsedMs: 0 }, secondary: { units: 9, measured: 1, elapsedMs: 12 }, empty: { units: 0, measured: 0 },
  });

  const rawPaths = [old, recent].map(run => join(recordDirectory, "jobs", jobId, `${run.runId}.jsonl`));
  const resultPath = join(recordDirectory, "results", "jobs", `${jobId}.jsonl`);
  const readRaw = () => Promise.all(rawPaths.map(path => readFile(path)));
  const originals = await readRaw(), published = await readFile(resultPath);
  const readResults = () => Promise.all([old, recent].map(run => currentRunner.getRunResult(run.runId)));
  assert.deepEqual(await readResults(), [old, recent]); // Changing the registry alone does not update published results.

  const withoutEvidence = { primary: current, secondary: current, empty: current };
  for (const services of [withoutEvidence, { ...withoutEvidence, primary: legacy, evidenceOnly }]) {
    await assert.rejects(rebuildJobResults({ recordDirectory, services }, { jobId }), { code: "INVALID_DATA" });
    assert.deepEqual(await readRaw(), originals);
    assert.deepEqual(await readFile(resultPath), published);
    assert.deepEqual(await readResults(), [old, recent]);
  }

  const services = { ...withoutEvidence, evidenceOnly: { audits: evidenceOnly.audits } };
  await rebuildJobResults({ recordDirectory, services }, { jobId });
  const expected = [{ ...old, summary: {
    primary: { units: 3, measured: 0 }, secondary: { units: 20, measured: 0 }, empty: { units: 0, measured: 0 },
  } }, recent];
  assert.deepEqual(await readResults(), expected);
  const rebuilt = await readFile(resultPath);
  assert.notDeepEqual(rebuilt, published);
  assert.deepEqual(await readRaw(), originals);
  await currentRunner.rebuildJobResults({ jobId });
  assert.deepEqual(await readResults(), expected);
  assert.deepEqual(await readFile(resultPath), rebuilt);
  assert.deepEqual(await readRaw(), originals);
  assert.equal(executions, 2);
  assert.equal(clientCreations, 8);
});
