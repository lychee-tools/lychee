import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { appendFile, mkdir, readFile, realpath, rename, stat, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { capturePublishedFile } from "../../store/catalog.ts";
import { io, maxRecordLineBytes } from "../../store/files.ts";
import { createJobRunner, rebuildJobResults, createConversationReader, rebuildConversationResults } from "../../index.ts";
import { replaceJobResults } from "../../job/result-files.ts";
import { maxJobResultLineBytes, maxResultLineBytes, readResultLines } from "../../store/result-lines.ts";
import { readJobResults } from "../../store/job-results.ts";
import { readConversationResults } from "../../conversation/result-files.ts";
import { summaryLimits } from "../../result-summary.ts";
import { code, fixture } from "../fixtures.ts";

async function collection(t: Parameters<typeof fixture>[0], bytes: string) {
  const f = await fixture(t), folder = join(f.directory, "results", "jobs");
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const path = join(await realpath(folder), "example.jsonl");
  await writeFile(path, bytes, { mode: 0o600 });
  return { file: await capturePublishedFile(path), path };
}

test("saved result prefix uses constant metadata across multiple blocks and stops at the opened size", async t => {
  const row = JSON.stringify({ note: "原样🙂".repeat(200) });
  const expected = Array<string>(150).fill(row), { file, path } = await collection(t, expected.join("\n") + "\n");
  const descriptor = t.mock.method(io, "stat", io.stat), named = t.mock.method(io, "lstat", io.lstat);
  const real = t.mock.method(io, "realpath", io.realpath), open = t.mock.method(io, "open", io.open);
  const close = t.mock.method(io, "close", io.close), read = io.read;
  let reads = 0;
  t.mock.method(io, "read", async (...args: Parameters<typeof io.read>) => {
    const chunk = await read(...args);
    if (++reads === 1) await appendFile(path, '{"later":true}\n');
    return chunk;
  });
  const seen: string[] = [];
  await readResultLines(file, text => { seen.push(text); });
  assert.deepEqual(seen, expected);
  assert.ok(reads > 1);
  assert.equal(open.mock.callCount(), 1); assert.equal(close.mock.callCount(), 1);
  assert.equal(descriptor.mock.callCount(), 1); assert.equal(named.mock.callCount(), 2); assert.equal(real.mock.callCount(), 1);
  seen.length = 0;
  await readResultLines(await capturePublishedFile(path), text => { seen.push(text); });
  assert.deepEqual(seen, [...expected, '{"later":true}']);
});

test("Job and Conversation readers allow a full UTF-8 summary budget and stop reading an oversized row early", async t => {
  const at = "2026-01-01T00:00:00.000Z";
  const headroom = summaryLimits.bytes - Buffer.byteLength('{"meter":""}');
  const summary = { meter: "界".repeat(Math.floor(headroom / 3)) + "x".repeat(headroom % 3) };
  assert.equal(Buffer.byteLength(JSON.stringify(summary)), summaryLimits.bytes);
  const base = { type: "run.result", startedAt: at, endedAt: at, summary, status: "completed" };
  const job = { ...base, jobId: "test", runId: "r00000001", logCounts: { info: 0, warning: 0, error: 0 } };
  const conversation = { ...base, conversationId: "r00000001", turnSequence: 2 };
  const header = JSON.stringify({ type: "conversation.info", conversationId: conversation.conversationId, createdAt: at, updatedAt: at }) + "\n";
  for (const mode of ["job", "conversation"] as const) {
    const row = mode === "job" ? job : conversation, prefix = mode === "job" ? "" : header;
    const { path, file } = await collection(t, prefix + JSON.stringify(row) + "\n");
    const result = await (mode === "job" ? readJobResults("", job.jobId, file) : readConversationResults("", conversation.conversationId, file));
    assert.deepEqual(Array.isArray(result) ? result.at(-1) : result?.rows.get(job.runId), row);

    // A sparse malformed row avoids allocating/writing an oversized fixture to disk.
    const limit = mode === "job" ? maxJobResultLineBytes : maxResultLineBytes;
    const badSize = Buffer.byteLength(prefix) + limit + 2 * (64 * 1024);
    await writeFile(path, prefix);
    await truncate(path, badSize);
    const broken = await capturePublishedFile(path), read = io.read;
    let bytesRead = 0;
    const mocked = t.mock.method(io, "read", async (...args: Parameters<typeof io.read>) => {
      const chunk = await read(...args); bytesRead += chunk.bytesRead; return chunk;
    });
    try {
      await assert.rejects(mode === "job" ? readJobResults("", job.jobId, broken)
        : readConversationResults("", conversation.conversationId, broken), code("INVALID_DATA"));
      assert.ok(bytesRead > Buffer.byteLength(prefix) + limit);
      assert.ok(bytesRead <= Buffer.byteLength(prefix) + limit + 64 * 1024, "read only through the first over-limit block");
      assert.ok(bytesRead < badSize, "never read the rest of the oversized row");
    } finally { mocked.mock.restore(); }
  }
});

const jsonl = (...rows: unknown[]) => rows.map(row => JSON.stringify(row) + "\n").join("");
const fullSummary = { meter: "界".repeat(333_329) + "x" };
const auditServices = { meter: { audits: {}, summarizeAudit: async () => fullSummary.meter } };
const recordTime = "2026-01-01T00:00:00Z";

async function fingerprint(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

test("public Job rebuild and read reach the inclusive result cap without changing long historical failures", async t => {
  const { directory } = await fixture(t), jobId = "j".repeat(128), runId = "r00000001";
  const folder = join(directory, "jobs", jobId), source = join(folder, runId + ".jsonl");
  const published = join(directory, "results", "jobs", jobId + ".jsonl");
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const base = { runId, at: recordTime }, shortMessage = "界\u0001 \"";
  const end = { ...base, sequence: 2, type: "job.end", status: "failed", errorCode: "JOB_FAILED", errorMessage: shortMessage };
  const message = shortMessage + "x".repeat(maxRecordLineBytes - Buffer.byteLength(JSON.stringify(end)));
  await writeFile(source, jsonl({ ...base, sequence: 1, type: "job.start", jobId }), { mode: 0o600 });
  await appendFile(source, jsonl({ ...end, errorMessage: message }));
  const original = await fingerprint(source);
  assert.equal(Buffer.byteLength(JSON.stringify(fullSummary)), summaryLimits.bytes);

  await rebuildJobResults({ recordDirectory: directory, services: auditServices });
  assert.equal(maxJobResultLineBytes, 101_000_278);
  assert.equal((await stat(published)).size, maxResultLineBytes + 45 + 1, "the derived row adds zero counts and a newline");
  const runner = createJobRunner({ recordDirectory: directory, services: {} });
  const row = await runner.getRunResult(runId);
  assert.ok(row?.status === "failed");
  assert.ok(row.errorMessage === message, "rebuild preserves the complete escaped and Unicode error text");
  assert.deepEqual(row.summary, fullSummary);

  // Internal publishers take the canonical root that historyRoot() resolves; a /var alias of /private/var is not one.
  const root = await realpath(directory), max = Number.MAX_SAFE_INTEGER;
  const fullRow = { ...row, logCounts: { info: max, warning: max, error: max } };
  await replaceJobResults(root, jobId, [fullRow]);
  assert.equal((await stat(published)).size, maxJobResultLineBytes + 1, "the newline is outside the result cap");
  assert.deepEqual((await runner.getRunResult(runId))?.logCounts, fullRow.logCounts);
  const good = await fingerprint(published);
  const tooLarge = { ...fullRow, errorMessage: row.errorMessage + "x" };
  await assert.rejects(replaceJobResults(root, jobId, [tooLarge]), { code: "INVALID_DATA", phase: "record_size" });
  assert.equal(await fingerprint(published), good, "the writer refuses to replace the previous published file");

  // Add one whitespace byte before LF: the decoded row remains structurally valid.
  await truncate(published, maxJobResultLineBytes);
  await appendFile(published, " \n");
  assert.equal((await stat(published)).size, maxJobResultLineBytes + 2);
  await assert.rejects(runner.getRunResult(runId), code("INVALID_DATA"));
  assert.equal(await fingerprint(source), original, "read and rebuild leave raw history byte-identical");
});

test("public Conversation rebuild and read retain an escaped long failure and the complete summary", async t => {
  const { directory } = await fixture(t), conversationId = "r00000001";
  const folder = join(directory, "conversations"), source = join(folder, conversationId + ".jsonl");
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const base = { conversationId, at: recordTime }, errorMessage = "界" + "\u0001".repeat(180_000);
  const original = jsonl({ ...base, sequence: 1, type: "conversation.info" }, { ...base, sequence: 2, type: "turn.user", message: "Synthetic" },
    { ...base, sequence: 3, type: "turn.start", turnSequence: 2, instructions: "Synthetic" },
    { ...base, sequence: 4, type: "turn.end", turnSequence: 2, status: "failed", errorCode: "MODEL_FAILED", errorMessage });
  await writeFile(source, original, { mode: 0o600 });
  await rebuildConversationResults({ recordDirectory: directory, services: auditServices });
  const handle = await createConversationReader({ recordDirectory: directory }).getConversation({ conversationId });
  const [row] = await handle!.listRunResults();
  assert.ok(row?.status === "failed");
  assert.ok(row.errorMessage === errorMessage);
  assert.deepEqual(row.summary, fullSummary);
  assert.equal(await readFile(source, "utf8"), original);
});

test("finishing a torn append during a read does not change the sampled prefix or hide the partial-line error", async t => {
  const { file, path } = await collection(t, '{"before":true}\n{"later":');
  const read = io.read;
  const reading = t.mock.method(io, "read", async (...args: Parameters<typeof io.read>) => {
    const chunk = await read(...args); await appendFile(path, "true}\n"); return chunk;
  });
  await assert.rejects(readResultLines(file, () => {}), code("INVALID_DATA"));
  reading.mock.restore();
  const seen: string[] = [];
  await readResultLines(await capturePublishedFile(path), text => { seen.push(text); });
  assert.deepEqual(seen, ['{"before":true}', '{"later":true}']);
});

for (const mutation of ["replace-before-open", "replace-on-close", "truncate-on-close"] as const) {
  test(`saved result snapshot rejects ${mutation} and closes exactly once`, async t => {
    const { file, path } = await collection(t, '{"old":true}\n');
    const replacement = path + ".new", open = io.open, close = io.close;
    await writeFile(replacement, '{"new":true}\n', { mode: 0o600 });
    if (mutation === "replace-before-open") {
      t.mock.method(io, "open", async (...args: Parameters<typeof io.open>) => { await rename(replacement, path); return open(...args); });
    }
    const closing = t.mock.method(io, "close", async (...args: Parameters<typeof io.close>) => {
      await close(...args);
      if (mutation === "replace-on-close") await rename(replacement, path);
      if (mutation === "truncate-on-close") await truncate(path, 0);
    });
    const seen: string[] = [];
    await assert.rejects(readResultLines(file, text => { seen.push(text); }), code("IO_FAILED"));
    assert.deepEqual(seen, mutation === "replace-before-open" ? [] : ['{"old":true}']);
    assert.equal(closing.mock.callCount(), 1);
  });
}
