import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createClient } from "@lychee-tools/contract";
import { createGmailService, GmailAuditError, type GmailAuditEntry } from "@lychee-tools/service-gmail";
import { assertGmailAuditPayloads } from "./audit-schema.ts";
import { code, credentials, summary, thread } from "./fixtures.ts";
import { gmailScope, installFetch, json, managedClient, threadPath, token, tokenUrl } from "./fetch-fixture.ts";

const timeout = 3_000;
const epoch = Date.UTC(2026, 0, 1);
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
const reasonBody = (reason: string) => JSON.stringify({ error: { errors: [{ reason }], message: "PRIVATE-DIAGNOSTIC" } });
const error = (status: number, body: string | null = "PRIVATE-DIAGNOSTIC", retryAfter?: string) => new Response(body, {
  status, headers: retryAfter === undefined ? {} : { "Retry-After": retryAfter },
});

function clock(t: TestContext, random = 0) {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.method(Date, "now", () => epoch + now);
  t.mock.method(Math, "random", () => random);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  function advance(ms: number) { now += ms; t.mock.timers.tick(ms); }
  return { advance, tick: async (ms: number) => { await flush(); advance(ms); await flush(); } };
}

async function clientWithAudit(audit: GmailAuditEntry[] = []) {
  return managedClient(createGmailService({ credentials }), async entry => { audit.push(entry); });
}

function assertAudit(audit: GmailAuditEntry[], status: "completed" | "failed") {
  assert.deepEqual(audit.map(entry => entry.event), ["gmail.request", "gmail.response"]);
  assertGmailAuditPayloads(audit);
  const [request, response] = audit;
  assert.equal(request.payload.callId, response.payload.callId);
  assert.deepEqual(Object.keys(response.payload).sort(), ["callId", "metadata", "operation", "response"]);
  assert.equal(response.event, "gmail.response");
  assert.deepEqual(Object.keys(response.payload.metadata), ["elapsedMs"]);
  assert.equal(response.payload.response.status, status);
  if (response.payload.response.status === "failed") {
    assert.equal(response.payload.response.error.code, "READ_FAILED");
    assert.equal(Object.hasOwn(response.payload.response, "result"), false);
  }
  assert.doesNotMatch(JSON.stringify(audit), /PRIVATE-DIAGNOSTIC|fake-(?:access|secret|refresh)|Bearer/);
}

for (const [status, body] of [
  [429, "not JSON"], [500, null], [502, null], [503, null], [504, null],
  [403, reasonBody("rateLimitExceeded")], [403, reasonBody("userRateLimitExceeded")],
] as const) test(`Gmail GET recovers from ${status} ${body ?? ""}`, { timeout }, async t => {
  const { tick } = clock(t), audit: GmailAuditEntry[] = [];
  let reads = 0;
  installFetch(url => url.href === tokenUrl ? token() : ++reads === 1 ? error(status, body) : json(thread()));
  const client = await clientWithAudit(audit);
  const read = client.thread({ threadId: "t1" });
  await tick(999);
  assert.equal(reads, 1);
  assert.deepEqual(audit.map(entry => entry.event), ["gmail.request"]);
  await tick(1);
  assert.equal((await read)[0].text, "Full fixture body");
  assert.equal(reads, 2);
  assertAudit(audit, "completed");
  assert.equal(audit[1].event, "gmail.response");
  assert.equal(audit[1].payload.metadata.elapsedMs, 1000, "includes retry backoff");
});

for (const [status, body] of [
  [400, null], [404, null], [501, null], [403, reasonBody("dailyLimitExceeded")], [403, reasonBody("forbidden")],
  [403, "{truncated"], [403, '{"message":"rateLimitExceeded"}'],
] as const) test(`Gmail rejects non-retryable ${status} ${body ?? ""} immediately`, { timeout }, async t => {
  clock(t);
  let reads = 0;
  installFetch(url => url.href === tokenUrl ? token() : (++reads, error(status, body, "2")));
  const client = await clientWithAudit();
  await assert.rejects(client.thread({ threadId: "t1" }), code("READ_FAILED"));
  assert.equal(reads, 1);
});

test("an oversized 403 body is cancelled, not classified from a valid-looking prefix", { timeout }, async t => {
  clock(t);
  let reads = 0, cancelled = false;
  const bytes = new TextEncoder().encode(reasonBody("userRateLimitExceeded") + " ".repeat(8 * 1024));
  installFetch(url => {
    if (url.href === tokenUrl) return token();
    reads++;
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(bytes); },
      cancel() { cancelled = true; },
    }), { status: 403 });
  });
  const client = await clientWithAudit();
  await assert.rejects(client.thread({ threadId: "t1" }), code("READ_FAILED"));
  assert.equal(reads, 1);
  assert.equal(cancelled, true);
});

for (const [header, delay] of [
  ["3", 3000], [new Date(epoch + 3000).toUTCString(), 3000],
  ["Thursday, 01-Jan-26 00:00:03 GMT", 3000], ["Thu Jan  1 00:00:03 2026", 3000],
  [new Date(epoch - 1000).toUTCString(), 1000], ["2.5", 1000], ["not a date", 1000],
] as const) test(`Retry-After ${header} waits ${delay}ms`, { timeout }, async t => {
  const { tick } = clock(t);
  let reads = 0;
  installFetch(url => url.href === tokenUrl ? token() : ++reads === 1 ? error(503, null, header) : json(thread()));
  const client = await clientWithAudit();
  const read = client.thread({ threadId: "t1" });
  await tick(delay - 1);
  assert.equal(reads, 1);
  await tick(1);
  await read;
  assert.equal(reads, 2);
});

for (const header of ["6", "9".repeat(310)]) test(`Retry-After outside the allowance fails without retry (${header.length} digits)`, { timeout }, async t => {
  clock(t);
  let reads = 0;
  installFetch(url => url.href === tokenUrl ? token() : (++reads, error(429, null, header)));
  const client = await clientWithAudit();
  await assert.rejects(client.thread({ threadId: "t1" }), code("READ_FAILED"));
  assert.equal(reads, 1);
});

test("backoff doubles with jitter and the third transient failure is final", { timeout }, async t => {
  const { tick } = clock(t, 0.5), audit: GmailAuditEntry[] = [];
  let reads = 0;
  installFetch(url => url.href === tokenUrl ? token() : (++reads, error(429)));
  const client = await clientWithAudit(audit);
  const rejected = assert.rejects(client.thread({ threadId: "t1" }), err => {
    assert.ok(err instanceof Error);
    assert.ok(code("READ_FAILED")(err));
    assert.doesNotMatch(String(err), /PRIVATE-DIAGNOSTIC/);
    assert.equal(err.cause, undefined);
    return true;
  });
  await tick(1124); assert.equal(reads, 1);
  await tick(1); assert.equal(reads, 2);
  await tick(2249); assert.equal(reads, 2);
  await tick(1); assert.equal(reads, 3);
  await rejected;
  assertAudit(audit, "failed");
});

for (const target of ["list", "t2"] as const) test(`late search retry repeats only the failed ${target} GET`, { timeout }, async t => {
  const { tick } = clock(t), calls: string[] = [], audit: GmailAuditEntry[] = [];
  installFetch(url => {
    if (url.href === tokenUrl) return token();
    const cursor = url.searchParams.get("pageToken");
    const name = url.pathname === threadPath ? cursor === "next" ? "list" : "first" : url.pathname.split("/").at(-1)!;
    const first = !calls.includes(name);
    calls.push(name);
    if (name === target && first) return error(429);
    if (name === "first") return json({ threads: [{ id: "t1" }], nextPageToken: "next" });
    if (name === "list") return json({ threads: [{ id: "t2" }] });
    return json(summary(name));
  });
  const client = await clientWithAudit(audit);
  const read = client.search({ query: "q" });
  await tick(1000);
  assert.deepEqual((await read).map(row => row.threadId), ["t1", "t2"]);
  assert.deepEqual(calls, target === "list" ? ["first", "t1", "list", "list", "t2"] : ["first", "t1", "list", "t2", "t2"]);
  assertAudit(audit, "completed");
});

test("search shares exactly five seconds of backoff across list pages and details, with no partial result", { timeout }, async t => {
  const { tick } = clock(t), calls: string[] = [], audit: GmailAuditEntry[] = [];
  installFetch(url => {
    if (url.href === tokenUrl) return token();
    const name = url.pathname === threadPath ? url.searchParams.get("pageToken") ?? "first" : "detail";
    const first = !calls.includes(name);
    calls.push(name);
    if (first) return error(429, null, name === "first" ? "3" : "2");
    if (name === "first") return json({ threads: [{ id: "t1" }], nextPageToken: "next" });
    return json(summary("t1"));
  });
  const client = await clientWithAudit(audit);
  const rejected = assert.rejects(client.search({ query: "q" }), code("READ_FAILED"));
  await tick(3000);
  assert.deepEqual(calls, ["first", "first", "detail"]);
  await tick(2000);
  await rejected;
  assert.deepEqual(calls, ["first", "first", "detail", "detail", "next"]);
  assertAudit(audit, "failed");
});

for (const remaining of [999, 1500]) test(`search budget ends retry with ${remaining}ms remaining at failure`, { timeout }, async t => {
  const { advance, tick } = clock(t), audit: GmailAuditEntry[] = [];
  let details = 0;
  installFetch(url => {
    if (url.href === tokenUrl) return token();
    if (url.pathname === threadPath) return json({ threads: Array.from({ length: 10 }, (_, i) => ({ id: `t${i + 1}` })) });
    const id = url.pathname.split("/").at(-1)!;
    if (++details <= 9) {
      advance(details <= 8 ? 14_000 : 8000 - remaining);
      return json(summary(id));
    }
    return error(429);
  });
  const client = await clientWithAudit(audit);
  const rejected = assert.rejects(client.search({ query: "q" }), code("READ_FAILED"));
  await flush();
  assert.equal(details, 10);
  if (remaining < 1000) assertAudit(audit, "failed"); // No timer is needed if the wait can't fit.
  else {
    assert.deepEqual(audit.map(entry => entry.event), ["gmail.request"]);
    // Simulate the event loop resuming after both timers are due: no GET can start at the deadline.
    await tick(remaining);
  }
  await rejected;
  assert.equal(details, 10);
  assertAudit(audit, "failed");
});

test("a 403 body wait shares the HTTP attempt timeout and cannot cause a retry", { timeout }, async t => {
  const { advance, tick } = clock(t), reading = Promise.withResolvers<AbortSignal>(), audit: GmailAuditEntry[] = [];
  let reads = 0;
  installFetch((url, init) => {
    if (url.href === tokenUrl) return token();
    reads++;
    advance(14_000);
    const signal = init?.signal;
    assert.ok(signal);
    return new Response(new ReadableStream({
      pull(controller) {
        signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
        reading.resolve(signal);
      },
    }, { highWaterMark: 0 }), { status: 403 });
  });
  const client = await clientWithAudit(audit);
  const rejected = assert.rejects(client.thread({ threadId: "t1" }), code("READ_FAILED"));
  const signal = await reading.promise;
  await tick(999); assert.equal(signal.aborted, false);
  await tick(1); assert.equal(signal.aborted, true);
  await rejected;
  assert.equal(reads, 1);
  assertAudit(audit, "failed");
});

test("each transient retry gets a fresh HTTP deadline but a timeout is not retried", { timeout }, async t => {
  const { advance, tick } = clock(t), entered = Promise.withResolvers<AbortSignal>();
  let reads = 0;
  installFetch((url, init) => {
    if (url.href === tokenUrl) return token();
    if (++reads === 1) { advance(14_000); return error(503); }
    const signal = init?.signal;
    assert.ok(signal);
    const stalled = Promise.withResolvers<Response>();
    signal.addEventListener("abort", () => stalled.reject(signal.reason), { once: true });
    entered.resolve(signal);
    return stalled.promise;
  });
  const client = await clientWithAudit();
  const rejected = assert.rejects(client.thread({ threadId: "t1" }), code("READ_FAILED"));
  await tick(1000);
  const signal = await entered.promise;
  await tick(14_999); assert.equal(signal.aborted, false);
  await tick(1); assert.equal(signal.aborted, true);
  await rejected;
  assert.equal(reads, 2);
});

for (const [statuses, expected] of [
  [[429, 401, 503, 200], "completed"], [[429, 401, 503, 429], "failed"], [[401, 429, 401], "failed"],
] as const) test(`401 and transient retries keep independent counters across ${statuses.join("/")}`, { timeout }, async t => {
  const { tick } = clock(t), audit: GmailAuditEntry[] = [], headers: (string | null)[] = [];
  let exchanges = 0;
  installFetch((url, init) => {
    if (url.href === tokenUrl) return token(`token-${++exchanges}`);
    const status = statuses[headers.length];
    headers.push(new Headers(init?.headers).get("Authorization"));
    return status === 200 ? json(thread()) : error(status);
  });
  const client = await clientWithAudit(audit);
  const read = client.thread({ threadId: "t1" });
  const outcome = expected === "failed" ? assert.rejects(read, code("READ_FAILED")) : read;
  await tick(1000);
  if (statuses.length === 4) {
    await tick(1999); assert.equal(headers.length, 3);
    await tick(1);
  }
  await outcome;
  assert.equal(exchanges, 2);
  assert.deepEqual(headers, statuses.length === 4
    ? ["Bearer token-1", "Bearer token-1", "Bearer token-2", "Bearer token-2"]
    : ["Bearer token-1", "Bearer token-2", "Bearer token-2"]);
  assertAudit(audit, expected);
});

test("concurrent reads have independent backoff budgets and share a refresh after transient retries", { timeout }, async t => {
  const { tick } = clock(t), refresh = Promise.withResolvers<Response>();
  const reads = new Map<string, number>();
  let exchanges = 0;
  installFetch((url, init) => {
    if (url.href === tokenUrl) return ++exchanges === 1 ? token("original") : refresh.promise;
    const query = url.searchParams.get("q")!;
    const count = (reads.get(query) ?? 0) + 1;
    reads.set(query, count);
    if (count === 1) return error(429, null, "5");
    if (count === 2) return error(401);
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer replacement");
    return json({});
  });
  const service = createGmailService({ credentials });
  const [first, second] = await Promise.all([managedClient(service), managedClient(service)]);
  const read = Promise.all([first.search({ query: "one" }), second.search({ query: "two" })]);
  await tick(5000);
  assert.equal(exchanges, 2);
  assert.deepEqual([...reads.values()], [2, 2]);
  refresh.resolve(token("replacement"));
  assert.deepEqual(await read, [[], []]);
  assert.deepEqual([...reads.values()], [3, 3]);
  assert.equal(exchanges, 2);
});

for (const target of ["network", "invalid JSON", "invalid shape", "OAuth POST"] as const) test(`${target} failures do not get transient retries`, { timeout }, async t => {
  clock(t);
  let exchanges = 0, reads = 0;
  installFetch(url => {
    if (url.href === tokenUrl) { exchanges++; return target === "OAuth POST" ? error(503) : token(); }
    reads++;
    if (target === "network") throw new Error("PRIVATE-DIAGNOSTIC");
    return target === "invalid JSON" ? new Response("{") : json({});
  });
  const client = await clientWithAudit();
  await assert.rejects(client.thread({ threadId: "t1" }), code(target.startsWith("invalid") ? "INVALID_RESPONSE" : "READ_FAILED"));
  assert.equal(exchanges, 1);
  assert.equal(reads, target === "OAuth POST" ? 0 : 1);
});

test("response audit rejection after recovery does not replay the read", { timeout }, async t => {
  const { tick } = clock(t), audit: GmailAuditEntry[] = [];
  let reads = 0;
  installFetch(url => url.href === tokenUrl ? token() : ++reads === 1 ? error(429) : json(thread()));
  const scope = gmailScope(async entry => {
    audit.push(entry);
    if (entry.event === "gmail.response") throw new Error("sink unavailable");
  });
  t.after(() => assert.rejects(scope[Symbol.asyncDispose](), { message: "Audit scope acknowledgement failed." }));
  await using client = await createClient({ service: createGmailService({ credentials }), scope, source: "gmail" });
  const outcome = assert.rejects(client.thread({ threadId: "t1" }), err => err instanceof GmailAuditError && err.phase === "afterResponse");
  await tick(1000);
  await outcome;
  assert.equal(reads, 2);
  assertAudit(audit, "completed");
});
