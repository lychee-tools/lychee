import assert from "node:assert/strict";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { deflateSync } from "node:zlib";
import { PDFDict, PDFDocument, PDFName } from "pdf-lib";
import { pdfIo, processPdf } from "../dist/pdf.js";

const bytesOf = async (doc: PDFDocument) => Buffer.from(await doc.save({ useObjectStreams: false }));

test("cumulative Flate allocations and oversized derived files fail before returning bytes", async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage();
  page.drawText("fixture");
  // Opaque DCT content is retained but not decoded; copying it twice exceeds the output budget.
  const image = doc.context.register(doc.context.stream(Buffer.alloc(26_000_000, 65), {
    Type: "XObject", Subtype: "Image", Width: 1, Height: 1, ColorSpace: "DeviceRGB", BitsPerComponent: 8, Filter: "DCTDecode",
  }));
  page.node.Resources()!.lookup(PDFName.of("XObject"), PDFDict).set(PDFName.of("Im1"), image);
  const source = await bytesOf(doc);
  assert.deepEqual((await processPdf({ mode: "inspect", sources: [source] })).counts, [1]);
  await assert.rejects(processPdf({ mode: "merge", sources: [source, source] }), { code: "INVALID_PDF" });

  const aggregate = await PDFDocument.create();
  aggregate.addPage();
  const compressed = deflateSync(Buffer.alloc(5 * 1024 * 1024, 65));
  for (let i = 0; i < 10; i++) aggregate.context.register(aggregate.context.stream(compressed, { Filter: "FlateDecode" }));
  await assert.rejects(processPdf({ mode: "inspect", sources: [await bytesOf(aggregate)] }), { code: "INVALID_PDF" });
});

test("combined input size and page ceilings fail rather than truncate", async () => {
  const doc = await PDFDocument.create();
  for (let i = 0; i < 257; i++) doc.addPage();
  const source = await bytesOf(doc);
  await assert.rejects(processPdf({ mode: "merge", sources: [source, source] }), { code: "INVALID_PDF" });
  const bytes = Buffer.alloc(33_333_334);
  await assert.rejects(processPdf({ mode: "merge", sources: [bytes, bytes, bytes] }), { code: "INVALID_PDF" });
});

test("a processing deadline terminates busy workers and capacity is released", async t => {
  const worker = t.mock.method(pdfIo, "worker", () => new Worker("setInterval(()=>{},1000)", { eval: true, execArgv: [], env: {} }));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const start = () => assert.rejects(processPdf({ mode: "inspect", sources: [Buffer.from("synthetic")] }), { code: "INVALID_PDF" });
  const attempts = [start(), start()];
  await start();
  assert.equal(worker.mock.callCount(), 2);
  t.mock.timers.tick(10_000);
  await Promise.all(attempts);
  const after = start();
  assert.equal(worker.mock.callCount(), 3);
  t.mock.timers.tick(10_000);
  await after;
});
