/** Synthetic graph/grammar regressions and pinned pre-allocation parser seams. No private PDFs. */
import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { deflateSync } from "node:zlib";
import { PDFArray, PDFDocument, PDFName } from "pdf-lib";
import { processPdf } from "../dist/pdf.js";
import { pdfEngine } from "../dist/pdf-engine.js";

/** Minimal physical page tree; binary-safe object payloads and exact xref offsets. */
type ClassicSyntax = { header?: string; lastEnd?: string; zero?: "missing" | "wrong-generation" };
function pdf(extras: (string | Buffer)[] = [], catalog = "", page = "", trailer = "",
  tree = "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", syntax: ClassicSyntax = {}) {
  const objects = [
    `<< /Type /Catalog /Pages 2 0 R ${catalog} >>`,
    tree,
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R ${page} >>`,
    "<< /Length 0 >>\nstream\n\nendstream", ...extras,
  ];
  const parts = [Buffer.from("%PDF-1.7\n")], offsets: number[] = [];
  let offset = parts[0].length;
  for (const [i, value] of objects.entries()) {
    offsets.push(offset);
    const last = i === objects.length - 1;
    const entry = Buffer.concat([Buffer.from(`${i + 1}${last ? (syntax.header ?? " 0 obj\n") : " 0 obj\n"}`),
      Buffer.from(value), Buffer.from(last ? (syntax.lastEnd ?? "\nendobj\n") : "\nendobj\n")]);
    parts.push(entry); offset += entry.length;
  }
  const start = syntax.zero === "missing" ? 1 : 0;
  const zero = start ? "" : `0000000000 ${syntax.zero === "wrong-generation" ? "00000" : "65535"} f \n`;
  parts.push(Buffer.from(`xref\n${start} ${objects.length + 1 - start}\n${zero}` +
    offsets.map(n => `${String(n).padStart(10, "0")} 00000 n \n`).join("") +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R ${trailer} >>\nstartxref\n${offset}\n%%EOF\n`));
  return Buffer.concat(parts);
}
function stream(bytes: Buffer, dict: string) {
  return Buffer.concat([Buffer.from(`<< /Length ${bytes.length} ${dict} >>\nstream\n`), bytes, Buffer.from("\nendstream")]);
}
function chain(reverse = false, shared = false) {
  return Array.from({ length: 40 }, (_, i) => {
    const end = reverse ? i === 0 : i === 39, next = reverse ? i + 4 : i + 6;
    return end ? "<< /Value 1 >>" : `<< /Next ${next} 0 R ${shared ? `/Shared ${next} 0 R` : ""} >>`;
  });
}
function replace(source: string, from: string, to: string) {
  assert.equal(source.split(from).length, 2, `pinned test seam: ${from}`);
  return source.replace(from, to);
}
type Probe = { failed?: boolean; material?: boolean; counts?: number[]; outputs?: Uint8Array[];
  budget?: { reason: string; depth?: number; objects: number; tableSlots: number };
  scans: { visited: number }[]; parses: { calls: number; depth: number }[]; maxPending: number };
/** Exact production program, with test-only scalar observations and optional budget/order injection. */
async function probe(sources: Buffer[], transform: (engine: string) => string = x => x, mode = "inspect"): Promise<Probe> {
  let engine = "const scans = [], parses = []; let observedBudget, maxPending = 0;\n" + pdfEngine;
  engine = replace(engine, "throw new InvalidMaterial(reason);", "observedBudget = { reason, depth: parseState?.depth, objects, tableSlots }; throw new InvalidMaterial(reason);");
  engine = replace(engine, "} finally { parseState = undefined; }", "} finally { parses.push({calls:parseState.calls,depth:parseState.depth}); parseState = undefined; }");
  engine = replace(engine, "  parsedStreams.delete(doc.context);", "  scans.push({visited}); parsedStreams.delete(doc.context);");
  engine = replace(engine, "stack.push({ value: next.value, depth: frame.depth + 1 });", "stack.push({ value: next.value, depth: frame.depth + 1 }); maxPending = Math.max(maxPending, stack.length);");
  engine = replace(engine, "result => parentPort.postMessage(result), error => parentPort.postMessage({ failed: true, material: isMaterialError(error) })",
    "result => parentPort.postMessage({...result,scans,parses,maxPending}), error => parentPort.postMessage({failed:true,material:isMaterialError(error),budget:observedBudget,scans,parses,maxPending})");
  const worker = new Worker(transform(engine), { eval: true,
    workerData: { module: fileURLToPath(import.meta.resolve("pdf-lib")), request: { mode, sources, selections: [[1]] } },
    execArgv: [], env: {}, stdout: true, stderr: true,
    resourceLimits: { maxOldGenerationSizeMb: 192, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
  });
  worker.stdout.resume(); worker.stderr.resume();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<Probe>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("probe deadline")), 10_000);
      worker.once("message", resolve); worker.once("error", reject);
      worker.once("exit", code => reject(new Error(`probe exit ${code}`)));
    });
  } finally { clearTimeout(timer); await worker.terminate(); }
}
const rejected = (bytes: Buffer) => assert.rejects(processPdf({ mode: "inspect", sources: [bytes] }), { code: "INVALID_PDF" });

test("consistent classic xref accepts the PDF writer's whitespace before trailer", async () => {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const page = doc.addPage();
  const destination = PDFArray.withContext(doc.context);
  destination.push(page.ref);
  destination.push(PDFName.of("Fit"));
  doc.catalog.set(PDFName.of("OpenAction"), destination);
  const bytes = Buffer.from(await doc.save({ useObjectStreams: false }));
  assert.deepEqual((await processPdf({ mode: "inspect", sources: [bytes] })).counts, [1]);
});

test("catalog physical page /Fit accepts unambiguous syntax only for original bytes", async () => {
  for (const syntax of ["/OpenAction [3 0 R /F#69t]", "/#4FpenAction [3 0 R /Fit]", "/OpenAction [3 % comment\n0 R/Fit]"]) {
    const bytes = pdf([], syntax);
    assert.deepEqual((await processPdf({ mode: "inspect", sources: [bytes] })).counts, [1]);
    await assert.rejects(processPdf({ mode: "extract", sources: [bytes], selections: [[1]] }), { code: "INVALID_PDF" });
  }
  assert.equal((await probe([pdf(chain())], x => x, "extract")).failed, true);
});

test("only known pinned Flate decode format rejections are classified as material errors", async () => {
  const badHeader = Buffer.from("00"), badBlock = Buffer.from([0x78, 0x9c, 0x07]);
  for (const bytes of [pdf([stream(badHeader, "/Filter /FlateDecode")]), pdf([stream(badBlock, "/Filter /FlateDecode")]),
    pdf([stream(badHeader, "/Type /ObjStm /N 1 /First 4 /Filter /FlateDecode")])]) {
    const result = await probe([bytes]);
    assert.equal(result.failed, true); assert.equal(result.material, true);
  }
  const good = pdf([stream(deflateSync(Buffer.from("synthetic")), "/Filter /FlateDecode")]);
  for (const fault of ["new Error('synthetic internal fault')", "new RangeError('Bad encoding in flate stream')"]) {
    const result = await probe([good], engine => replace(engine, "() => decodePDFRawStream(value).decode()", `() => { throw ${fault}; }`));
    assert.equal(result.failed, true); assert.equal(result.material, false);
  }
});

test("open-destination exception rejects actions, names, other views, and ambiguous targets or catalog layouts", async t => {
  const fit = "/OpenAction [3 0 R /Fit]";
  for (const [label, bytes] of [
    ...["JavaScript /JS (x)", "Launch /F (other.pdf)", "URI /URI (https://example.test)", "GoToR /F (other.pdf)", "GoTo /D [3 0 R /Fit]"]
      .map(action => [action, pdf([], `/OpenAction << /S /${action} >>`)] as const),
    ...["/Named", "(Named)", "null", "[3 0 R /FitH 0]", "[3 0 R /XYZ 0 0 1]", "[3 0 R /Fit 0]", "[[3 0 R] /Fit]", "[3.0 0 R /Fit]",
      "[2 0 R /Fit]", "[99 0 R /Fit]", "[3 1 R /Fit]", "[5 0 R /Fit]", "[3 0 R 5 0 R]", "5 0 R"]
      .map(value => [value, pdf(value === "5 0 R" ? ["[3 0 R /Fit]"] : value === "[3 0 R 5 0 R]" ? ["/Fit"]
        : value === "[5 0 R /Fit]" ? ["3 0 R"] : [], `/OpenAction ${value}`)] as const),
    ["unattached /Page", pdf(["<< /Type /Page /Parent 2 0 R /MediaBox [0 0 1 1] >>"], "/OpenAction [5 0 R /Fit]")],
    ["broken page tree", pdf([], fit, "/Parent 1 0 R")],
    ["page OpenAction", pdf([], fit, fit)],
    ["nested OpenAction", pdf([], `${fit} /Example << ${fit} >>`)],
    ["hidden OpenAction", pdf([`<< ${fit} >>`], fit)],
    ["hidden script", pdf(["<< /JS (x) >>"], fit)],
    ["catalog additional action", pdf([], `${fit} /AA << /O << /S /JavaScript /JS (x) >> >>`)],
    ["duplicate OpenAction", pdf([], `/OpenAction << /S /Launch /F (x) >> ${fit}`)],
    ["escaped duplicate OpenAction", pdf([], `${fit} /#4FpenAction [3 0 R /Fit]`)],
    ["lowercase-escaped action", pdf([], "/#4fpenAction << /S /GoTo /D [3 0 R /Fit] >>")],
    ["duplicate unrelated key", pdf(["<< /Value << /JS (x) >> /Value [] >>"], fit)],
    ["duplicate trailer Root", pdf([], fit, "", "/Root 1 0 R")],
    ["incremental trailer", pdf([], fit, "", "/Prev 42")],
    ["hybrid trailer", pdf([], fit, "", "/XRefStm 42")],
    ["duplicate catalog object definition", Buffer.from(pdf([], fit).toString().replace("xref\n", "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\nxref\n"))],
    ["incorrect startxref", Buffer.from(pdf([], fit).toString().replace(/startxref\n\d+/, "startxref\n0"))],
    ["incorrect xref entry", Buffer.from(pdf([], fit).toString().replace(/\d{10} 00000 n/, "0000000001 00000 n"))],
    ["incorrect xref range count", Buffer.from(pdf([], fit).toString().replace("xref\n0 5\n", "xref\n0 4\n"))],
  ] as const) {
    await t.test(label, async () => { await rejected(bytes); });
  }
});

test("shallow references are independent of object numbering, root enumeration and dictionary order", async () => {
  for (const reverse of [false, true]) for (const shared of [false, true]) {
    const bytes = pdf(chain(reverse, shared));
    for (const reversedScan of [false, true]) {
      const result = await probe([bytes], engine => reversedScan ? replace(engine,
        "doc.context.enumerateIndirectObjects(),", "doc.context.enumerateIndirectObjects().reverse(),") : engine);
      assert.equal(result.failed, undefined); assert.deepEqual(result.counts, [1]);
    }
  }
  for (const extras of [
    ["<< /Next 6 0 R /Shared 7 0 R >>", "<< /Previous 5 0 R /Shared 7 0 R >>", "<< /Value 1 >>"],
    ["<< /Shared 7 0 R /Next 6 0 R >>", "<< /Shared 7 0 R /Previous 5 0 R >>", "<< /Value 1 >>"],
  ]) assert.deepEqual((await processPdf({ mode: "inspect", sources: [pdf(extras, "/Proof 5 0 R")] })).counts, [1]);
});

test("dangling and reference-only aliases/cycles fail; hidden forbidden content is scanned at every root", async () => {
  for (const extras of [["<< /Other 999 0 R >>"], ["6 0 R", "5 0 R"], ["5 0 R"], ["6 0 R", "1"]]) await rejected(pdf(extras));
  for (const name of ["JavaScript", "JS", "AA", "OpenAction", "XFA", "RichMedia", "EmbeddedFiles"]) {
    const extras = chain(); extras[39] = `<< /Back 5 0 R /${name} (not executed) >>`;
    await rejected(pdf(extras)); // Not reachable from catalog; hidden behind a long reference chain.
    await rejected(pdf([stream(Buffer.alloc(0), `/Filter /DCTDecode /${name} (not executed)`)]));
  }
  const hidden = Buffer.from("5 0 << /JS (not executed) >>");
  await rejected(pdf([stream(deflateSync(hidden), "/Type /ObjStm /N 1 /First 4 /Filter /FlateDecode")]));
  await rejected(pdf([stream(Buffer.alloc(0), "/F (external.pdf)")]));
  await rejected(pdf([stream(Buffer.alloc(0), "/Filter /ASCIIHexDecode")]));
});

test("direct syntax depth is bounded before recursion, including dictionaries, trailers and ObjStm recovery", async () => {
  for (const depth of [63, 64, 65, 10_000]) {
    const bytes = pdf(["[".repeat(depth) + "0" + "]".repeat(depth)]);
    const result = await probe([bytes]);
    assert.equal(!!result.failed, depth > 64);
    if (depth > 64) { assert.equal(result.budget?.reason, "PARSE_DEPTH"); assert.equal(result.budget.depth, 65); }
  }
  for (const depth of [64, 65]) {
    const value = "<< /Child ".repeat(depth) + "0" + " >>".repeat(depth);
    assert.equal(!!(await probe([pdf([value])])).failed, depth > 64);
  }
  const trailer = await probe([pdf([], "", "", `/Deep ${"[".repeat(64)}0${"]".repeat(64)}`)]);
  assert.equal(trailer.budget?.reason, "PARSE_DEPTH", "standalone trailer parseDict is guarded too");
  const payload = Buffer.from("5 0 " + "[".repeat(65) + "0" + "]".repeat(65));
  const compact = await probe([pdf([stream(deflateSync(payload), "/Type /ObjStm /N 1 /First 4 /Filter /FlateDecode")])]);
  assert.equal(compact.failed, true); assert.equal(compact.budget?.reason, "PARSE_DEPTH");
  assert.equal(compact.parses[0].depth, 0, "finally unwinds depth through failed object-stream parsing");
});

test("parser operations and pre-retention objects/table budgets hold at their boundaries and across loads", async () => {
  const bytes = pdf();
  const normal = await probe([bytes, bytes]);
  assert.deepEqual(normal.counts, [1, 1]);
  assert.equal(normal.parses[0].calls, normal.parses[1].calls, "parser operation state resets per document");
  assert.deepEqual(normal.parses.map(p => p.depth), [0, 0]);
  const calls = normal.parses[0].calls;
  const limit = (steps: number) => (engine: string) => replace(engine, "steps: 500000", `steps: ${steps}`);
  assert.equal((await probe([bytes], limit(calls))).failed, undefined);
  assert.equal((await probe([bytes], limit(calls - 1))).budget?.reason, "PARSE_STEPS");
  const objectLimit = (objects: number) => (engine: string) => replace(engine, "objects: 50000", `objects: ${objects}`);
  assert.equal((await probe([bytes], objectLimit(4))).failed, undefined);
  const overflow = await probe([bytes, bytes], objectLimit(7));
  assert.equal(overflow.budget?.reason, "PARSE_OBJECTS"); assert.equal(overflow.budget.objects, 7);
  // Many distinct refs to one pdf-lib boolean singleton must still pay table slots.
  const scalars = await probe([pdf(Array(49_997).fill("true"))]);
  assert.equal(scalars.failed, true); assert.equal(scalars.budget?.reason, "PARSE_TABLE");
  assert.equal(scalars.budget.tableSlots, 50_000);
  const identities = await probe([pdf(Array(49_997).fill("<< /Value 0 >>"))]);
  assert.equal(identities.failed, true); assert.equal(identities.budget?.reason, "PARSE_TABLE");
  assert.equal(identities.budget.objects, 50_000);
  const containers = await probe([pdf([
    stream(Buffer.alloc(0), "/Type /ObjStm /N 0 /First 0"),
    stream(Buffer.alloc(0), "/Type /ObjStm /N 0 /First 0"),
  ])], objectLimit(5));
  assert.equal(containers.budget?.reason, "PARSE_OBJECTS", "discarded stream containers pay retention budget too");
  assert.equal(containers.budget.objects, 5);
  const wide = await probe([pdf(["[" + "0 ".repeat(500_001) + "]"])]);
  assert.equal(wide.budget?.reason, "PARSE_STEPS");
  const objStm = await probe([pdf([stream(Buffer.from(""), "/Type /ObjStm /N 50001 /First 0")])]);
  assert.equal(objStm.budget?.reason, "PARSE_OBJSTM_TABLE");
  const xref = await probe([pdf([stream(Buffer.alloc(0), "/Type /XRef /Size 500001 /W [1 4 2] /Root 1 0 R")])]);
  assert.equal(xref.budget?.reason, "PARSE_XREF_TABLE");
  for (const fields of ["/Size -1 /W [1 4 2]", "/Size 1 /W [1 5 2]", "/Size 1 /Index [0 -1] /W [1 4 2]"])
    await rejected(pdf([stream(Buffer.alloc(0), `/Type /XRef ${fields} /Root 1 0 R`)]));
});

test("shared reference edges pay scan steps and pending work is depth-bounded, not width-sized", async () => {
  const bytes = pdf(["[" + "6 0 R ".repeat(10_000) + "]", "<< /Value 1 >>"]);
  const normal = await probe([bytes]);
  assert.equal(normal.failed, undefined); assert.ok(normal.scans[0].visited > 10_000);
  assert.ok(normal.maxPending <= 3);
  const limit = (steps: number) => (engine: string) => replace(engine,
    "if (++visited > limits.steps) budgetFail('SCAN_STEPS');", `if (++visited > ${steps}) budgetFail('SCAN_STEPS');`);
  assert.equal((await probe([bytes], limit(normal.scans[0].visited))).failed, undefined);
  assert.equal((await probe([bytes], limit(normal.scans[0].visited - 1))).budget?.reason, "SCAN_STEPS");
  // Inject post-parse direct sharing with different root enumeration order. Deep
  // direct paths stay deep even when the same container was scanned at a shallow root.
  const inject = (reverse: boolean) => (engine: string) => replace(engine, "  const count = validate(doc, editing, layout);", `
    const shallow = doc.context.obj([0]); doc.context.register(shallow);
    let deep = shallow; for(let i=0;i<65;i++) { const a=doc.context.obj([]); a.push(deep); deep=a; }
    doc.context.register(deep);
    ${reverse ? "const enumerate=doc.context.enumerateIndirectObjects.bind(doc.context); doc.context.enumerateIndirectObjects=()=>enumerate().reverse();" : ""}
    const count = validate(doc, editing, layout);`);
  for (const reverse of [false, true]) assert.equal((await probe([pdf()], inject(reverse))).budget?.reason, "SCAN_DEPTH");
});

test("decompression and actual page-tree semantics remain independent of generic reference cycles", async () => {
  await rejected(pdf([stream(deflateSync(Buffer.alloc(17 * 1024 * 1024, 65)), "/Filter /FlateDecode")]));
  for (const page of ["/Parent 3 0 R", "/Parent 999 0 R", "/Kids []"]) await rejected(pdf([], "", page));
  for (const replacement of ["<< /Type /Pages /Kids [2 0 R] /Count 1 >>", "<< /Type /Pages /Kids [3 0 R 3 0 R] /Count 2 >>", "<< /Type /Pages /Kids [3 0 R] /Count 99 >>"])
    await rejected(pdf([], "", "", "", replacement));
});
