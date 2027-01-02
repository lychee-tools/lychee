import assert from "node:assert/strict";
import { mkdtemp, realpath, mkdir, open, writeFile, readFile, lstat, link, symlink, chmod, readdir, rename, rm, truncate } from "node:fs/promises";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import test, { type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import { PDFDocument } from "pdf-lib";
import { createAuditScope, createClient } from "@lychee-tools/contract";
import { createPdfService, PdfError, type PdfAuditEntry, type PdfPath } from "@lychee-tools/service-pdf";
import { publishIo } from "../dist/publish.js";
import { fileIo } from "../dist/files.js";
import { compileAuditSchemas } from "./audit-schema.ts";

async function pdf(widths: number[]) {
  const doc = await PDFDocument.create({ updateMetadata: false });
  for (const width of widths) doc.addPage([width, 600]);
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}
async function widths(bytes: Uint8Array) { return (await PDFDocument.load(bytes)).getPages().map(page => page.getWidth()); }
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "lychee-pdf-"));
  const resources = new AsyncDisposableStack();
  resources.defer(() => rm(root, { recursive: true, force: true }));
  t.after(() => resources.disposeAsync());
  const records: PdfAuditEntry[] = [];
  const service = createPdfService(root);
  const conforms = compileAuditSchemas(service.audits);
  const scope = resources.use(createAuditScope({
    async record(_, row) { assert.ok(conforms(row), JSON.stringify(row)); records.push(row); },
  }));
  const client = resources.use(await createClient({ service, scope, source: "pdf" }));
  const bytes = await pdf([201, 202, 203, 204]);
  await writeFile(join(root, "source"), bytes);
  const ref = async (path: string) => ({ path, ctime: (await client.countPages({ path })).ctime });
  return { root, service, client, bytes, records, ref };
}
async function assertFresh(root: string, output: PdfPath) {
  const stat = await lstat(join(root, output.path), { bigint: true });
  const nanos = BigInt(Date.parse(output.ctime.slice(0, 19) + "Z")) * 1_000_000n + BigInt(output.ctime.slice(20, 29));
  assert.equal(nanos, stat.ctimeNs);
}

test("exact public operations, original bytes, selected pages, and paired safe audit", async t => {
  const { root, client, service, bytes, records } = await fixture(t);
  assert.deepEqual(Object.entries(service.operations).map(([key, value]) => [key, value.kind]), [
    ["countPages", "read"], ["read", "read"], ["split", "write"], ["extract", "write"], ["merge", "write"],
  ]);
  assert.equal(Object.getOwnPropertyDescriptor(service.operations.read.outputSchema.properties.data, "contentEncoding")?.value, "base64");
  const counted = await client.countPages({ path: "source" });
  assert.deepEqual(counted, { totalPages: 4, ctime: counted.ctime });
  await assertFresh(root, { path: "source", ctime: counted.ctime });
  const full = await client.read({ path: "source" });
  assert.deepEqual(full, { data: bytes.toString("base64"), ctime: counted.ctime });
  const selected = await client.read({ path: "source", pages: "1,3-4" });
  assert.deepEqual(await widths(Buffer.from(selected.data, "base64")), [201, 203, 204]);
  assert.deepEqual(Object.keys(selected).sort(), ["ctime", "data"]);
  for (let i = 0; i < records.length; i += 2) {
    assert.equal(records[i].event, "pdf.request");
    assert.equal(records[i + 1].event, "pdf.response");
    assert.equal(records[i].payload.callId, records[i + 1].payload.callId);
  }
  const json = JSON.stringify(records);
  assert.ok(!json.includes(root) && !json.includes(full.data) && !json.includes(selected.data));
});

test("merge, extract, and split preserve order, publish fresh references, leave every source intact", async t => {
  const { root, client, ref, bytes } = await fixture(t);
  const source = await ref("source");
  await mkdir(join(root, "out"));
  await writeFile(join(root, "more"), await pdf([321]));
  const extracted = await client.extract({ source, destination: "out/extracted", pages: "2-3" });
  const merged = await client.merge({ sources: [await ref("more"), source], destination: "out/merged" });
  const parts = await client.split({ source, parts: [{ destination: "out/odd", pages: "1,3" }, { destination: "even", pages: "2,4" }] });
  assert.deepEqual(parts.map(part => part.path), ["out/odd", "even"]);
  for (const [output, expected] of [[extracted, [202, 203]], [merged, [321, 201, 202, 203, 204]], [parts[0], [201, 203]], [parts[1], [202, 204]]] as const) {
    assert.deepEqual(Object.keys(output).sort(), ["ctime", "path"]);
    await assertFresh(root, output);
    assert.deepEqual(await widths(await readFile(join(root, output.path))), expected);
  }
  assert.deepEqual(await readFile(join(root, "source")), bytes);
  assert.deepEqual(await widths(await readFile(join(root, "more"))), [321]);
});

test("rejects invalid page grammar, out-of-range selections and incomplete or overlapping splits", async t => {
  const { client, ref, root } = await fixture(t);
  for (const pages of ["", "0", "2-2", "4-2", "2,1", "1-3,3", "1, 2", "1,", "1\n", "5", "512", "999999999999999999999999999"]) {
    await assert.rejects(client.read({ path: "source", pages }), { code: "INVALID_REQUEST" });
  }
  const source = await ref("source");
  for (const pages of [["1", "3-4"], ["1-3", "3-4"], ["1-3", "4-5"]]) {
    await assert.rejects(client.split({ source, parts: pages.map((pages, n) => ({ destination: `part-${n}`, pages })) }), { code: "INVALID_REQUEST" });
  }
  assert.deepEqual(await readdir(root), ["source"]);
});

test("path validation, symlinks, root pinning and distinct underlying sources", async t => {
  const { root, client, ref } = await fixture(t);
  const other = join(root, "other");
  await mkdir(other);
  const actual = join(root, "actual");
  await mkdir(actual);
  await writeFile(join(actual, "doc"), await pdf([300]));
  await symlink(actual, join(root, "alias"));
  const service = createPdfService(join(root, "alias"));
  await using scope = createAuditScope({ async record() {} });
  await using pinned = await createClient({ service, scope, source: "pinned-pdf" });
  await rm(join(root, "alias"));
  await symlink(other, join(root, "alias"));
  assert.equal((await pinned.countPages({ path: "doc" })).totalPages, 1);
  await rename(actual, join(root, "renamed"));
  await mkdir(actual);
  await assert.rejects(pinned.countPages({ path: "doc" }), { code: "REVALIDATE" });
  assert.throws(() => createPdfService(join(root, "source")), { code: "INVALID_REQUEST" });
  await symlink("source", join(root, "leaf"));
  for (const path of ["", "/absolute", "alias/../source", "a//b", "../source", "x\u200d", "é".repeat(128), "leaf", "alias/doc"]) {
    await assert.rejects(client.countPages({ path }), { code: "INVALID_REQUEST" });
  }
  await assert.rejects(client.countPages({ get path(): string { throw Error("getter"); } }), { code: "INVALID_REQUEST" });
  await assert.rejects(client.countPages({ path: "missing" }), error => {
    assert.ok(error instanceof PdfError);
    assert.equal(error.code, "NOT_FOUND");
    assert.equal(error.effects, undefined);
    assert.ok(!("effects" in error));
    return true;
  });
  await link(join(root, "source"), join(root, "hardlink"));
  const source = await ref("source");
  await assert.rejects(client.merge({ sources: [source, await ref("hardlink")], destination: "out" }), { code: "INVALID_REQUEST" });
  await assert.rejects(client.extract({ source, destination: "alias/out", pages: "1" }), { code: "INVALID_REQUEST" });
});

test("stable read ctime is required, size budget and preflight fail before any publication", async t => {
  const { root, client, ref, bytes } = await fixture(t);
  const stale = await ref("source");
  await setTimeout(10);
  await chmod(join(root, "source"), 0o400);
  await assert.rejects(client.extract({ source: stale, destination: "result", pages: "1" }), {
    code: "REVALIDATE", message: new PdfError("REVALIDATE").message,
  });
  const source = await ref("source");
  await assert.rejects(client.split({ source, parts: [{ destination: "result", pages: "1" }, { destination: "source", pages: "2-4" }] }), { code: "ALREADY_EXISTS" });
  await assert.rejects(client.extract({ source, destination: "missing/out", pages: "1" }), { code: "NOT_FOUND" });
  assert.deepEqual(await readdir(root), ["source"]);
  assert.deepEqual(await readFile(join(root, "source")), bytes);
  await writeFile(join(root, "large"), "x");
  await truncate(join(root, "large"), 50_000_000);
  await assert.rejects(client.countPages({ path: "large" }), { code: "INVALID_PDF" });
});

test("reads retry a status-only change while writes keep the approved ctime", async t => {
  const { root, client, bytes } = await fixture(t);
  const native = fileIo.open;
  const source = join(root, "source");
  let change = true;
  const opened = t.mock.method(fileIo, "open", async (...args: Parameters<typeof native>) => {
    if (args[0] === source && change) {
      change = false;
      await setTimeout(10);
      const stat = await lstat(source);
      await chmod(source, stat.mode & 0o200 ? 0o400 : 0o600);
    }
    return native(...args);
  });
  const result = await client.read({ path: "source" });
  assert.equal(result.data, bytes.toString("base64"));
  assert.equal(opened.mock.callCount(), 2);
  await assertFresh(root, { path: "source", ctime: result.ctime });
  change = true;
  await assert.rejects(client.extract({ source: { path: "source", ctime: result.ctime }, destination: "out", pages: "1" }), { code: "REVALIDATE" });
  assert.deepEqual(await readdir(root), ["source"]);
});

test("status-only changes to staged PDFs are checked against the generated bytes before publication", async t => {
  const { root, client, ref } = await fixture(t);
  const native = publishIo.link;
  t.mock.method(publishIo, "link", async (from: string, to: string) => {
    if (basename(to) === "one") {
      const pending = (await readdir(root)).find(name => name.endsWith(".tmp") && name !== basename(from));
      assert.ok(pending);
      await chmod(join(root, pending), 0o400);
    }
    await native(from, to);
  });
  const source = await ref("source");
  const result = await client.split({ source, parts: [{ destination: "one", pages: "1" }, { destination: "two", pages: "2-4" }] });
  assert.deepEqual(result.map(part => part.path), ["one", "two"]);
});

for (const fault of ["collision", "unknown", "source"] as const) test(`split reports partial output on ${fault} without rolling back`, async t => {
  const { client, root, ref, records, service } = await fixture(t);
  const native = publishIo.link;
  let calls = 0;
  t.mock.method(publishIo, "link", async (from: string, to: string) => {
    calls++;
    if (calls === 2 && fault === "collision") await writeFile(to, "existing", { flag: "wx" });
    await native(from, to);
    if (calls === 1 && fault === "source") await chmod(join(root, "source"), 0o400);
    if (calls === 2 && fault === "unknown") throw Error(`Private failure: ${to}`);
  });
  const source = await ref("source");
  const parts = [{ destination: "one", pages: "1" }, { destination: "two", pages: "2" }, { destination: "three", pages: "3-4" }];
  await assert.rejects(client.split({ source, parts }), error => {
    assert.ok(error instanceof PdfError);
    assert.match(error.message, /Created: 1 \("one"\)/u);
    if (fault === "unknown") {
      assert.match(error.message, /Uncertain: 1 \("two"\)/u);
      assert.match(error.message, /Check uncertain outputs before retrying\./u);
    } else {
      assert.doesNotMatch(error.message, /Uncertain:/u);
    }
    assert.ok(!error.message.includes("three"));
    assert.ok(!error.message.includes(root));
    assert.doesNotMatch(error.message, /Private failure/u);
    assert.equal(error.code, fault === "collision" ? "ALREADY_EXISTS" : fault === "source" ? "REVALIDATE" : "IO_FAILED");
    const { effects } = error;
    assert.ok(effects);
    assert.deepEqual(Object.keys(effects).sort(), ["created", "uncertain"]);
    assert.deepEqual(effects.created.map(item => item.path), ["one"]);
    assert.deepEqual(effects.uncertain, fault === "unknown" ? ["two"] : []);
    assert.ok(!JSON.stringify(effects).includes(root));
    assert.ok(Object.isFrozen(effects));
    assert.ok(Object.isFrozen(effects.created));
    assert.ok(Object.isFrozen(effects.created[0]));
    assert.ok(Object.isFrozen(effects.uncertain));
    assert.equal(Reflect.set(error, "effects", undefined), false);
    return true;
  });
  const response = records.at(-1);
  assert.ok(response?.event === "pdf.response" && response.payload.operation === "split" && response.payload.status === "failed");
  assert.deepEqual(response.payload.effects.created.map(item => item.path), ["one"]);
  await assertFresh(root, response.payload.effects.created[0]);
  assert.deepEqual(response.payload.effects.uncertain, fault === "unknown" ? ["two"] : []);
  assert.deepEqual(await service.summarizeAudit((async function* () { yield* records; })()), {
    created: 1, uncertain: fault === "unknown" ? 1 : 0,
  });
  assert.equal(calls, fault === "source" ? 1 : 2);
  assert.deepEqual(await widths(await readFile(join(root, "one"))), [201]);
  if (fault === "collision") assert.equal(await readFile(join(root, "two"), "utf8"), "existing");
  assert.ok(!(await readdir(root)).some(name => name.startsWith(".")));
});

test("split keeps large write evidence messages within the Runner limit", async t => {
  const { client, root, ref } = await fixture(t);
  const parts = Array.from({ length: 4 }, (_, i) => ({
    destination: `part-${i}-"${"a".repeat(237)}🙂.pdf`, pages: String(i + 1),
  }));
  const native = publishIo.link;
  t.mock.method(publishIo, "link", async (from: string, to: string) => {
    await native(from, to);
    if (basename(to) === parts[1].destination) throw Error(`Private failure: ${to}`);
  });
  await assert.rejects(client.split({ source: await ref("source"), parts }), error => {
    assert.ok(error instanceof PdfError);
    assert.equal(error.code, "IO_FAILED");
    assert.ok(error.message.length <= 1024);
    assert.ok(error.message.isWellFormed());
    assert.ok(error.message.includes(`Created: 1 (${JSON.stringify(parts[0].destination)})`));
    assert.ok(error.message.includes(`Uncertain: 1 (${JSON.stringify(parts[1].destination)})`));
    assert.ok(!error.message.includes(parts[2].destination));
    assert.match(error.message, /Check uncertain outputs before retrying\.$/u);
    assert.ok(!error.message.includes(root));
    return true;
  });
});

test("a failed staging write reports empty effects and uses the usual error message", async t => {
  const { client, root, ref } = await fixture(t);
  t.mock.method(publishIo, "open", async (path: string) => { throw Error(`Private staging path: ${path}`); });
  await assert.rejects(client.extract({ source: await ref("source"), destination: "out", pages: "1" }), error => {
    assert.ok(error instanceof PdfError);
    assert.equal(error.code, "IO_FAILED");
    assert.equal(error.message, new PdfError("IO_FAILED").message);
    assert.deepEqual(error.effects, { created: [], uncertain: [] });
    assert.ok(!error.message.includes(root));
    assert.doesNotMatch(error.message, /Private staging path/u);
    return true;
  });
});

test("audit acknowledgement gates writes and preserves trusted write evidence on failure", async t => {
  const { service, root, ref } = await fixture(t);
  const source = await ref("source");
  const operation = { source, destination: "out", pages: "1" };
  const cause = Error("unavailable");
  const conforms = compileAuditSchemas(service.audits);
  const attempted: string[] = [];
  const requestScope = createAuditScope({
    async record(_, row) { assert.ok(conforms(row)); attempted.push(row.event); throw cause; },
  });
  t.after(() => assert.rejects(requestScope[Symbol.asyncDispose](), /Audit scope acknowledgement failed/));
  {
    await using first = await createClient({ service, scope: requestScope, source: "request-fault" });
    await assert.rejects(first.extract(operation), {
      code: "AUDIT_REQUEST_FAILED", message: new PdfError("AUDIT_REQUEST_FAILED").message,
    });
    assert.deepEqual(attempted, ["pdf.request"]);
    assert.deepEqual(await readdir(root), ["source"]);
  }

  const auditPath = join(root, "audit.ndjson");
  const log = await open(auditPath, "ax");
  let recorderCloses = 0;
  const responseScope = createAuditScope({
    async record(source, row) {
      assert.ok(conforms(row));
      attempted.push(row.event);
      if (row.event === "pdf.response") {
        assert.equal(row.payload.operation, "extract");
        assert.equal(row.payload.status, "completed");
        row.payload.effects.created[0].path = "not-ours";
        row.payload.effects.uncertain.push("not-ours");
        throw cause;
      }
      await log.appendFile(`${JSON.stringify({ source, entry: row })}\n`);
      await log.sync();
    },
    async [Symbol.asyncDispose]() { recorderCloses++; await log.close(); },
  });
  t.after(() => assert.rejects(responseScope[Symbol.asyncDispose](), /Audit scope acknowledgement failed/));
  {
    await using second = await createClient({ service, scope: responseScope, source: "pdf" });
    await using sibling = await createClient({ service, scope: responseScope, source: "sibling" });
    await assert.rejects(second.extract(operation), error => {
      assert.ok(error instanceof PdfError);
      assert.match(error.message, /Created: 1 \("out"\)/u);
      assert.equal(error.code, "AUDIT_RESPONSE_FAILED");
      assert.ok(error.effects);
      assert.deepEqual(error.effects.created.map(item => item.path), ["out"]);
      assert.deepEqual(error.effects.uncertain, []);
      return true;
    });
    assert.deepEqual(responseScope.auditFailure, { source: "pdf", cause });
    await assert.rejects(sibling.extract({ ...operation, destination: "blocked" }), /Audit scope acknowledgement failed/);
    await assert.rejects(createClient({ service, scope: responseScope, source: "late" }), /Audit scope acknowledgement failed/);
  }
  assert.equal(recorderCloses, 0);
  await assert.rejects(responseScope[Symbol.asyncDispose](), /Audit scope acknowledgement failed/);
  assert.equal(recorderCloses, 1);
  assert.deepEqual(attempted, ["pdf.request", "pdf.request", "pdf.response"]);
  assert.deepEqual((await readdir(root)).sort(), ["audit.ndjson", "out", "source"]);
  assert.deepEqual(await widths(await readFile(join(root, "out"))), [201]);
  const stored = JSON.parse(await readFile(auditPath, "utf8")) as { source: string; entry: PdfAuditEntry };
  assert.ok(conforms(stored.entry));
  assert.deepEqual(stored, {
    source: "pdf",
    entry: { event: "pdf.request", payload: { callId: stored.entry.payload.callId, operation: "extract", request: operation } },
  });
  assert.deepEqual(await service.summarizeAudit((async function* () { yield stored.entry; })()), { created: 0, uncertain: 1 });
});
