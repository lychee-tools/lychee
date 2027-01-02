import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import { Compile } from "typebox/compile";
import { createAuditScope, createClient } from "@lychee-tools/contract";
import { createFileSystemService, FileSystemError, type FileSystemAuditEntry, type FileSystemErrorCode } from "@lychee-tools/service-file-system";
import { createDirectoryIo } from "../dist/create-directory.js";
import { compileAuditSchemas } from "./audit-schema.ts";

const supported = process.platform === "darwin" || process.platform === "linux";
const posix = { skip: !supported };
const epoch = "2026-12-18T12:10:22.601066869Z";
const rejects = (code: FileSystemErrorCode) => (error: unknown): boolean => error instanceof FileSystemError && error.code === code;
const present = (path: string) => lstat(path).then(() => true, (error: NodeJS.ErrnoException) => {
  if (error.code === "ENOENT") return false;
  throw error;
});
async function temp(t: TestContext) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "lychee-file-system-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "lychee-file-system-"));
  const resources = new AsyncDisposableStack();
  resources.defer(() => rm(root, { recursive: true, force: true }));
  t.after(() => resources.disposeAsync());
  const service = createFileSystemService(root);
  const conforms = compileAuditSchemas(service.audits);
  const scope = resources.use(createAuditScope({ async record(_, entry) { assert.ok(conforms(entry), JSON.stringify(entry)); } }));
  const client = resources.use(await createClient({ service, scope, source: "files" }));
  return { root, service, client };
}
function parseNanos(time: string) {
  assert.match(time, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{9}Z$/u);
  return BigInt(Date.parse(`${time.slice(0, 19)}Z`)) * 1_000_000n + BigInt(time.slice(20, 29));
}

test("rejects invalid host roots and reports unsupported platforms", async t => {
  for (const path of ["", "relative", "/bad\0root", "/bad\ud800root"]) {
    assert.throws(() => createFileSystemService(path), rejects("INVALID_REQUEST"));
  }
  const root = await temp(t);
  if (!supported) {
    assert.throws(() => createFileSystemService(root), rejects("UNSUPPORTED_PLATFORM"));
    return;
  }
  assert.throws(() => createFileSystemService(join(root, "missing")), rejects("NOT_FOUND"));
  await writeFile(join(root, "file"), "contents");
  await symlink("file", join(root, "file-link"));
  await symlink("missing", join(root, "dangling"));
  assert.throws(() => createFileSystemService(join(root, "file")), rejects("INVALID_REQUEST"));
  assert.throws(() => createFileSystemService(join(root, "file-link")), rejects("INVALID_REQUEST"));
  assert.throws(() => createFileSystemService(join(root, "dangling")), rejects("NOT_FOUND"));
});

test("accepts a root reached through a symlinked ancestor", posix, async t => {
  const parent = await temp(t);
  await mkdir(join(parent, "actual", "chosen"), { recursive: true });
  await writeFile(join(parent, "actual", "chosen", "entry"), "contents");
  await symlink("actual", join(parent, "alias"));
  const service = createFileSystemService(join(parent, "alias", "chosen"));
  await using scope = createAuditScope({ async record() {} });
  await using client = await createClient({ service, scope, source: "files" });
  assert.deepEqual((await client.list({ path: "" })).map(({ path }) => path), ["entry"]);
});

test("pins a symlink root at construction even when the original link is retargeted", posix, async t => {
  const parent = await temp(t);
  const first = join(parent, "first"), second = join(parent, "second"), alias = join(parent, "alias");
  await mkdir(first);
  await mkdir(second);
  await writeFile(join(first, "original"), "first");
  await writeFile(join(second, "different"), "second");
  await symlink("first", alias);
  const service = createFileSystemService(alias);
  await rm(alias);
  await symlink("second", alias);

  const records: FileSystemAuditEntry[] = [];
  const conforms = compileAuditSchemas(service.audits);
  await using scope = createAuditScope({ async record(_, entry) { assert.ok(conforms(entry)); records.push(entry); } });
  await using client = await createClient({ service, scope, source: "files" });
  const [original] = await client.list({ path: "" });
  assert.equal(original.path, "original");
  const moved = await client.move({ path: original.path, ctime: original.ctime, destination: "moved" });
  assert.equal(moved.path, "moved");
  assert.deepEqual(await readdir(first), ["moved"]);
  assert.deepEqual(await readdir(second), ["different"]);
  assert.ok(!JSON.stringify(records).includes(parent));
});

test("enforces path, timestamp, and closed data-object validation before audit or I/O", posix, async t => {
  const { service } = await fixture(t);
  await using scope = createAuditScope({ async record() { assert.fail("invalid requests are not audited"); } });
  await using client = await createClient({ service, scope, source: "files" });
  for (const path of ["/absolute", "//absolute", "..", "x/../y", "x/.", "x//y", "x/", ".", "x\u0000", "x\u009d", "x\u200d", "x\ud800", "é".repeat(128)]) {
    await assert.rejects(client.list({ path }), rejects("INVALID_REQUEST"));
    await assert.rejects(client.delete({ path, ctime: epoch }), rejects("INVALID_REQUEST"));
    await assert.rejects(client.move({ path, ctime: epoch, destination: "valid" }), rejects("INVALID_REQUEST"));
    await assert.rejects(client.createDirectory({ path, parents: true }), rejects("INVALID_REQUEST"));
    await assert.rejects(client.move({ path: "valid", ctime: epoch, destination: path }), rejects("INVALID_REQUEST"));
  }
  await assert.rejects(client.delete({ path: "", ctime: epoch }), rejects("INVALID_REQUEST"));
  await assert.rejects(client.createDirectory({ path: "" }), error => {
    assert.ok(error instanceof FileSystemError);
    assert.equal(error.code, "INVALID_REQUEST");
    assert.equal(error.effects, undefined);
    assert.ok(!("effects" in error));
    return true;
  });
  await assert.rejects(client.createDirectory({ path: "", parents: true }), rejects("INVALID_REQUEST"));
  await assert.rejects(client.createDirectory({ path: "valid", get parents(): boolean { throw new Error("getter must not run"); } }), rejects("INVALID_REQUEST"));
  const extraCreation = { path: "valid", ctime: epoch };
  await assert.rejects(client.createDirectory(extraCreation), rejects("INVALID_REQUEST"));
  await assert.rejects(client.move({ path: "valid", ctime: epoch, destination: "" }), rejects("INVALID_REQUEST"));
  for (const ctime of ["2026-12-18T12:10:22.601Z", "2026-02-30T12:10:22.601066869Z", `${epoch}\n`]) {
    await assert.rejects(client.delete({ path: "valid", ctime }), rejects("INVALID_REQUEST"));
  }
  const extra = { path: "", root: "/secret" };
  await assert.rejects(client.list(extra), rejects("INVALID_REQUEST"));
  await assert.rejects(client.list({ get path(): string { throw new Error("getter must not run"); } }), rejects("INVALID_REQUEST"));
});

test("lists sorted, non-recursive metadata with the exact nanoseconds of bigint lstat", posix, async t => {
  const { root, service, client } = await fixture(t);
  const name = "résumé😀";
  await mkdir(join(root, "b"));
  await writeFile(join(root, "b", name), "contents");
  const beforeEpoch = new Date(-500);
  await utimes(join(root, "b", name), beforeEpoch, beforeEpoch);
  await writeFile(join(root, "A"), "secret");
  await symlink("missing", join(root, "c"));
  await writeFile(join(root, "unaddressable\u200d"), "hidden");
  execFileSync("mkfifo", [join(root, "pipe")]);
  const entries = await client.list({ path: "" });
  assert.deepEqual(entries.map(({ path, type, size }) => [path, type, size]), [
    ["A", "file", 6], ["b", "directory", null], ["c", "symlink", null], ["pipe", "other", null],
  ]);
  const children = await client.list({ path: "b" });
  assert.equal(children.length, 1);
  assert.equal(children[0].path.normalize("NFC"), `b/${name}`);
  assert.equal(children[0].size, 8);
  for (const { path, mtime, ctime } of [...entries, ...children]) {
    const stat = await lstat(join(root, path), { bigint: true });
    assert.equal(parseNanos(mtime), stat.mtimeNs);
    assert.equal(parseNanos(ctime), stat.ctimeNs);
  }
  assert.equal(Compile(service.operations.list.inputSchema).Check({ path: `b/${name}` }), true);
  assert.equal(Compile(service.operations.list.inputSchema).Check({ path: "b/../c" }), false);
  assert.equal(Compile(service.operations.list.outputSchema).Check(children), true);
  assert.deepEqual(Object.values(service.operations).map(op => op.kind), ["read", "write", "write", "write"]);
});

test("rejects symlink leaves and intermediate segments, including a destination parent", posix, async t => {
  const { root, client } = await fixture(t);
  const outside = await temp(t);
  await writeFile(join(outside, "outside"), "outside");
  await writeFile(join(root, "local"), "local");
  await symlink(outside, join(root, "escape"));
  await mkdir(join(root, "nested"));
  await symlink(join(outside, "outside"), join(root, "nested", "leaf"));
  const [{ ctime }] = await client.list({ path: "nested" });
  const local = (await client.list({ path: "" })).find(x => x.path === "local")!;
  for (const path of ["escape", "escape/outside", "nested/leaf"]) {
    await assert.rejects(client.list({ path }), rejects("INVALID_REQUEST"));
    await assert.rejects(client.delete({ path, ctime }), rejects("INVALID_REQUEST"));
    await assert.rejects(client.move({ path, ctime, destination: "moved" }), rejects("INVALID_REQUEST"));
  }
  await assert.rejects(client.move({ path: "local", ctime: local.ctime, destination: "escape/new" }), rejects("INVALID_REQUEST"));
  await assert.rejects(client.move({ path: "local", ctime: local.ctime, destination: "nested/leaf" }), rejects("ALREADY_EXISTS"));
  assert.equal(await readFile(join(outside, "outside"), "utf8"), "outside");
  assert.equal(await present(join(outside, "new")), false);
});

test("rejects stale ctime for both writes even when file contents and mtime are unchanged", posix, async t => {
  const { root, client } = await fixture(t);
  const path = "file";
  await writeFile(join(root, path), "contents", { mode: 0o600 });
  const [before] = await client.list({ path: "" });
  await setTimeout(10);
  await chmod(join(root, path), 0o400);
  const [after] = await client.list({ path: "" });
  assert.notEqual(before.ctime, after.ctime);
  assert.equal(before.mtime, after.mtime);
  for (const operation of [() => client.delete({ path, ctime: before.ctime }),
    () => client.move({ path, ctime: before.ctime, destination: "new" })]) {
    await assert.rejects(operation, (error: unknown) => rejects("REVALIDATE")(error) && /re-list and revalidate/i.test(String(error)));
  }
  assert.equal(await readFile(join(root, path), "utf8"), "contents");
  assert.equal(await present(join(root, "new")), false);
});

test("moves a directory across parents and returns fresh metadata, rejecting an occupied destination", posix, async t => {
  const { root, client } = await fixture(t);
  await mkdir(join(root, "source"));
  await mkdir(join(root, "parent", "existing"), { recursive: true });
  await writeFile(join(root, "source", "child"), "child");
  await writeFile(join(root, "parent", "file"), "preserved");
  const [source] = await client.list({ path: "" }).then(entries => entries.filter(x => x.path === "source"));
  const { path, ctime } = source;
  for (const destination of ["parent/existing", "parent/file", "source"]) {
    await assert.rejects(client.move({ path, ctime, destination }), rejects("ALREADY_EXISTS"));
  }
  await assert.rejects(client.move({ path, ctime, destination: "missing/new" }), rejects("NOT_FOUND"));
  await setTimeout(10);
  const destination = "parent/new";
  const moved = await client.move({ path, ctime, destination });
  assert.equal(moved.path, destination);
  assert.equal(moved.type, "directory");
  assert.notEqual(moved.ctime, ctime);
  assert.equal(parseNanos(moved.ctime), (await lstat(join(root, destination), { bigint: true })).ctimeNs);
  assert.equal(await readFile(join(root, destination, "child"), "utf8"), "child");
  assert.equal(await readFile(join(root, "parent", "file"), "utf8"), "preserved");
  assert.equal(await present(join(root, path)), false);
});

test("does not replace case or normalization aliases the volume resolves to existing names", posix, async t => {
  const { root, client } = await fixture(t);
  await writeFile(join(root, "Source"), "source");
  await writeFile(join(root, "Café"), "destination");
  const { ctime } = (await client.list({ path: "" })).find(x => x.path === "Source")!;
  const caseFolded = await present(join(root, "source"));
  const normalizes = await present(join(root, "Cafe\u0301"));
  if (caseFolded) {
    await assert.rejects(client.move({ path: "Source", ctime, destination: "source" }), rejects("ALREADY_EXISTS"));
    await assert.rejects(client.move({ path: "Source", ctime, destination: "CAFÉ" }), rejects("ALREADY_EXISTS"));
  } else t.diagnostic("Temporary volume is case-sensitive; case aliases are distinct names.");
  if (normalizes) {
    await assert.rejects(client.move({ path: "Source", ctime, destination: "Cafe\u0301" }), rejects("ALREADY_EXISTS"));
  } else t.diagnostic("Temporary volume does not resolve Unicode normalization aliases.");
  assert.equal(await readFile(join(root, "Source"), "utf8"), "source");
  assert.equal(await readFile(join(root, "Café"), "utf8"), "destination");
});

function setEnv(t: TestContext, key: string, value?: string) {
  const before = process.env[key];
  t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
  if (value === undefined) delete process.env[key]; else process.env[key] = value;
}

test("sends a file and a nonempty directory to the user Trash without overwriting a collision", posix, async t => {
  const { root, client } = await fixture(t);
  const home = await temp(t);
  const linux = process.platform === "linux";
  const data = join(home, "data");
  const trash = linux ? join(data, "Trash", "files") : join(home, ".Trash");
  const info = join(data, "Trash", "info");
  const path = `lychee-test-${randomUUID()} #%.txt`;
  setEnv(t, "HOME", home);
  setEnv(t, "XDG_DATA_HOME", data);
  await writeFile(join(root, path), "file");
  const [file] = await client.list({ path: "" });
  const stats = await lstat(join(root, path));
  assert.deepEqual(await client.delete(fileRequest(file)), { trashed: true });
  assert.equal(await present(join(root, path)), false);
  assert.equal((await lstat(join(trash, path))).ino, stats.ino);
  const record = linux ? await readFile(join(info, `${path}.trashinfo`), "utf8") : "";
  if (linux) {
    const [header, original, date, end] = record.split("\n");
    assert.equal(header, "[Trash Info]");
    assert.equal(decodeURIComponent(original.slice("Path=".length)), join(root, path));
    assert.match(original, /%20%23%25/);
    assert.match(date, /^DeletionDate=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/);
    assert.equal(end, "");
  }

  await mkdir(join(root, path));
  await writeFile(join(root, path, "child"), "child");
  const [directory] = await client.list({ path: "" });
  assert.deepEqual(await client.delete(fileRequest(directory)), { trashed: true });
  assert.equal(await present(join(root, path)), false);
  assert.equal(await readFile(join(trash, path), "utf8"), "file");
  const [tagged, ...rest] = (await readdir(trash)).filter(name => name !== path);
  assert.deepEqual(rest, []);
  assert.ok(tagged);
  assert.equal(await readFile(join(trash, tagged, "child"), "utf8"), "child");
  if (linux) {
    assert.equal(await readFile(join(info, `${path}.trashinfo`), "utf8"), record);
    assert.ok(await present(join(info, `${tagged}.trashinfo`)));
  }
});

test("Linux uses the default data home, preserves reservations, and cleans failed rename artifacts", { skip: process.platform !== "linux" }, async t => {
  const home = await temp(t);
  setEnv(t, "HOME", home);
  setEnv(t, "XDG_DATA_HOME", "relative-and-ignored");
  const trash = join(home, ".local", "share", "Trash");
  const info = join(trash, "info");
  const files = join(trash, "files");
  await mkdir(files, { recursive: true });
  await writeFile(join(files, "collision"), "untouched orphan");
  const { root, client } = await fixture(t);
  await writeFile(join(root, "collision"), "source");
  await client.delete(fileRequest((await client.list({ path: "" }))[0]));
  assert.equal(await readFile(join(files, "collision"), "utf8"), "untouched orphan");
  assert.equal(await present(join(info, "collision.trashinfo")), false);
  assert.equal((await readdir(info)).length, 1);
  // Renaming the parent into its own Trash descendant fails; only reservations are cleaned.
  const service = createFileSystemService(home);
  await using scope = createAuditScope({ async record() {} });
  await using nested = await createClient({ service, scope, source: "trash-parent" });
  const [parent] = await nested.list({ path: "" });
  await assert.rejects(nested.delete(fileRequest(parent)), rejects("IO_FAILED"));
  assert.equal((await readdir(info)).length, 1);
  assert.equal((await readdir(files)).length, 2);
});

test("rejects a symlink in the Trash path without moving the source", posix, async t => {
  const { root, client } = await fixture(t);
  const home = await temp(t);
  const other = await temp(t);
  setEnv(t, "HOME", home);
  setEnv(t, "XDG_DATA_HOME", home);
  await symlink(other, join(home, process.platform === "linux" ? "Trash" : ".Trash"));
  await writeFile(join(root, "item"), "source");
  await assert.rejects(client.delete(fileRequest((await client.list({ path: "" }))[0])), rejects("INVALID_REQUEST"));
  assert.equal(await readFile(join(root, "item"), "utf8"), "source");
  assert.deepEqual(await readdir(other), []);
});

function fileRequest({ path, ctime }: { path: string; ctime: string }) { return { path, ctime }; }

test("waits for audit before touching files and before reporting results; audits only safe evidence", posix, async t => {
  const { root, service, client } = await fixture(t);
  await writeFile(join(root, "source"), "private file contents");
  const [source] = await client.list({ path: "" });
  const before = Promise.withResolvers<void>();
  const after = Promise.withResolvers<void>();
  const responding = Promise.withResolvers<void>();
  const records: FileSystemAuditEntry[] = [];
  const conforms = compileAuditSchemas(service.audits);
  const auditPath = join(await temp(t), "audit.ndjson");
  await using log = await open(auditPath, "ax");
  await using scope = createAuditScope({
    async record(source, entry) {
      assert.ok(conforms(entry), JSON.stringify(entry));
      records.push(entry);
      if (entry.event === "file-system.request") await before.promise;
      else { responding.resolve(); await after.promise; }
      await log.appendFile(`${JSON.stringify({ source, entry })}\n`);
      await log.sync();
    },
  });
  await using audited = await createClient({ service, scope, source: "files" });
  let returned = false, released = false;
  let closing: Promise<void> | undefined;
  const moved = audited.move({ ...fileRequest(source), destination: "renamed" });
  void moved.then(() => { returned = true; }, () => {});
  try {
    assert.equal(records.length, 1);
    assert.equal(await present(join(root, "source")), true);
    assert.equal(await present(join(root, "renamed")), false);
    before.resolve();
    await Promise.race([responding.promise, moved]);
    assert.equal(await present(join(root, "renamed")), true);
    assert.equal(returned, false);
    closing = audited[Symbol.asyncDispose]().then(() => { released = true; });
    await assert.rejects(audited.list({ path: "" }), /Service client is closed/);
    assert.equal(released, false);
  } finally {
    before.resolve();
    after.resolve();
  }
  const result = await moved;
  await closing;
  assert.equal(released, true);
  assert.equal(scope.active, true);
  const callId = records[0].payload.callId;
  assert.deepEqual(records, [
    { event: "file-system.request", payload: { callId, operation: "move", path: "source", ctime: source.ctime, destination: "renamed" } },
    { event: "file-system.response", payload: { callId, operation: "move", status: "completed", ctime: result.ctime } },
  ]);
  await using sibling = await createClient({ service, scope, source: "sibling" });
  await assert.rejects(sibling.list({ path: "missing" }), rejects("NOT_FOUND"));
  assert.equal(scope.auditFailure, undefined);
  const request = records[2];
  assert.deepEqual(records[3], { event: "file-system.response", payload: { callId: request.payload.callId, operation: "list", status: "failed", code: "NOT_FOUND" } });
  const serialized = JSON.stringify(records);
  assert.ok(!serialized.includes(root));
  assert.ok(!serialized.includes("private file contents"));
  assert.deepEqual(records, JSON.parse(serialized));
  const stored = (await readFile(auditPath, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line) as {
    source: string; entry: FileSystemAuditEntry;
  });
  assert.deepEqual(stored, records.map((entry, index) => ({ source: index < 2 ? "files" : "sibling", entry })));
  assert.deepEqual(await service.summarizeAudit((async function* () {
    for (const { source, entry } of stored) if (source === "files") yield entry;
  })()), { created: 0, moved: 1, trashed: 0, uncertain: 0 });
});

test("fails closed on a request audit rejection and does not replay a write after a response audit rejection", posix, async t => {
  const { root, service, client } = await fixture(t);
  const path = "source";
  const destination = "destination";
  await writeFile(join(root, path), "contents");
  const [entry] = await client.list({ path: "" });
  const request = { path, ctime: entry.ctime, destination };
  const cause = new Error("audit unavailable");
  const requestEvents: string[] = [];
  const requestScope = createAuditScope({ record(_, { event }) { requestEvents.push(event); throw cause; } });
  t.after(() => assert.rejects(requestScope[Symbol.asyncDispose](), /Audit scope acknowledgement failed/));
  {
    await using first = await createClient({ service, scope: requestScope, source: "request-fault" });
    await assert.rejects(first.move(request), rejects("AUDIT_REQUEST_FAILED"));
    assert.deepEqual(requestEvents, ["file-system.request"]);
    assert.deepEqual(requestScope.auditFailure, { source: "request-fault", cause });
    assert.equal(await present(join(root, path)), true);
    assert.equal(await present(join(root, destination)), false);
  }
  const events: string[] = [];
  const responseScope = createAuditScope({
    async record(_, { event }) {
      events.push(event);
      if (event === "file-system.response") throw cause;
    },
  });
  t.after(() => assert.rejects(responseScope[Symbol.asyncDispose](), /Audit scope acknowledgement failed/));
  await using second = await createClient({ service, scope: responseScope, source: "response-fault" });
  await assert.rejects(second.move(request), rejects("AUDIT_RESPONSE_FAILED"));
  assert.deepEqual(responseScope.auditFailure, { source: "response-fault", cause });
  await assert.rejects(second.move(request), /Audit scope acknowledgement failed/);
  assert.deepEqual(events, ["file-system.request", "file-system.response"]);
  assert.equal(await present(join(root, path)), false);
  assert.equal(await readFile(join(root, destination), "utf8"), "contents");
});

test("createDirectory requires an existing parent unless requested to create missing ones", posix, async t => {
  const { root, service, client } = await fixture(t);
  const schema = Compile(service.operations.createDirectory.inputSchema);
  assert.ok(schema.Check({ path: "existing/new" }));
  assert.ok(schema.Check({ path: "missing/leaf", parents: true }));
  assert.ok(!schema.Check({ path: "" }) && !schema.Check({ path: "x", parents: "yes" }));
  await assert.rejects(client.createDirectory({ path: "missing/leaf" }), rejects("NOT_FOUND"));
  assert.equal(await present(join(root, "missing")), false);
  assert.deepEqual(await client.createDirectory({ path: "existing" }), { created: ["existing"] });
  assert.deepEqual(await client.createDirectory({ path: "existing/new", parents: false }), { created: ["existing/new"] });
  await assert.rejects(client.createDirectory({ path: "existing" }), rejects("ALREADY_EXISTS"));
  const result = await client.createDirectory({ path: "existing/new/next/leaf", parents: true });
  assert.deepEqual(result, { created: ["existing/new/next", "existing/new/next/leaf"] });
  assert.ok(Compile(service.operations.createDirectory.outputSchema).Check(result));
  assert.ok((await lstat(join(root, "existing/new/next/leaf"))).isDirectory());
  assert.deepEqual(await client.createDirectory({ path: "existing/new/next/leaf", parents: true }), { created: [] });
});

test("createDirectory rejects non-directories and never traverses symlinks", posix, async t => {
  const { root, client } = await fixture(t);
  const outside = await temp(t);
  await symlink(outside, join(root, "link"));
  await symlink("missing", join(root, "dangling"));
  await writeFile(join(root, "file"), "contents");
  for (const path of ["file", "link", "dangling"]) {
    await assert.rejects(client.createDirectory({ path }), rejects("ALREADY_EXISTS"));
    await assert.rejects(client.createDirectory({ path, parents: true }), rejects("INVALID_REQUEST"));
    for (const parents of [false, true]) {
      await assert.rejects(client.createDirectory({ path: `${path}/child`, parents }), rejects("INVALID_REQUEST"));
    }
  }
  assert.deepEqual(await readdir(outside), []);
  assert.equal(await readFile(join(root, "file"), "utf8"), "contents");
});

test("createDirectory detects case and normalization aliases when the volume resolves them", posix, async t => {
  const { root, client } = await fixture(t);
  await mkdir(join(root, "Cafe\u0301"));
  const [spelling] = await readdir(root);
  for (const alias of [spelling.toUpperCase(), spelling === spelling.normalize("NFC") ? spelling.normalize("NFD") : spelling.normalize("NFC")]) {
    if (alias === spelling || !await present(join(root, alias))) continue;
    await assert.rejects(client.createDirectory({ path: alias }), rejects("ALREADY_EXISTS"));
    await assert.rejects(client.createDirectory({ path: alias, parents: true }), rejects("ALREADY_EXISTS"));
    await assert.rejects(client.createDirectory({ path: `${alias}/child`, parents: true }), rejects("ALREADY_EXISTS"));
  }
  assert.deepEqual(await readdir(join(root, spelling)), []);
});

test("createDirectory does not claim a directory created by another caller", posix, async t => {
  const { root, client } = await fixture(t);
  const native = createDirectoryIo.mkdir;
  t.mock.method(createDirectoryIo, "mkdir", async (path: string) => {
    if (basename(path) === "other") await native(path);
    return native(path);
  });
  assert.deepEqual(await client.createDirectory({ path: "other/leaf", parents: true }), { created: ["other/leaf"] });
  assert.ok((await lstat(join(root, "other/leaf"))).isDirectory());
});

for (const code of ["EACCES", "EIO"]) test(`createDirectory reports partial failure evidence on ${code} without rollback`, posix, async t => {
  const { root, service } = await fixture(t);
  const entries: FileSystemAuditEntry[] = [];
  const conforms = compileAuditSchemas(service.audits);
  await using scope = createAuditScope({ async record(_, entry) { assert.ok(conforms(entry)); entries.push(entry); } });
  await using client = await createClient({ service, scope, source: "files" });
  const native = createDirectoryIo.mkdir;
  const call = t.mock.method(createDirectoryIo, "mkdir", async (path: string) => {
    if (basename(path) === "second") {
      if (code === "EIO") await native(path);
      throw Object.assign(new Error(`Private path: ${path}`), { code });
    }
    return native(path);
  });
  const path = "first/second/last";
  const expected = { created: ["first"], uncertain: code === "EIO" ? ["first/second"] : [] };
  await assert.rejects(client.createDirectory({ path, parents: true }), error => {
    assert.ok(error instanceof FileSystemError);
    assert.equal(error.code, "IO_FAILED");
    assert.match(error.message, /Created: 1 \("first"\)/u);
    if (code === "EIO") {
      assert.match(error.message, /Uncertain: 1 \("first\/second"\)/u);
      assert.match(error.message, /Check uncertain paths before retrying\./u);
    } else {
      assert.doesNotMatch(error.message, /Uncertain:/u);
    }
    assert.ok(!error.message.includes(root));
    assert.doesNotMatch(error.message, /Private path/u);
    const { effects } = error;
    assert.ok(effects);
    assert.deepEqual(effects, expected);
    assert.ok(!JSON.stringify(effects).includes(root));
    assert.ok(Object.isFrozen(effects));
    assert.ok(Object.isFrozen(effects.created));
    assert.ok(Object.isFrozen(effects.uncertain));
    assert.equal(Reflect.set(error, "effects", undefined), false);
    return true;
  });
  assert.equal(call.mock.callCount(), 2);
  assert.ok((await lstat(join(root, "first"))).isDirectory());
  assert.equal(await present(join(root, "first/second/last")), false);
  assert.equal(entries.length, 2);
  const callId = entries[0].payload.callId;
  assert.deepEqual(entries, [
    { event: "file-system.request", payload: { callId, operation: "createDirectory", path, parents: true } },
    { event: "file-system.response", payload: { callId, operation: "createDirectory", status: "failed", code: "IO_FAILED", effects: expected } },
  ]);
  assert.ok(entries.every(compileAuditSchemas(service.audits)));
});

test("createDirectory keeps large outcome messages within the Runner limit", posix, async t => {
  const { root, client } = await fixture(t);
  const segments = Array.from({ length: 20 }, (_, i) => `dir-${i}-${"a".repeat(20)}🙂`);
  const native = createDirectoryIo.mkdir;
  t.mock.method(createDirectoryIo, "mkdir", async (path: string) => {
    if (basename(path) === segments.at(-1)) throw Error(`Private path: ${path}`);
    return native(path);
  });
  await assert.rejects(client.createDirectory({ path: segments.join("/"), parents: true }), error => {
    assert.ok(error instanceof FileSystemError);
    assert.equal(error.code, "IO_FAILED");
    assert.ok(error.message.length <= 1024);
    assert.ok(error.message.isWellFormed());
    assert.match(error.message, /Created: 19 \(/u);
    assert.ok(error.message.includes(JSON.stringify(segments[0])));
    assert.match(error.message, /and \d+ more\)\. Uncertain: 1\./u);
    assert.match(error.message, /Check uncertain paths before retrying\.$/u);
    assert.ok(!error.message.includes(root));
    return true;
  });
});

test("createDirectory audit acknowledgements gate the write and preserve confirmed evidence", posix, async t => {
  const { root, service } = await fixture(t);
  const requestScope = createAuditScope({ async record() { throw new Error("request audit unavailable"); } });
  t.after(() => assert.rejects(requestScope[Symbol.asyncDispose](), /Audit scope acknowledgement failed/));
  {
    await using requests = await createClient({ service, scope: requestScope, source: "request-fault" });
    await assert.rejects(requests.createDirectory({ path: "before" }), {
      code: "AUDIT_REQUEST_FAILED", message: new FileSystemError("AUDIT_REQUEST_FAILED").message,
    });
    assert.equal(await present(join(root, "before")), false);
  }
  const entries: FileSystemAuditEntry[] = [];
  const conforms = compileAuditSchemas(service.audits);
  const responseScope = createAuditScope({
    async record(_, entry) {
      assert.ok(conforms(entry));
      entries.push(entry);
      if (entry.event === "file-system.response") {
        assert.equal(entry.payload.operation, "createDirectory");
        entry.payload.effects.created.push("not-ours");
        throw new Error("response audit unavailable");
      }
    },
  });
  t.after(() => assert.rejects(responseScope[Symbol.asyncDispose](), /Audit scope acknowledgement failed/));
  await using responses = await createClient({ service, scope: responseScope, source: "response-fault" });
  await assert.rejects(responses.createDirectory({ path: "after" }), error => {
    assert.ok(error instanceof FileSystemError);
    assert.match(error.message, /Created: 1 \("after"\)/u);
    assert.doesNotMatch(error.message, /not-ours/u);
    assert.equal(error.code, "AUDIT_RESPONSE_FAILED");
    assert.deepEqual(error.effects, { created: ["after"], uncertain: [] });
    return true;
  });
  assert.deepEqual(await readdir(root), ["after"]);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].payload.callId, entries[1].payload.callId);
  assert.equal(entries[1].event, "file-system.response");
  assert.equal(entries[1].payload.status, "completed");
});

test("does not use a replacement directory at the configured root path", posix, async t => {
  const parent = await temp(t);
  const root = join(parent, "root");
  await mkdir(root);
  const service = createFileSystemService(root);
  await using scope = createAuditScope({ async record() {} });
  await using client = await createClient({ service, scope, source: "files" });
  await rename(root, join(parent, "original"));
  await mkdir(root);
  await assert.rejects(client.list({ path: "" }), rejects("REVALIDATE"));
});
