import assert from "node:assert/strict";
import test from "node:test";
import { Compile } from "typebox/compile";
import Ajv from "ajv";
import { createGmailService, gmailSearchRequestSchema, gmailThreadRequestSchema,
  gmailSearchResponseSchema, gmailThreadResponseSchema, gmailRequestRecordSchema, gmailResponseRecordSchema } from "@lychee-tools/service-gmail";
import { assertGmailAuditPayloads } from "./audit-schema.ts";
import { fetchClient as bindClient } from "./fetch-fixture.ts";
import { account, code, credentials, message, part, service, summary, thread } from "./fixtures.ts";

test("pure Agent declarations share the full public business schemas and only expose read methods", async () => {
  const module = createGmailService({ credentials });
  assert.equal(createGmailService({ credentials }).operations, module.operations);
  assert.deepEqual(Object.keys(module), ["description", "clientFactory", "operations", "audits"]);
  assert.ok(module.description.trim() && module.description.isWellFormed());
  assert.match(module.description, /host-bound mailbox/);
  assert.ok(Object.isFrozen(module));
  assert.deepEqual(Object.entries(module.operations).map(([name, m]) => [name, m.kind]), [["search", "read"], ["thread", "read"]]);
  assert.equal(module.operations.search.inputSchema, gmailSearchRequestSchema); assert.equal(module.operations.thread.inputSchema, gmailThreadRequestSchema);
  assert.equal(module.operations.search.outputSchema, gmailSearchResponseSchema); assert.equal(module.operations.thread.outputSchema, gmailThreadResponseSchema);
  assert.ok(Object.isFrozen(gmailThreadResponseSchema.items));
  let loads = 0;
  const client = await bindClient(account, async () => { loads++; return service(); });
  assert.equal(loads, 0); assert.deepEqual(Object.keys(client), ["search", "thread"]);
  const summaries = await client.search({ query: "literal" }), messages = await client.thread({ threadId: "t1" });
  assert.ok(Compile(gmailSearchResponseSchema).Check(summaries)); assert.ok(Compile(gmailThreadResponseSchema).Check(messages));
  const ref = { threadId: summaries[0].threadId, messageCount: summaries[0].messageCount, subjects: summaries[0].subjects };
  assert.equal(Compile(gmailSearchResponseSchema).Check([ref]), false);
  const withoutBody = { messageId: messages[0].messageId, threadId: messages[0].threadId, subject: messages[0].subject };
  assert.equal(Compile(gmailThreadResponseSchema).Check([withoutBody]), false);
  assert.ok(Compile(gmailThreadResponseSchema).Check([{ ...messages[0], date: "Tue, 1 Jan (local)", from: "Original Name <address>" }]));
});

test("one closed business object is captured before awaiting audit; hostile input has zero getter/proxy execution", async () => {
  let traps = 0, loads = 0, seen = "";
  const gate = Promise.withResolvers<void>();
  const client = await bindClient(account, async () => { loads++; return service({ searchThreads: async (_account, query) => { seen = query; return { threads: [] }; } }); },
    { record: async ({ event }) => { if (event === "gmail.request") { await (gate.promise); } } });
  const proxy = new Proxy({ query: "private" }, { ownKeys() { traps++; throw new Error("trap"); }, getPrototypeOf() { traps++; throw new Error("trap"); } });
  for (const value of ["old string", {}, [], null, { query: "" }, { query: " " }, { query: "\ud800" }, { query: 1 },
    { query: "x", account }, { query: "x", cursor: "next" }, { query: "x", timeoutMs: 1 }, proxy,
    { get query() { traps++; return "private"; } }, Object.defineProperty({}, "query", { value: "x" }), { query: "x", [Symbol("extra")]: 1 }]) {
    await assert.rejects(Reflect.apply(client.search, client, [value]), code("INVALID_REQUEST"));
  }
  const threadProxy = new Proxy({ threadId: "t1" }, { getPrototypeOf() { traps++; throw new Error("trap"); } });
  await assert.rejects(client.thread(threadProxy), code("INVALID_REQUEST"));
  await assert.rejects(client.thread({ get threadId() { traps++; return "t1"; } }), code("INVALID_REQUEST"));
  await assert.rejects(Reflect.apply(client.search, client, [{ query: "x" }, {}]), code("INVALID_REQUEST"));
  assert.equal(loads, 0); assert.equal(traps, 0);
  const input = { query: "original" }, pending = client.search(input); input.query = "changed";
  gate.resolve(); await pending; assert.equal(seen, "original"); assert.equal(loads, 1);
});

test("business schemas describe shape; Gmail checks Unicode and nonblank values without normalizing headers or clipping text", async () => {
  const ajv = new Ajv({ strict: true });
  const schemas = [gmailSearchRequestSchema, gmailThreadRequestSchema, gmailSearchResponseSchema, gmailThreadResponseSchema];
  const checks = schemas.map(schema => { const compiled = Compile(schema); return [compiled.Check.bind(compiled), ajv.compile(schema)]; });
  const summaryRow = { threadId: " id/?#\u4e2d\u6587😀 ", messageCount: 1, subjects: [""], date: "Tue, local date", snippet: "" };
  const row = { messageId: " m/?#\u4e2d\u6587😀 ", threadId: summaryRow.threadId, subject: "", from: "Original name <not normalized>",
    to: "", date: summaryRow.date, text: "Evidence 😀\n" + "x".repeat(1_000_000) };
  const samples = ["", " \t\n", "\ud800", "\udc00", "x\udc00", "\ud800x", "😀\udc00", "\ud800😀", "😀", " \n\u539f\u6587😀 "];
  const idle = await bindClient(account, async () => assert.fail("Invalid inputs must not start fetch"));
  for (const value of samples) {
    const valid = value.isWellFormed() && !!value.trim();
    for (const check of checks[0]) assert.equal(check({ query: value }), value.length > 0);
    for (const check of checks[1]) assert.equal(check({ threadId: value }), value.length > 0);
    for (const check of checks[2]) assert.equal(check([{ ...summaryRow, threadId: value }]), value.length > 0);
    for (const check of checks[3]) assert.equal(check([{ ...row, text: value }]), value.length > 0);
    if (!valid) {
      await assert.rejects(idle.search({ query: value }), code("INVALID_REQUEST"));
      await assert.rejects(idle.thread({ threadId: value }), code("INVALID_REQUEST"));
    }
  }
  for (const bad of samples.filter(value => !value.isWellFormed() || !value.trim())) {
    const invalidIdentity = await bindClient(account, async () => service({
      searchThreads: async () => ({ threads: [summary(bad)] }),
      getThread: async () => thread([message(part(), bad)]),
    }));
    await assert.rejects(invalidIdentity.search({ query: "synthetic" }), code("INVALID_RESPONSE"));
    await assert.rejects(invalidIdentity.thread({ threadId: "t1" }), code("INVALID_RESPONSE"));
  }
  for (const bad of samples.filter(value => !value.isWellFormed())) {
    for (const field of ["subject", "date", "snippet"]) {
      const row = summary();
      if (field === "snippet") row.messages[0].snippet = bad;
      else row.messages[0].payload.headers.find(h => h.name.toLowerCase() === field)!.value = bad;
      const invalid = await bindClient(account, async () => service({ searchThreads: async () => ({ threads: [row] }) }));
      await assert.rejects(invalid.search({ query: "synthetic" }), code("INVALID_RESPONSE"));
    }
    for (const name of ["subject", "from", "to", "date"]) {
      const invalid = await bindClient(account, async () => service({ getThread: async () =>
        thread([message({ ...part(), headers: [{ name, value: bad }] })]) }));
      await assert.rejects(invalid.thread({ threadId: "t1" }), code("INVALID_RESPONSE"));
    }
  }
  for (const check of checks[3]) assert.equal(check([row]), true, "Large complete body remains valid");
  const full = await bindClient(account, async () => service({ getThread: async () => thread([message({ ...part("text/plain", row.text),
    headers: ["subject", "from", "to", "date"].map(name => ({ name, value: row[name as keyof typeof row] })) })]) }));
  const parsed = await full.thread({ threadId: "t1" });
  assert.equal(parsed[0].text, row.text); assert.equal(parsed[0].from, row.from); assert.equal(parsed[0].date, row.date);
  for (const check of checks[3]) assert.equal(check(parsed), true);
  for (const value of ["", " \t\n"]) {
    const empty = await bindClient(account, async () => service({ getThread: async () => thread([message(part("text/plain", value))]) }));
    await assert.rejects(empty.thread({ threadId: "t1" }), code("READ_FAILED"));
  }
});

test("public audit schemas retain non-UUID IDs and existing constraints, not business bodies", () => {
  const { audits } = createGmailService({ credentials });
  assert.deepEqual(Object.keys(audits).sort(), ["gmail.request", "gmail.response"]);
  assert.equal(audits["gmail.request"].payloadSchema, gmailRequestRecordSchema);
  assert.equal(audits["gmail.response"].payloadSchema, gmailResponseRecordSchema);
  assert.ok(Object.isFrozen(audits));
  for (const event of Object.values(audits)) {
    assert.ok(event.description.trim() && event.description.isWellFormed());
    assert.ok(Object.isFrozen(event));
  }

  const request = { callId: "mail-old", operation: "search", request: { query: " q " } };
  const response = { callId: "mail-old-thread", operation: "thread", metadata: { elapsedMs: 0.5 },
    response: { status: "completed", result: [{ messageId: " id ", threadId: " thread ", subject: "" }] } };
  assertGmailAuditPayloads([{ event: "gmail.request", payload: request }, { event: "gmail.response", payload: response }]);
  assert.equal(Compile(gmailResponseRecordSchema).Check({ ...response, response: { ...response.response,
    result: [{ ...response.response.result[0], text: "PRIVATE" }] } }), false);
});
