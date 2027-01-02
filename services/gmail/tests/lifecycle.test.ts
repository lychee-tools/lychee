import assert from "node:assert/strict";
import test from "node:test";
import { fetchClient as bindClient, gmailScope } from "./fetch-fixture.ts";
import { account, service, summary } from "./fixtures.ts";

for (const phase of ["beforeRequest", "refresh", "page", "afterResponse"] as const) test(`Gmail dispose waits ${phase}, full pagination and auditing without cancellation`, async () => {
  const entered = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>(); let pages = 0;
  const wait = async () => { entered.resolve(); await gate.promise; };
  const sdk = service({ async searchThreads() {
    pages++; if (phase === "page" && pages === 1) await wait();
    return { threads: [summary(`t${pages}`)], ...(pages === 1 ? { nextPageToken: "next" } : {}) };
  } });
  const client = await bindClient(account, async () => { if (phase === "refresh") await wait(); return sdk; },
    { record: phase === "beforeRequest" || phase === "afterResponse" ? async ({ event }) => { if (event === (phase === "beforeRequest" ? "gmail.request" : "gmail.response")) { await wait(); return; } } : undefined });
  const operation = client.search({ query: "fixture" }); await entered.promise;
  const closing = client[Symbol.asyncDispose](); assert.equal(closing, client[Symbol.asyncDispose]());
  let done = false; void closing.then(() => { done = true; });
  await assert.rejects(client.thread({ threadId: "t1" }), { message: "Service client is closed." }); assert.equal(done, false);
  gate.resolve(); assert.equal((await operation).length, 2); await closing; assert.equal(pages, 2);
});
test("Gmail reentrant dispose from synchronous beforeRequest waits for the admitted call and all audits", async () => {
  const before = Promise.withResolvers<void>(), io = Promise.withResolvers<void>(), after = Promise.withResolvers<void>();
  const reading = Promise.withResolvers<void>(), responding = Promise.withResolvers<void>();
  let closing: Promise<void> | undefined, disposed = false, calls = 0, hooks = 0, loads = 0;
  const sdk = service({ async searchThreads(_account, query) {
    assert.equal(query, "original query"); calls++;
    if (calls === 1) { reading.resolve(); await io.promise; }
    return { threads: [summary(`t${calls}`)], ...(calls === 1 ? { nextPageToken: "next" } : {}) };
  } });
  const client = await bindClient(account, async () => { loads++; return sdk; }, { record: async ({ event }) => {
    if (event === "gmail.request") {
      hooks++;
      closing = client[Symbol.asyncDispose]();
      void closing.then(() => { disposed = true; });
      {
        await (before.promise);
        return;
      }
    }
    if (event === "gmail.response") {
      responding.resolve();
      {
        await (after.promise);
        return;
      }
    }
  } });
  const input = { query: "original query" }, operation = client.search(input);
  assert.equal(hooks, 1, "input capture and the hook still run before the public call returns");
  input.query = "changed after invocation";
  assert.equal(closing, client[Symbol.asyncDispose]());
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(disposed, false, "dispose must include the operation which invoked its beforeRequest");
    assert.equal(loads, 0); assert.equal(calls, 0);
    before.resolve(); await reading.promise; assert.equal(disposed, false);
    io.resolve(); await responding.promise; assert.equal(disposed, false);
  } finally { before.resolve(); io.resolve(); after.resolve(); }
  assert.equal((await operation).length, 2); await closing;
  assert.equal(disposed, true); assert.equal(loads, 1); assert.equal(calls, 2);
  assert.equal(client[Symbol.asyncDispose](), closing);
});
test("Gmail response-only local rejection remains a business error under reentrant disposal", async () => {
  const gate = Promise.withResolvers<void>(); let closing: Promise<void> | undefined, disposed = false, responses = 0, loads = 0;
  const client = await bindClient(account, async () => { loads++; return service(); }, { record: async (entry) => {
    const { event, payload: record } = entry;
    if (event === "gmail.response") {
      responses++;
      assert.equal(record.response.status, "failed");
      closing = client[Symbol.asyncDispose]();
      void closing.then(() => { disposed = true; });
      {
        await (gate.promise);
        return;
      }
    }
  } });
  const rejected = assert.rejects(client.search({ query: " " }), { code: "INVALID_REQUEST" });
  assert.equal(responses, 1); assert.equal(closing, client[Symbol.asyncDispose]());
  try { await new Promise(resolve => setImmediate(resolve)); assert.equal(disposed, false); }
  finally { gate.resolve(); }
  await rejected; await closing;
  assert.equal(loads, 0); assert.equal(responses, 1); assert.equal(client[Symbol.asyncDispose](), closing);
});
test("only the scope reports an ACK fault on disposal; a caught read failure leaves it healthy", async t => {
  {
    await using scope = gmailScope();
    await using client = await bindClient(account, async () => service({ async searchThreads() { throw new Error("read failure"); } }), { scope });
    await assert.rejects(client.search({ query: "fixture" }), { code: "READ_FAILED" });
    assert.equal(scope.auditFailure, undefined);
  }
  const cause = new Error("audit failure");
  const scope = gmailScope(async ({ event }) => { if (event === "gmail.response") throw cause; });
  t.after(() => assert.rejects(scope[Symbol.asyncDispose](), { message: "Audit scope acknowledgement failed." }));
  await using client = await bindClient(account, async () => service(), { scope });
  await assert.rejects(client.thread({ threadId: "t1" }), { code: "AUDIT_FAILED", cause });
  assert.deepEqual(scope.auditFailure, { source: "gmail", cause });
});
