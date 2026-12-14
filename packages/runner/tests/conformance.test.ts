/** Runs the language-neutral RunRecord conformance cases (conformance/, RECORDS.md) against this implementation. */
import assert from "node:assert/strict";
import { appendFile, chmod, cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { hangGuardMs } from "./hang-guard.ts";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { RunnerError } from "../errors.ts";
import { createJobRunner, rebuildJobResults, createConversationReader } from "../index.ts";
import { readConversation } from "../conversation/files.ts";
import { runFiles } from "../store/catalog.ts";
import { historyRoot } from "../store/root.ts";
import { jobRunIdProbe } from "../store/job-catalog.ts";
import { admitJob } from "../job/catalog.ts";
import { scan } from "../job/records.ts";

const casesRoot = resolve(import.meta.dirname, "../conformance/cases");
const schemasRoot = resolve(import.meta.dirname, "../schemas");

type Expect = { outcome: "accept"; [key: string]: unknown } | { outcome: "reject"; errorClass: string };
type Operation = { name: string; [key: string]: string };
type Segment = { text: string } | { repeat: string; count: number };
type Case = { caseId: string; description: string; operation: Operation; expect: Expect; append?: Record<string, Segment[]> };

async function files(directory: string, prefix = ""): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(join(directory, prefix), { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...await files(directory, relative)); else found.push(relative);
  }
  return found;
}
/** Case ids are directory paths: a directory holding case.json is a case. */
async function discover(directory = casesRoot, prefix = ""): Promise<Case[]> {
  const found: Case[] = [];
  for (const entry of await readdir(join(directory, prefix), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const caseId = prefix ? `${prefix}/${entry.name}` : entry.name;
    try {
      found.push({ caseId, ...JSON.parse(await readFile(join(directory, caseId, "case.json"), "utf8")) as Omit<Case, "caseId"> });
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
      found.push(...await discover(directory, caseId));
    }
  }
  return found.sort((a, b) => a.caseId.localeCompare(b.caseId));
}
/** Materialize tree/ as a private record directory: directories 0700, files 0600. */
async function materialize(caseId: string, append: Case["append"]): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "runner-conformance-")));
  await chmod(root, 0o700);
  const tree = join(casesRoot, caseId, "tree");
  for (const relative of await files(tree)) {
    const target = join(root, relative);
    await mkdir(join(target, ".."), { recursive: true, mode: 0o700 });
    await cp(join(tree, relative), target);
    await chmod(target, 0o600);
  }
  // Very large inputs are generated, not stored: segments are appended to the copied file in order.
  for (const [relative, segments] of Object.entries(append ?? {})) {
    for (const segment of segments) {
      if ("text" in segment) await appendFile(join(root, relative), segment.text);
      else for (let left = segment.count; left > 0; left -= 1_000_000) await appendFile(join(root, relative), segment.repeat.repeat(Math.min(left, 1_000_000)));
    }
  }
  const chmodDirectories = async (directory: string): Promise<void> => {
    await chmod(directory, 0o700);
    for (const entry of await readdir(directory, { withFileTypes: true })) if (entry.isDirectory()) await chmodDirectories(join(directory, entry.name));
  };
  await chmodDirectories(root);
  return root;
}
/** Every file and directory below `directory` except the lock files, for before/after comparison. */
async function entries(directory: string): Promise<string[]> {
  return (await readdir(directory, { recursive: true })).map(String).filter(name => name !== "locks" && !name.startsWith("locks/")).sort();
}
const completeLines = (bytes: Buffer): string[] => {
  const end = bytes.lastIndexOf(10);
  return end < 0 ? [] : bytes.subarray(0, end).toString("utf8").split("\n");
};

/** Read records through a subscription until `count` arrive (accept) or until it fails (reject). */
async function drain<T>(open: (signal: AbortSignal) => AsyncIterable<T>, count: number | undefined): Promise<T[]> {
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), hangGuardMs), seen: T[] = [];
  try {
    if (count === 0) return seen;
    for await (const record of open(controller.signal)) {
      seen.push(record);
      if (seen.length === count) { controller.abort(); break; }
    }
    return seen;
  } finally { clearTimeout(timer); controller.abort(); }
}

type Observed = { [key: string]: unknown };
/** Every independent reading path of an operation; all of them must agree with the expectation. */
function paths(directory: string, operation: Operation, expected: Expect): Array<() => Promise<Observed>> {
  const wanted = expected.outcome === "accept" ? expected.records as number | undefined : undefined;
  const root = () => historyRoot(directory, false).then(value => value!);
  switch (operation.name) {
    case "read-job-records": return [
      async () => {
        const file = (await runFiles(await root())).find(entry => entry.runId === operation.runId);
        assert.ok(file, "run file is discoverable");
        return { terminal: (await scan(file)).result !== null };
      },
      async () => {
        const jobs = createJobRunner({ recordDirectory: directory, services: {} });
        return { records: (await drain(signal => jobs.subscribeRecords({ runId: operation.runId, signal }), wanted)).length };
      },
    ];
    case "read-conversation-records": return [
      async () => {
        const scanned = await readConversation(join(await root(), "conversations", `${operation.conversationId}.jsonl`), operation.conversationId, { services: {} });
        return { records: scanned.state.sequence, partialTail: scanned.partial };
      },
      async () => {
        const handle = await createConversationReader({ recordDirectory: directory }).getConversation({ conversationId: operation.conversationId });
        assert.ok(handle, "conversation is discoverable");
        return { records: (await drain(signal => handle.subscribeRecords({ signal }), wanted)).length };
      },
    ];
    case "read-job-results": return [async () => ({
      results: (await createJobRunner({ recordDirectory: directory, services: {} }).listRunResults({ jobId: operation.jobId })).length }) ];
    case "get-run-result": return [async () => ({
      jobId: (await createJobRunner({ recordDirectory: directory, services: {} }).getRunResult(operation.runId))?.jobId ?? null }) ];
    case "read-conversation-results": return [async () => {
      const listed = await createConversationReader({ recordDirectory: directory }).listConversations();
      const found = listed.find(entry => entry.conversationId === operation.conversationId);
      assert.ok(found, "conversation result file is listed");
      return { results: found.runCount };
    }];
    case "admit-job": return [async () => {
      await admitJob(await root(), operation.jobId);
      assert.ok((await stat(join(await root(), "results", "jobs", `${operation.jobId}.jsonl`))).isFile(), "results file exists after admission");
      return {};
    }];
    case "rebuild-job-results": return [async () => {
      const before = await entries(directory);
      try { await rebuildJobResults({ recordDirectory: directory, services: {} }, { jobId: operation.jobId }); }
      catch (cause) { assert.deepEqual(await entries(directory), before, "a rejected rebuild publishes nothing"); throw cause; }
      const text = await readFile(join(await root(), "results", "jobs", `${operation.jobId}.jsonl`), "utf8");
      const rows = text.split("\n").filter(line => line !== "").map(line => JSON.parse(line));
      return { results: rows.length, ...(Object.hasOwn(expected, "logCounts") ? { logCounts: rows.map(row => row.logCounts) } : {}) };
    }];
    case "rebuild-all-job-results": return [async () => {
      await rebuildJobResults({ recordDirectory: directory, services: {} });
      const names = await readdir(join(await root(), "results", "jobs"));
      return { resultFiles: names.filter(name => name.endsWith(".jsonl")).map(name => name.slice(0, -6)).sort() };
    }];
    case "job-run-id-taken": return [async () => ({ taken: await (await jobRunIdProbe(await root()))(operation.runId) })];
    default: throw new Error(`unknown operation ${operation.name}`);
  }
}
function errorClass(cause: unknown): string {
  if (RunnerError.is(cause)) return cause.code;
  if (cause instanceof AggregateError) for (const inner of cause.errors) if (RunnerError.is(inner)) return inner.code;
  return `UNEXPECTED:${String(cause)}`;
}

const ajv = new Ajv({ strict: true, allErrors: true });
addFormats(ajv);
const validators = new Map<string, ReturnType<Ajv["compile"]>>();
async function schema(name: string) {
  let validate = validators.get(name);
  if (!validate) { validate = ajv.compile(JSON.parse(await readFile(join(schemasRoot, `${name}.schema.json`), "utf8")) as object); validators.set(name, validate); }
  return validate;
}
/** Every complete line of an accepted file satisfies the exported JSON Schema for that file kind. */
async function checkSchemas(directory: string): Promise<void> {
  for (const relative of await files(directory)) {
    const [area, ...rest] = relative.split("/");
    const name = rest.join("/");
    if (name.startsWith(".")) continue;
    let validate;
    if (area === "jobs") validate = await schema("job-record");
    else if (area === "conversations") validate = await schema("conversation-record");
    else if (area === "results" && name.startsWith("jobs/")) validate = await schema("job-result");
    else if (area === "results" && name.startsWith("conversations/")) validate = await schema("conversation-result");
    else continue;
    const lines = completeLines(await readFile(join(directory, relative)));
    for (const [index, text] of lines.entries()) {
      const value = JSON.parse(text) as unknown;
      assert.ok(validate(value), `${relative}:${index + 1} ${JSON.stringify(validate.errors)}`);
    }
  }
}

const cases = await discover();
test("conformance cases cover every operation, with accepting and rejecting examples", () => {
  assert.ok(cases.length > 0);
  for (const name of ["read-job-records", "read-conversation-records", "read-job-results", "read-conversation-results", "admit-job", "job-run-id-taken", "get-run-result", "rebuild-job-results", "rebuild-all-job-results"]) {
    const group = cases.filter(entry => entry.operation.name === name);
    assert.ok(group.some(entry => entry.expect.outcome === "accept"), `${name} accepts`);
    // The name probe answers every tree: either free or taken.
    if (name !== "job-run-id-taken") assert.ok(group.some(entry => entry.expect.outcome === "reject"), `${name} rejects`);
  }
  assert.equal(new Set(cases.map(entry => entry.caseId)).size, cases.length);
});

for (const entry of cases) {
  test(`conformance ${entry.caseId}`, async t => {
    const directory = await materialize(entry.caseId, entry.append);
    t.after(() => rm(directory, { recursive: true, force: true }));
    const readers = paths(directory, entry.operation, entry.expect);
    if (entry.expect.outcome === "reject") {
      const wanted = entry.expect.errorClass;
      for (const read of readers) await assert.rejects(read(), (cause: unknown) => { assert.equal(errorClass(cause), wanted, String(cause)); return true; });
      return;
    }
    const { outcome, ...details } = entry.expect;
    void outcome;
    const observed = Object.assign({}, ...await Promise.all(readers.map(read => read())));
    assert.deepEqual(observed, details);
    if (entry.operation.name.startsWith("read-")) await checkSchemas(directory);
    if (entry.operation.name === "read-job-records" || entry.operation.name === "read-conversation-records") {
      const relative = (await files(directory)).find(name => /^(jobs|conversations)\//.test(name))!;
      assert.equal(completeLines(await readFile(join(directory, relative))).length, (details as { records: number }).records, "records equals the number of complete lines");
    }
  });
}
