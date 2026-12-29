import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createJobRunner } from "@lychee-tools/runner";
import { createClockService } from "@lychee-tools/service-clock";
import { createFileSystemService } from "@lychee-tools/service-file-system";
import { createPdfService } from "@lychee-tools/service-pdf";
import { prepareDemo } from "./prepare-demo.ts";
import { tidyInbox } from "./tidy-inbox.ts";

const recordDirectory = process.argv[2];
assert.ok(recordDirectory && isAbsolute(recordDirectory), "Pass an absolute record directory");

async function runDemo(dataDirectory: string, recordDirectory: string, occupiedDestination: boolean) {
  await prepareDemo(dataDirectory, { occupiedDestination });
  const runner = createJobRunner({
    recordDirectory,
    services: {
      // Date the archive for a Los Angeles office, regardless of the server's zone.
      clock: createClockService({ timeZone: "America/Los_Angeles" }),
      files: createFileSystemService(dataDirectory),
      pdf: createPdfService(dataDirectory),
    },
  });
  const result = await runner.run(tidyInbox);
  const records = runner.subscribeRecords({ runId: result.runId, signal: AbortSignal.timeout(10_000) });
  const expectedStatus = occupiedDestination ? "failed" : "completed";
  if (result.status !== expectedStatus || (occupiedDestination && result.errorCode !== "JOB_FAILED")) {
    const expected = occupiedDestination ? "failed (JOB_FAILED)" : "completed";
    const diagnostics = [
      `${result.jobId}: expected ${expected}; got status=${result.status}, ` +
      `errorCode=${result.errorCode ?? "(none)"}, errorMessage=${result.errorMessage ?? "(none)"}`,
    ];
    try {
      for await (const record of records) {
        if (record.type === "job.log" && record.level !== "info") {
          diagnostics.push(`${record.level}: ${record.event} ${JSON.stringify(record.payload ?? {})}`);
        }
        if (record.type === "service.audit" &&
            ((record.service === "files" && record.event === "file-system.response") ||
             (record.service === "pdf" && record.event === "pdf.response")) &&
            record.payload.status === "failed") {
          diagnostics.push(`${record.service}.${record.payload.operation}: ${record.payload.code}`);
        }
      }
    } catch (error) {
      diagnostics.push(`Could not read run records: ${error}`);
    }
    assert.fail(diagnostics.join("\n"));
  }

  assert.deepEqual(result.summary, {
    files: { created: occupiedDestination ? 2 : 4, moved: occupiedDestination ? 0 : 2, trashed: 0, uncertain: 0 },
    pdf: { created: occupiedDestination ? 0 : 2, uncertain: 0 },
  });

  const created: string[] = [];
  const published: string[] = [];
  let splitError: string | undefined;
  let archiveDate: string | undefined;
  for await (const record of records) {
    // Use the Job's recorded date rather than sampling the clock again.
    if (record.type === "job.log" && record.event === "Archive prepared") {
      const date = record.payload?.localDate;
      if (typeof date === "string") archiveDate = date;
    }
    if (record.type !== "service.audit") continue;
    assert.notEqual(record.service, "clock", "Clock contributes decision evidence through the archive date, not Service audits");
    // In the raw JSONL these are service.audit responses with payload.effects.
    if (record.service === "files" && record.event === "file-system.response" &&
        record.payload.operation === "createDirectory") {
      created.push(...record.payload.effects?.created ?? []);
    }
    if (record.service === "pdf" && record.event === "pdf.response" && record.payload.operation === "split") {
      published.push(...(record.payload.effects?.created ?? []).map(output => output.path));
      if (record.payload.status === "failed") splitError = record.payload.code;
    }
  }

  assert.ok(archiveDate && /^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}$/.test(archiveDate), "Expected the Job's archive date");
  const archiveDirectory = `archive/${archiveDate}`;
  assert.ok(created.includes(archiveDirectory), `Expected write evidence for ${archiveDirectory}`);
  if (occupiedDestination) {
    assert.equal(splitError, "ALREADY_EXISTS");
    assert.deepEqual(published, []);
    assert.ok((await readdir(join(dataDirectory, "inbox"))).includes("report.pdf"));
    console.log("Occupied split destination:", result.status, result.errorCode, splitError);
  } else {
    assert.ok(created.includes("split/report.pdf"));
    assert.deepEqual(published, ["split/report.pdf/first.pdf", "split/report.pdf/remaining.pdf"]);
    assert.deepEqual((await readdir(join(dataDirectory, archiveDirectory))).sort(), ["report.pdf", "ticket.pdf"]);
    console.log("PDF inbox:", result.status, { archiveDirectory, summary: result.summary, created, published });
  }
}

const scratch = await mkdtemp(join(tmpdir(), "lychee-pdf-inbox-"));
try {
  await runDemo(join(scratch, "clean"), recordDirectory, false);
  await runDemo(join(scratch, "occupied"), recordDirectory, true);
} finally {
  await rm(scratch, { recursive: true, force: true });
}
