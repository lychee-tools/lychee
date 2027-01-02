import assert from "node:assert/strict";
import crypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import { bindClient as bindUnauditedClient } from "../dist/client.js";
import { assertGmailAuditPayloads } from "./audit-schema.ts";
import { fetchClient as bindClient, gmailScope, installFetch, managedClient } from "./fetch-fixture.ts";
import { createGmailService, GmailAuditError, GmailError } from "@lychee-tools/service-gmail";
import type { GmailAuditEntry, GmailRequestRecord, GmailResponseRecord } from "@lychee-tools/service-gmail";
import { account, code, credentials, message, part, service, summary, thread } from "./fixtures.ts";

test("an internal unaudited local refusal needs neither audit entropy nor transport", async t => {
  const entropy = t.mock.method(crypto, "randomUUID", () => assert.fail("Unneeded audit entropy"));
  syncBuiltinESMExports();
  t.after(() => { entropy.mock.restore(); syncBuiltinESMExports(); });
  const unused = t.mock.fn(async () => assert.fail("Request must not read Gmail"));
  const client = bindUnauditedClient({ searchPage: unused, getThread: unused });
  await assert.rejects(client.search({ query: "" }), code("INVALID_REQUEST"));
  for (const threadId of [".", ".."]) await assert.rejects(client.thread({ threadId }), code("INVALID_REQUEST"));
  assert.equal(entropy.mock.callCount(), 0);
  assert.equal(unused.mock.callCount(), 0);
});

test("one logical paginated search produces one paired audit and preserves all results", async () => {
  let pages = 0;
  const requests: GmailRequestRecord[] = [], responses: GmailResponseRecord[] = [];
  const client = await bindClient(account, async () => {
    assert.equal(requests.length, 1, "request audit precedes the first fetch");
    return service({ searchThreads: async () => ++pages === 1 ? { threads: [summary("t1")], nextPageToken: "more" } : { threads: [summary("t2")] } });
  }, { record: async (entry) => {
    const { event, payload: record } = entry;
    if (event === "gmail.request") {
      await Promise.resolve();
      requests.push(record);
    }
    if (event === "gmail.response") {
      await Promise.resolve();
      responses.push(record);
    }
  } });
  const result = await client.search({ query: '"literal query"' });
  assert.equal(pages, 2); assert.equal(requests.length, 1); assert.equal(responses.length, 1);
  assertGmailAuditPayloads([{ event: "gmail.request", payload: requests[0] }, { event: "gmail.response", payload: responses[0] }]);
  assert.deepEqual(requests[0], { callId: responses[0].callId, operation: "search", request: { query: '"literal query"' } });
  assert.ok(responses[0].response.status === "completed");
  assert.deepEqual(responses[0].response.result, ["t1", "t2"].map(threadId => ({ threadId, messageCount: 1, subjects: ["Subject 0"] })));
  assert.equal(result[0].date, "date-0"); assert.equal(result[0].snippet, "Snippet 0");
  assert.doesNotMatch(JSON.stringify(responses), /Snippet 0|date-0|"snippet"|"date"/);
  assert.ok(responses[0].metadata.elapsedMs >= 0);
});

test("request/response hooks receive isolated copies", async () => {
  let query = "";
  const seen: GmailAuditEntry[] = [];
  const options = { record: async (entry: GmailAuditEntry) => {
    seen.push(structuredClone(entry));
    const { event, payload: record } = entry;
    if (event === "gmail.request") {
      if (record.operation === "search")
        record.request.query = "mutated";
      record.callId = "mutated";
    }
    if (event === "gmail.response") {
      if (record.operation === "thread" && record.response.status === "completed") {
        record.response.result[0].subject = "mutated";
        record.response.result[0].messageId = "mutated";
      }
    }
  } };
  const client = await bindClient(account, async () => service({ searchThreads: async (_account, input) => { query = input; return { threads: [] }; } }), options);
  options.record = () => { throw new Error("replaced recorder"); };
  assert.deepEqual(await client.search({ query: "original" }), []); assert.equal(query, "original");
  assert.deepEqual(seen.map(({ event }) => event), ["gmail.request", "gmail.response"]);
  assert.equal(seen[1].event, "gmail.response");
  assert.deepEqual(seen[1].payload.response, { status: "completed", result: [] });
  assertGmailAuditPayloads(seen);
  const result = await client.thread({ threadId: "t1" });
  assert.equal(result[0].text, "Full fixture body"); assert.equal(result[0].subject, ""); assert.equal(result[0].messageId, "m1");
});

test("thread audit keeps only message references while complete headers, bodies and long URLs return to the caller", async () => {
  const body = "Original body. ".repeat(20_000) + "https://carrier.example/?token=" + "private".repeat(2000) + "\nTAIL";
  const rows = [message({ ...part("text/plain", body), headers: [
    { name: "subject", value: "Shipment delivered" }, { name: "from", value: "sender@example.test" },
    { name: "to", value: account }, { name: "date", value: "2026-09-24" },
  ] }), message(part("text/plain", "Second complete body"), "m2")];
  const records: GmailResponseRecord[] = [];
  const client = await bindClient(account, async () => service({ getThread: async () => thread(rows) }),
    { record: async (entry) => { const { event, payload: record } = entry;  if (event === "gmail.response") { records.push(record); } } });
  const result = await client.thread({ threadId: "t1" }), record = records[0];
  assert.equal(result[0].text, body); assert.equal(result[0].from, "sender@example.test"); assert.equal(result[0].to, account);
  assert.equal(result[0].date, "2026-09-24"); assert.equal(result[1].text, "Second complete body");
  assert.ok(record.operation === "thread" && record.response.status === "completed");
  assert.deepEqual(record.response.result, [
    { messageId: "m1", threadId: "t1", subject: "Shipment delivered" },
    { messageId: "m2", threadId: "t1", subject: "" },
  ]);
  assert.doesNotMatch(JSON.stringify(record), /Original body|Second complete body|private|carrier\.example|sender@example|2026-09-24|"text"|"from"|"to"|"date"/);
  assert.ok(JSON.stringify(record).length < 1000);
});

for (const id of ["id/?#&%\u4e2d\u6587", "...", " .. ", "%2e"]) test(`audit preserves ${JSON.stringify(id)} verbatim without account or derived URLs`, async () => {
  const bound = "fixture+tag&?#/\u7528\u6237@example.test", records: GmailResponseRecord[] = [];
  await using client = await bindClient(bound, async () => service({ searchThreads: async () => ({ threads: [summary(id)] }),
    getThread: async (_account, input) => thread([message(part(), id, input)], input) }), { record: async ({ event, payload }) => {
    if (event === "gmail.request" && payload.operation === "thread") assert.deepEqual(payload.request, { threadId: id });
    if (event === "gmail.response") records.push(payload);
  } });
  await client.search({ query: "." }); await client.thread({ threadId: id });
  assert.equal(records.length, 2);
  for (const record of records) {
    assert.ok(record.response.status === "completed");
    assert.equal("account" in record, false); assert.equal(record.response.result[0].threadId, id);
    if (record.operation === "thread") assert.equal(record.response.result[0].messageId, id);
    assert.equal("url" in record.response.result[0], false);
  }
});

for (const operation of ["search", "thread"] as const) for (const phase of ["beforeRequest", "afterResponse"] as const) {
  test(`${operation} ${phase} audit failure stays distinct and never replays the read`, async t => {
    let loads = 0, reads = 0, before = 0, after = 0;
    const cause = new Error("PRIVATE_HOOK_ERROR");
    const scope = gmailScope(entry => {
      const { event, payload: record } = entry;
      if (event === "gmail.request") {
        before++;
        if (phase === "beforeRequest") {
          record.callId = "mutated";
          throw cause;
        }
      }
      if (event === "gmail.response") {
        after++;
        if (phase === "afterResponse") {
          record.callId = "mutated";
          throw cause;
        }
      }
      return Promise.resolve();
    });
    t.after(() => assert.rejects(scope[Symbol.asyncDispose](), { message: "Audit scope acknowledgement failed." }));
    await using client = await bindClient(account, async () => {
      loads++; const sdk = service();
      return { ...sdk, searchThreads: async (...args) => { reads++; return sdk.searchThreads(...args); },
        getThread: async (...args) => { reads++; return sdk.getThread(...args); } };
    }, { scope });
    await assert.rejects((operation === "search" ? client.search({ query: "q" }) : client.thread({ threadId: "t1" })), error => {
      assert.ok(error instanceof GmailAuditError); assert.equal(error.phase, phase); assert.equal(error.cause, cause);
      assert.notEqual(error.record.callId, "mutated"); assert.equal(error.record.operation, operation);
      if (phase === "afterResponse") {
        assert.ok("response" in error.record && error.record.response.status === "completed");
        assert.equal(error.record.response.result[0].threadId, "t1");
        assert.doesNotMatch(JSON.stringify(error.record), /Full fixture body|Snippet 0|"text"|"from"|"to"|"date"|"snippet"|"url"/);
      }
      assert.doesNotMatch(error.message, /PRIVATE/); return true;
    });
    assert.deepEqual(scope.auditFailure, { source: "gmail", cause });
    assert.equal(before, 1); assert.equal(after, phase === "beforeRequest" ? 0 : 1);
    assert.equal(loads, phase === "beforeRequest" ? 0 : 1); assert.equal(reads, phase === "beforeRequest" ? 0 : 1);
  });
}

test("read failure plus response-audit failure retains the safe failed response without partial data", async t => {
  let reads = 0;
  const cause = new Error("PRIVATE_LOG_FAILURE");
  const scope = gmailScope(async ({ event }) => { if (event === "gmail.response") throw cause; });
  t.after(() => assert.rejects(scope[Symbol.asyncDispose](), { message: "Audit scope acknowledgement failed." }));
  await using client = await bindClient(account, async () => service({ searchThreads: async () => {
    if (++reads === 1) return { threads: [summary()], nextPageToken: "more" };
    throw new Error("PRIVATE_NETWORK fake-secret");
  } }), { scope });
  await assert.rejects(client.search({ query: "q" }), error => {
    assert.ok(error instanceof GmailAuditError); assert.ok("response" in error.record);
    assert.deepEqual(error.record.response, { status: "failed", error: { code: "READ_FAILED", message: new GmailError("READ_FAILED").message } });
    assert.doesNotMatch(JSON.stringify(error.record), /PRIVATE_NETWORK|fake-secret|threadId/); return true;
  });
  assert.equal(reads, 2);
  assert.deepEqual(scope.auditFailure, { source: "gmail", cause });
});

test("invalid request produces only a failure audit, without accessing input getters or starting fetch", async () => {
  const records: GmailResponseRecord[] = [];
  let before = 0, getters = 0;
  const client = await bindClient(account, async () => assert.fail("no SDK initialization"), { record: async (entry) => {
    const { event, payload: record } = entry;
    if (event === "gmail.request") {
      before++;
    }
    if (event === "gmail.response") {
      records.push(record);
    }
  } });
  await assert.rejects(client.search({ get query() { getters++; return "secret"; } }), code("INVALID_REQUEST"));
  await assert.rejects(client.thread({ threadId: "" }), code("INVALID_REQUEST"));
  assert.equal(before, 0); assert.equal(getters, 0);
  assertGmailAuditPayloads(records.map(payload => ({ event: "gmail.response", payload })));
  assert.equal(new Set(records.map(record => record.callId)).size, 2);
  assert.ok(records.every(record => record.response.status === "failed" && record.response.error.code === "INVALID_REQUEST"));
});

for (const threadId of [".", ".."]) test(`thread ${JSON.stringify(threadId)} emits only a safe failed response and waits for its ACK`, async () => {
  const fetch = installFetch(() => assert.fail("Invalid input must not fetch OAuth or Gmail"));
  const gate = Promise.withResolvers<void>(), entries: GmailAuditEntry[] = [];
  await using client = await managedClient(createGmailService({ credentials }), async entry => {
    entries.push(entry);
    if (entry.event === "gmail.response") await gate.promise;
  });
  const error = new GmailError("INVALID_REQUEST");
  let settled = false;
  const rejected = assert.rejects(client.thread({ threadId }), error)
    .finally(() => { settled = true; });
  // Inspect settlement after a turn while the response acknowledgement is still pending.
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false);
  } finally {
    gate.resolve();
    await rejected;
  }
  assert.equal(fetch.mock.callCount(), 0);
  assertGmailAuditPayloads(entries);
  assert.equal(entries.length, 1);
  const [entry] = entries;
  assert.equal(entry.event, "gmail.response");
  assert.equal(entry.payload.operation, "thread");
  assert.deepEqual(entry.payload.response, { status: "failed", error: { code: error.code, message: error.message } });
});

test("concurrent calls keep unique identities, correct operations, and independent complete responses", async () => {
  const requests: GmailRequestRecord[] = [], responses: GmailResponseRecord[] = [];
  const record = async (entry: GmailAuditEntry) => {
    const { event, payload: record } = entry;
    if (event === "gmail.request") {
      requests.push(record);
    }
    if (event === "gmail.response") {
      responses.push(record);
    }
  };
  const client = await bindClient(account, async () => service(), { record });
  await Promise.all([client.search({ query: "first" }), client.thread({ threadId: "t1" }), client.search({ query: "second" })]);
  assert.equal(new Set(requests.map(record => record.callId)).size, 3);
  for (const request of requests) {
    const response = responses.find(record => record.callId === request.callId)!;
    assert.equal("account" in request || "account" in response, false); assert.equal(response.operation, request.operation); assert.equal(response.response.status, "completed");
  }
});
