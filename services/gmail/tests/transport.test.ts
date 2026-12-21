import assert from "node:assert/strict";
import test from "node:test";
import { createGmailService, type GmailAuditEntry, type GmailCredentials } from "@lychee-tools/service-gmail";
import { code, credentials, summary, thread } from "./fixtures.ts";
import { installFetch, json, threadPath, token, tokenUrl } from "./fetch-fixture.ts";

const noop = async () => {};
const unauthorized = () => new Response("PRIVATE-DIAGNOSTIC fake-secret", { status: 401 });
const bearer = (init?: RequestInit) => new Headers(init?.headers).get("authorization");

test("first audited read exchanges the captured credentials and uses Gmail REST with correct projections", async () => {
  const calls: string[] = [], audit: GmailAuditEntry[] = [], id = "literal+/?#\u4e2d\u6587";
  const supplied: { -readonly [K in keyof GmailCredentials]: GmailCredentials[K] } = { ...credentials }, definition = createGmailService({ credentials: supplied });
  supplied.refreshToken = "changed";
  installFetch((url, init) => {
    assert.equal(audit.at(-1)?.event, "gmail.request");
    assert.equal(init?.redirect, "error"); assert.equal(init.cache, "no-store");
    if (url.href === tokenUrl) {
      calls.push("token"); assert.equal(init.method, "POST");
      assert.deepEqual(Object.fromEntries(init.body as URLSearchParams), {
        grant_type: "refresh_token", client_id: credentials.clientId,
        client_secret: credentials.clientSecret, refresh_token: credentials.refreshToken,
      });
      return token();
    }
    assert.equal(url.origin, "https://gmail.googleapis.com");
    assert.ok(!init.method || init.method === "GET"); assert.equal(bearer(init), "Bearer fake-access");
    if (url.pathname === threadPath) {
      calls.push("list");
      assert.equal(url.searchParams.get("q"), ' -label:spam "a+b/#\u4e2d\u6587" '); assert.equal(url.searchParams.get("maxResults"), "50");
      assert.equal(url.searchParams.has("pageToken"), false);
      return json({ threads: [{ id }] });
    }
    assert.equal(url.pathname, threadPath + "/" + encodeURIComponent(id));
    assert.equal(url.searchParams.get("format"), "full");
    if (url.searchParams.has("fields")) {
      calls.push("summary");
      assert.equal(url.searchParams.get("fields"), "id,messages(id,threadId,snippet,payload(headers(name,value)))");
      const row = summary(id);
      row.messages[0].payload.headers.push({ name: "subject", value: "Not the first header" });
      return json(row);
    }
    calls.push("thread");
    return json(thread([{ ...(thread().messages[0] as object), threadId: id }], id));
  });
  const a = await definition.createClient(async entry => { audit.push(entry); }), b = await definition.createClient(async entry => { audit.push(entry); });
  assert.deepEqual(calls, []);
  assert.deepEqual((await a.search({ query: ' -label:spam "a+b/#\u4e2d\u6587" ' }))[0].subjects, ["Subject 0"]);
  assert.equal((await b.thread({ threadId: id }))[0].text, "Full fixture body");
  assert.deepEqual(calls, ["token", "list", "summary", "thread"]);
  assert.equal(audit.length, 4); assert.equal(audit[0].payload.callId, audit[1].payload.callId);
  assert.doesNotMatch(JSON.stringify(audit), /fake-(client|secret|refresh|access)|"account"/);
});

test("refresh ahead of expiry is shared across clients, including the first concurrent refresh", async t => {
  let now = 1000, exchanges = 0;
  t.mock.method(performance, "now", () => now);
  const gate = Promise.withResolvers<void>();
  installFetch(async (url, init) => {
    if (url.href === tokenUrl) {
      exchanges++; if (exchanges === 1) await gate.promise;
      return token(`token-${exchanges}`, 120);
    }
    assert.equal(bearer(init), `Bearer token-${exchanges}`);
    return json({});
  });
  const service = createGmailService({ credentials }), first = await service.createClient(noop), second = await service.createClient(noop);
  const one = first.search({ query: "first" }), two = second.search({ query: "second" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(exchanges, 1); gate.resolve(); await Promise.all([one, two]);
  now += 59_999;
  await first.search({ query: "still reusable" }); assert.equal(exchanges, 1);
  now++;
  await Promise.all([first.search({ query: "soon expires" }), second.search({ query: "same refresh" })]);
  assert.equal(exchanges, 2);
});

for (const rejectRetry of [false, true]) test(`401 refreshes and retries the same request exactly once (retry rejected: ${rejectRetry})`, async () => {
  const audit: GmailAuditEntry[] = [];
  let exchanges = 0;
  const reads: string[] = [];
  installFetch((url, init) => {
    if (url.href === tokenUrl) return token(`token-${++exchanges}`);
    assert.equal(url.pathname, threadPath + "/t1");
    assert.equal(url.search, "?format=full");
    reads.push(bearer(init)!);
    return reads.length === 1 || rejectRetry ? unauthorized() : json(thread());
  });
  const client = await createGmailService({ credentials }).createClient(async entry => { audit.push(entry); });
  const read = client.thread({ threadId: "t1" });
  if (rejectRetry) await assert.rejects(read, code("READ_FAILED"));
  else assert.equal((await read)[0].text, "Full fixture body");
  assert.equal(exchanges, 2); assert.deepEqual(reads, ["Bearer token-1", "Bearer token-2"]);
  assert.deepEqual(audit.map(entry => entry.event), ["gmail.request", "gmail.response"]);
  assert.equal(audit[0].payload.callId, audit[1].payload.callId);
  assert.doesNotMatch(JSON.stringify(audit), /fake-(client|secret|refresh|access)|token-[12]|PRIVATE-DIAGNOSTIC|"account"/);
});

test("late 401 from a stale token does not discard another read's refreshed token", async () => {
  const firstEntered = Promise.withResolvers<void>(), firstReply = Promise.withResolvers<Response>();
  let exchanges = 0, reads = 0;
  installFetch((url, init) => {
    if (url.href === tokenUrl) return token(`token-${++exchanges}`);
    reads++;
    if (reads === 1) { firstEntered.resolve(); return firstReply.promise; }
    if (reads === 2) return unauthorized();
    assert.equal(bearer(init), "Bearer token-2");
    return json({});
  });
  const client = await createGmailService({ credentials }).createClient(noop);
  const stale = client.search({ query: "first" });
  await firstEntered.promise;
  try { await client.search({ query: "second" }); }
  finally { firstReply.resolve(unauthorized()); }
  await stale;
  assert.equal(exchanges, 2); assert.equal(reads, 4);
});

test("failed refresh is sanitized and shared, and later explicit reads can try again", async () => {
  const audit: GmailAuditEntry[] = [], gate = Promise.withResolvers<void>();
  let exchanges = 0, reads = 0;
  installFetch(async url => {
    if (url.href !== tokenUrl) { reads++; return json({}); }
    if (++exchanges !== 1) return token();
    await gate.promise;
    return new Response("PRIVATE-DIAGNOSTIC fake-secret fake-refresh", { status: 400 });
  });
  const client = await createGmailService({ credentials }).createClient(async entry => { audit.push(entry); });
  const rejects = Promise.all(["a", "b"].map(query => assert.rejects(client.search({ query }), code("READ_FAILED"))));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(exchanges, 1); gate.resolve(); await rejects;
  assert.equal(reads, 0);
  assert.doesNotMatch(JSON.stringify(audit), /fake-(client|secret|refresh|access)|PRIVATE-DIAGNOSTIC|"account"/);
  await client.search({ query: "later" }); assert.equal(exchanges, 2); assert.equal(reads, 1);
});

test("search fails closed when detail identity differs from the list; invalid JSON is an invalid response", async () => {
  let invalidJson = false;
  installFetch(url => {
    if (url.href === tokenUrl) return token();
    if (url.pathname === threadPath) return json({ threads: [{ id: "listed" }] });
    return invalidJson ? new Response("PRIVATE-DIAGNOSTIC invalid JSON") : json(summary("different"));
  });
  const client = await createGmailService({ credentials }).createClient(noop);
  await assert.rejects(client.search({ query: "q" }), code("INVALID_RESPONSE"));
  invalidJson = true;
  await assert.rejects(client.search({ query: "q" }), code("INVALID_RESPONSE"));
});
