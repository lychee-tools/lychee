import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createJobRunner } from "@lychee-tools/runner";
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
    services: { files: createFileSystemService(dataDirectory), pdf: createPdfService(dataDirectory) },
  });
  const result = await runner.run(tidyInbox);
  assert.deepEqual(Object.keys(result.summary), [], "Neither Service defines a summary reducer");

  const created: string[] = [];
  const published: string[] = [];
  let splitError: string | undefined;
  for await (const record of runner.subscribeRecords({ runId: result.runId, signal: AbortSignal.timeout(10_000) })) {
    if (record.type !== "service.audit") continue;
    // In the raw JSONL these are service.audit responses with payload.writeOutcome.
    if (record.service === "files" && record.event === "file-system.response" &&
        record.payload.operation === "createDirectory") {
      created.push(...record.payload.writeOutcome?.created ?? []);
    }
    if (record.service === "pdf" && record.event === "pdf.response" && record.payload.operation === "split") {
      published.push(...(record.payload.writeOutcome?.published ?? []).map(output => output.path));
      if (record.payload.status === "failed") splitError = record.payload.code;
    }
  }

  assert.ok(created.includes("archive"));
  if (occupiedDestination) {
    assert.equal(splitError, "ALREADY_EXISTS");
    assert.equal(result.status, "failed");
    assert.equal(result.errorCode, "JOB_FAILED");
    assert.deepEqual(published, []);
    assert.ok((await readdir(join(dataDirectory, "inbox"))).includes("report.pdf"));
    console.log("Occupied split destination:", result.status, result.errorCode, splitError);
  } else {
    assert.equal(result.status, "completed", result.errorMessage);
    assert.ok(created.includes("split/report.pdf"));
    assert.deepEqual(published, ["split/report.pdf/first.pdf", "split/report.pdf/remaining.pdf"]);
    assert.deepEqual((await readdir(join(dataDirectory, "archive"))).sort(), ["report.pdf", "ticket.pdf"]);
    console.log("PDF inbox:", result.status, { summary: result.summary, created, published });
  }
}

const scratch = await mkdtemp(join(tmpdir(), "lychee-pdf-inbox-"));
try {
  await runDemo(join(scratch, "clean"), recordDirectory, false);
  await runDemo(join(scratch, "occupied"), recordDirectory, true);
} finally {
  await rm(scratch, { recursive: true, force: true });
}
