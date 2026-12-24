import assert from "node:assert/strict";
import test from "node:test";
import { tmpdir } from "node:os";
import type { AuditEntry } from "@lychee-tools/contract";
import { createPdfService, summarizePdfAudit, type PdfAuditEntry, type PdfAuditSummary } from "@lychee-tools/service-pdf";
import { compileAuditSchemas } from "./audit-schema.ts";

const ctime = "2026-01-01T00:00:00.000000000Z";
const source = { path: "source.pdf", ctime };
const parts = [{ destination: "one.pdf", pages: "1" }, { destination: "two.pdf", pages: "2" }];

async function* stream(...entries: AuditEntry[]) {
  for (const entry of entries) {
    Object.freeze(entry.payload);
    yield Object.freeze(entry);
  }
}

function request(payload: Extract<PdfAuditEntry, { event: "pdf.request" }>["payload"]): PdfAuditEntry {
  return { event: "pdf.request", payload };
}

function response(payload: Extract<PdfAuditEntry, { event: "pdf.response" }>["payload"]): PdfAuditEntry {
  return { event: "pdf.response", payload };
}

test("PDF audit summary has all counts even with no entries", async () => {
  const expected: PdfAuditSummary = { created: 0, uncertain: 0 };
  assert.deepEqual(await summarizePdfAudit(stream()), expected);
});

test("PDF audit summary counts frozen write effects and unmatched destinations in one pass", async () => {
  const records: AuditEntry[] = [
    { event: "pdf.response", payload: {
      callId: "partial", operation: "split", status: "failed", code: "IO_FAILED",
      effects: Object.freeze({
        created: Object.freeze([Object.freeze({ path: "one.pdf", ctime })]),
        uncertain: Object.freeze(["two.pdf"]),
      }),
    } },
    request({ callId: "partial", operation: "split", request: { source, parts } }),
    request({ callId: "skipped", operation: "extract", request: { source, destination: "out.pdf", pages: "1" } }),
    response({ callId: "skipped", operation: "extract", status: "failed", code: "ALREADY_EXISTS", effects: { created: [], uncertain: [] } }),
    response({ callId: "merge", operation: "merge", status: "completed", effects: { created: [{ path: "merged.pdf", ctime }], uncertain: [] } }),
    request({ callId: "missing-split", operation: "split", request: { source, parts: [...parts, { destination: "three.pdf", pages: "3" }] } }),
    request({ callId: "missing-extract", operation: "extract", request: { source, destination: "out.pdf", pages: "1" } }),
    request({ callId: "missing-merge", operation: "merge", request: { sources: [source, { path: "other.pdf", ctime }], destination: "combined.pdf" } }),
    request({ callId: "read", operation: "read", request: { path: source.path } }),
    response({ callId: "count", operation: "countPages", status: "failed", code: "IO_FAILED" }),
  ];
  const service = createPdfService(tmpdir());
  assert.ok(records.every(compileAuditSchemas(service.audits)));
  const result = await service.summarizeAudit(stream(...records, { event: "pdf.other" }));
  assert.deepEqual(result, { created: 2, uncertain: 6 });
});

test("PDF audit summary counts replayed responses once per call", async () => {
  const effects = { created: [{ path: "out.pdf", ctime }], uncertain: [] };
  const extract = response({ callId: "extract", operation: "extract", status: "completed", effects });
  const partial = response({
    callId: "partial", operation: "split", status: "failed", code: "IO_FAILED",
    effects: { created: [{ path: "one.pdf", ctime }], uncertain: ["two.pdf"] },
  });
  const missing = request({ callId: "missing", operation: "split", request: { source, parts } });
  const records = [
    extract, partial, missing,
    request({ callId: "extract", operation: "extract", request: { source, destination: "out.pdf", pages: "1" } }),
    ...[extract, partial, missing].map(entry => structuredClone(entry)),
    response({ callId: "another-extract", operation: "extract", status: "completed", effects }),
  ];
  assert.ok(records.every(compileAuditSchemas(createPdfService(tmpdir()).audits)));
  assert.deepEqual(await summarizePdfAudit(stream(...records)), { created: 3, uncertain: 3 });
});

test("PDF audit schemas require operation-specific evidence and reject unrelated fields", () => {
  const conforms = compileAuditSchemas(createPdfService(tmpdir()).audits);
  for (const entry of [
    { event: "pdf.request", payload: { callId: "id", operation: "split", request: { path: source.path } } },
    { event: "pdf.response", payload: { callId: "id", operation: "countPages", status: "completed", ctime } },
    { event: "pdf.response", payload: { callId: "id", operation: "read", status: "completed", ctime, data: "YQ==" } },
    { event: "pdf.response", payload: { callId: "id", operation: "merge", status: "completed", effects: { created: [], uncertain: [] } } },
    { event: "pdf.response", payload: { callId: "id", operation: "extract", status: "failed", code: "IO_FAILED" } },
    { event: "pdf.response", payload: { callId: "id", operation: "read", status: "failed", code: "unknown" } },
  ]) assert.equal(conforms(entry), false, JSON.stringify(entry));
});

test("PDF audit summary rejects malformed native audit facts", async () => {
  for (const entry of [
    { event: "pdf.request" },
    { event: "pdf.request", payload: { callId: 0, operation: "split" } },
    { event: "pdf.request", payload: { callId: "id", operation: "unknown" } },
    { event: "pdf.request", payload: { callId: "id", operation: "split", request: { parts: [{ destination: "ok.pdf" }, {}] } } },
    { event: "pdf.request", payload: { callId: "id", operation: "merge", request: { destination: 42 } } },
    { event: "pdf.response", payload: { callId: "id", operation: "extract", status: "failed" } },
    { event: "pdf.response", payload: { callId: "id", operation: "extract", status: "completed" } },
    { event: "pdf.response", payload: {
      callId: "id", operation: "split", status: "completed", effects: { created: [{ path: "one.pdf" }], uncertain: [] },
    } },
    { event: "pdf.response", payload: {
      callId: "id", operation: "split", status: "failed", code: "IO_FAILED", effects: { created: [], uncertain: [false] },
    } },
  ]) await assert.rejects(summarizePdfAudit(stream(entry)), TypeError);
});
