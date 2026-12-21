import assert from "node:assert/strict";
import test from "node:test";
import { GmailError } from "@lychee-tools/service-gmail";
import { account, code, message, part, service, summary, thread } from "./fixtures.ts";
import { client as bindClient } from "./fetch-fixture.ts";

test("search reads every page, preserves literal queries and retains maximum duplicate counts", async () => {
  const pages = [
    { threads: [summary("t1"), summary("t2")], nextPageToken: "next" },
    { threads: [summary("t1", 3), summary("t3")], nextPageToken: "final" },
    { threads: [] },
  ];
  const calls: unknown[][] = [];
  const client = await bindClient(account, service({ searchThreads: async (...args) => { calls.push(args); return pages.shift(); } }));
  const query = '-label:spam "ORD/1"; echo literal --download';
  const result = await client.search({ query: query });
  assert.deepEqual(calls, [[account, query, 50, undefined], [account, query, 50, "next"], [account, query, 50, "final"]]);
  assert.deepEqual(result, [
    { threadId: "t1", messageCount: 3, subjects: ["Subject 0"], date: "date-0", snippet: "Snippet 0" },
    ...["t2", "t3"].map(id => ({ threadId: id, messageCount: 1, subjects: ["Subject 0"], date: "date-0", snippet: "Snippet 0" })),
  ]);
});

test("only a fully ended empty search returns an empty array, including empty intermediate pages", async () => {
  let calls = 0;
  const client = await bindClient(account, service({ searchThreads: async () => ++calls === 1 ? { threads: [], nextPageToken: "more" } : { threads: [], nextPageToken: null } }));
  assert.deepEqual(await client.search({ query: "q" }), []); assert.equal(calls, 2);
});

test("subjects are deduplicated and optional summary headers default only when absent", async () => {
  const row = summary("t1", 2); row.messages[1].payload.headers[0].value = row.messages[0].payload.headers[0].value;
  const client = await bindClient(account, service({ searchThreads: async () => ({ threads: [row, { id: "t2", messages: [{ id: "m2", threadId: "t2" }] }] }) }));
  const result = await client.search({ query: "q" });
  assert.deepEqual(result[0].subjects, ["Subject 0"]); assert.equal(result[0].date, "date-1");
  assert.deepEqual(result[1], { threadId: "t2", messageCount: 1, subjects: [""], date: "", snippet: "" });
});

test("a later failed page and looping cursors reject the whole operation without retry", async () => {
  for (const failure of ["throw", "loop"] as const) {
    let count = 0;
    const client = await bindClient(account, service({ searchThreads: async () => {
      if (++count === 2 && failure === "throw") throw { message: "PRIVATE-DIAGNOSTIC", accessToken: "fake-secret" };
      return { threads: [summary()], nextPageToken: "same" };
    } }));
    await assert.rejects(client.search({ query: "q" }), code(failure === "throw" ? "READ_FAILED" : "INVALID_RESPONSE"));
    assert.equal(count, 2);
  }
});

test("malformed page structures, cursors and message identities fail closed", async () => {
  for (const reply of [null, [], { threads: null }, { threads: [summary("", 1)] }, { threads: [summary("t1", 0)] },
    { threads: [{ id: "t1", messages: [null] }] },
    { threads: [{ id: "t1", messages: [{ id: "m1", threadId: "another" }] }] },
    { threads: [{ id: "t1", messages: [{ id: "m1", threadId: "t1" }, { id: "m1", threadId: "t1" }] }] },
    ...[42, "\ud800", " "].map(nextPageToken => ({ threads: [], nextPageToken })),
    ...[{}, 123, "\ud800"].map(subject => ({ threads: [{ id: "t1", messages: [{ id: "m1", threadId: "t1", payload: { headers: [{ name: "Subject", value: subject }] } }] }] })),
  ]) {
    await assert.rejects((await bindClient(account, service({ searchThreads: async () => reply }))).search({ query: "q" }), code("INVALID_RESPONSE"));
  }
});

test("thread projects only safe message fields, never downloads attachments, and fetches on every call", async () => {
  const raw = thread([message({ ...part(), headers: [{ name: "Subject", value: "Fixture" }, { name: "From", value: "shop@example.test" }] })]);
  Object.assign(raw, { accessToken: "fake-secret" });
  Object.assign(raw.messages[0] as object, { private: "fake-secret" });
  const calls: unknown[][] = [];
  const client = await bindClient(account, service({ getThread: async (...args) => { calls.push(args); return raw; } }));
  const result = await client.thread({ threadId: "t1" });
  assert.deepEqual(result, [{ messageId: "m1", threadId: "t1", subject: "Fixture", from: "shop@example.test", to: "", date: "", text: "Full fixture body" }]);
  result[0].text = "caller changed";
  assert.equal((await client.thread({ threadId: "t1" }))[0].text, "Full fixture body");
  assert.deepEqual(calls, [[account, "t1", false], [account, "t1", false]]);
  assert.doesNotMatch(JSON.stringify(result), /fake-secret/);
});

test("thread rejects wrong, missing and duplicate identities or empty message arrays", async () => {
  for (const raw of [null, [], {}, thread([], "t1"), thread([message()], "other"), thread([message(), message()]),
    thread([message(part(), "", "t1")]), thread([message(part(), "m1", "other")]),
    thread([{ id: "m1", payload: part() }]), { id: "t1", messages: null },
  ]) await assert.rejects((await (await bindClient(account, service({ getThread: async () => raw })))).thread({ threadId: "t1" }), code("INVALID_RESPONSE"));
});

test("Fetch errors are sanitized without trusting upstream error types, codes or causes", async () => {
  for (const error of [new Error("PRIVATE-DIAGNOSTIC"), Object.assign(new GmailError("INVALID_REQUEST"), { message: "fake-secret", cause: "PRIVATE-DIAGNOSTIC" }), null]) {
    const client = await bindClient(account, service({ getThread: async () => { throw error; } }));
    await assert.rejects(client.thread({ threadId: "t1" }), code("READ_FAILED"));
  }
});

test("concurrent searches have separate pagination state", async () => {
  const calls: string[] = [];
  const client = await bindClient(account, service({ searchThreads: async (_account, query, _max, cursor) => {
    calls.push(`${query}/${cursor ?? "start"}`);
    return cursor ? { threads: [summary(query)] } : { nextPageToken: `page-${query}` };
  } }));
  const outputs = await Promise.all([client.search({ query: "a" }), client.search({ query: "b" })]);
  assert.deepEqual(outputs.map(rows => rows[0].threadId), ["a", "b"]);
  assert.deepEqual(calls.sort(), ["a/page-a", "a/start", "b/page-b", "b/start"]);
});

test("invalid values and extra arguments fail before any fetch", async () => {
  const client = await bindClient(account, service({ searchThreads: async () => assert.fail("not called"), getThread: async () => assert.fail("not called") }));
  for (const args of [[], [undefined], [null], [7], [""], [" "], ["\ud800"], ["ok", "extra"], [{ query: "ok" }, "extra"], [{ threadId: "ok" }, "extra"]]) {
    for (const fn of [client.search, client.thread]) await assert.rejects(Reflect.apply(fn, undefined, args), code("INVALID_REQUEST"));
  }
});


test("large reply indices and bodies are retained without display-budget truncation", async () => {
  const rows = Array.from({ length: 100 }, (_, i) => message(part("text/plain", `body-${i} ` + "x".repeat(4000)), `m${i}`));
  const result = await (await bindClient(account, service({ getThread: async () => thread(rows) }))).thread({ threadId: "t1" });
  assert.equal(result.length, 100); assert.ok(result[99].text.endsWith("x".repeat(4000)));
});
