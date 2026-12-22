import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createGmailService, type GmailAuditEntry } from "@lychee-tools/service-gmail";
import { assertGmailAuditPayloads } from "./audit-schema.ts";
import { code, credentials, summary, thread } from "./fixtures.ts";
import { installFetch, json, threadPath, token, tokenUrl } from "./fetch-fixture.ts";

function clock(t: TestContext) {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  return (ms: number) => { now += ms; t.mock.timers.tick(ms); };
}

function stall(phase: "headers" | "body") {
  const entered = Promise.withResolvers<AbortSignal>();
  return {
    entered: entered.promise,
    response(init?: RequestInit): Promise<Response> | Response {
      const signal = init?.signal;
      assert.ok(signal);
      assert.equal(signal.aborted, false);
      if (phase === "headers") {
        const pending = Promise.withResolvers<Response>();
        signal.addEventListener("abort", () => pending.reject(signal.reason), { once: true });
        entered.resolve(signal);
        return pending.promise;
      }
      return new Response(new ReadableStream({
        pull(controller) {
          if (signal.aborted) controller.error(signal.reason);
          else signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
          entered.resolve(signal);
        },
      }, { highWaterMark: 0 }));
    },
  };
}

function assertFailedAudit(audit: GmailAuditEntry[]) {
  assert.deepEqual(audit.map(entry => entry.event), ["gmail.request", "gmail.response"]);
  assertGmailAuditPayloads(audit);
  const [request, response] = audit;
  assert.equal(response.payload.callId, request.payload.callId);
  assert.equal(response.event, "gmail.response");
  assert.equal(response.payload.response.status, "failed");
  assert.equal(response.payload.response.error.code, "READ_FAILED");
  assert.equal(Object.hasOwn(response.payload.response, "result"), false);
}

for (const target of ["oauth", "list", "detail", "thread", "retry"] as const) {
  for (const phase of ["headers", "body"] as const) test(`${target} has a 15-second HTTP deadline while waiting for ${phase}`, { timeout: 3_000 }, async t => {
    const tick = clock(t), stalled = stall(phase), audit: GmailAuditEntry[] = [], calls: string[] = [];
    installFetch((url, init) => {
      const name = url.href === tokenUrl ? "oauth" : url.pathname === threadPath ? "list" : url.searchParams.has("fields") ? "detail" : "thread";
      const kind = target === "retry" && name === "thread" && calls.includes("thread") ? "retry" : name;
      calls.push(kind);
      if (kind === target) return stalled.response(init);
      if (kind === "oauth") return token();
      if (kind === "list") return json({ threads: [{ id: "t1" }] });
      assert.equal(target, "retry");
      return new Response("unused error body", { status: 401 });
    });
    const client = await createGmailService({ credentials }).createClient(async entry => { audit.push(entry); });
    const read = target === "list" || target === "detail" ? client.search({ query: "q" }) : client.thread({ threadId: "t1" });
    const rejected = assert.rejects(read, code("READ_FAILED"));
    const signal = await stalled.entered;
    tick(14_999);
    assert.equal(signal.aborted, false);
    tick(1);
    assert.equal(signal.aborted, true);
    await rejected;
    assertFailedAudit(audit);
    assert.deepEqual(calls, {
      oauth: ["oauth"], list: ["oauth", "list"], detail: ["oauth", "list", "detail"],
      thread: ["oauth", "thread"], retry: ["oauth", "thread", "oauth", "retry"],
    }[target]);
    await client[Symbol.asyncDispose]();
  });
}

for (const target of ["page", "detail", "retry"] as const) test(`the search budget cancels a ${target} when its HTTP deadline has not expired`, { timeout: 3_000 }, async t => {
  const tick = clock(t), stalled = stall("body"), audit: GmailAuditEntry[] = [], calls: string[] = [];
  let details = 0, lists = 0, exchanges = 0;
  installFetch((url, init) => {
    if (url.href === tokenUrl) { calls.push("oauth"); return token(`token-${++exchanges}`); }
    if (url.pathname === threadPath) {
      calls.push("list");
      if (++lists === 1) return json({ threads: Array.from({ length: 9 }, (_, i) => ({ id: `t${i + 1}` })), nextPageToken: "next" });
      return stalled.response(init);
    }
    const id = url.pathname.slice(threadPath.length + 1);
    calls.push(id);
    if (++details <= 8) { tick(14_000); return json(summary(id)); }
    if (target === "page") return json(summary(id));
    if (target === "retry" && details === 9) return new Response(null, { status: 401 });
    return stalled.response(init);
  });
  const client = await createGmailService({ credentials }).createClient(async entry => { audit.push(entry); });
  const rejected = assert.rejects(client.search({ query: "q" }), code("READ_FAILED"));
  const signal = await stalled.entered;
  const beforeTimeout = [...calls];
  assert.equal(calls.at(-1), target === "page" ? "list" : "t9");
  if (target === "retry") assert.deepEqual(calls.slice(-3), ["t9", "oauth", "t9"]);
  tick(7_999);
  assert.equal(signal.aborted, false);
  tick(1);
  assert.equal(signal.aborted, true);
  await rejected;
  assertFailedAudit(audit);
  assert.deepEqual(calls, beforeTimeout);
  await client[Symbol.asyncDispose]();
});

test("an expired search leaves a shared refresh alive for a different client", { timeout: 3_000 }, async t => {
  const tick = clock(t), refresh = Promise.withResolvers<Response>(), refreshing = Promise.withResolvers<AbortSignal>();
  const audit: GmailAuditEntry[] = [];
  let exchanges = 0, callsAfterRefresh = 0, details = 0;
  installFetch((url, init) => {
    if (url.href === tokenUrl) {
      if (++exchanges === 1) return token("original", 224); // refresh at 164 seconds, so a 401 starts the exchange
      assert.ok(init?.signal);
      refreshing.resolve(init.signal);
      return refresh.promise;
    }
    if (url.pathname === threadPath) return json({ threads: Array.from({ length: 9 }, (_, i) => ({ id: `t${i + 1}` })) });
    if (!url.searchParams.has("fields")) { callsAfterRefresh++; return json(thread()); }
    if (++details === 9) return new Response(null, { status: 401 });
    tick(14_000);
    return json(summary(url.pathname.slice(threadPath.length + 1)));
  });
  const service = createGmailService({ credentials });
  const searcher = await service.createClient(async entry => { audit.push(entry); });
  const reader = await service.createClient(async () => {});
  const rejected = assert.rejects(searcher.search({ query: "q" }), code("READ_FAILED"));
  const exchangeSignal = await refreshing.promise;
  const read = reader.thread({ threadId: "t1" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(exchanges, 2);
  assert.equal(callsAfterRefresh, 0);
  tick(8_000);
  await rejected;
  assertFailedAudit(audit);
  await searcher[Symbol.asyncDispose]();
  assert.equal(exchangeSignal.aborted, false);
  assert.equal(callsAfterRefresh, 0);
  refresh.resolve(token("replacement"));
  assert.equal((await read)[0].text, "Full fixture body");
  assert.equal(exchanges, 2);
  assert.equal(details, 9, "the expired search must not retry its 401");
  assert.equal(callsAfterRefresh, 1);
  await reader[Symbol.asyncDispose]();
});

test("a timed-out shared refresh fails all waiters and a later call can refresh again", { timeout: 3_000 }, async t => {
  const tick = clock(t), stalled = stall("body");
  let exchanges = 0, lists = 0;
  installFetch((url, init) => {
    if (url.href === tokenUrl) return ++exchanges === 1 ? stalled.response(init) : token();
    lists++;
    return json({});
  });
  const service = createGmailService({ credentials });
  const one = await service.createClient(async () => {}), two = await service.createClient(async () => {});
  const rejected = Promise.all([one, two].map(client => assert.rejects(client.search({ query: "q" }), code("READ_FAILED"))));
  await stalled.entered;
  tick(15_000);
  await rejected;
  assert.equal(exchanges, 1);
  assert.equal(lists, 0);
  assert.deepEqual(await two.search({ query: "later" }), []);
  assert.equal(exchanges, 2);
  assert.equal(lists, 1);
});

test("search budgets exclude audit waits; disposal drains a timed-out search and its failed response audit", { timeout: 3_000 }, async t => {
  const tick = clock(t), stalled = stall("headers"), audit: GmailAuditEntry[] = [];
  const requestAck = Promise.withResolvers<void>(), responseAck = Promise.withResolvers<void>();
  const auditingFailure = Promise.withResolvers<void>();
  const fetch = installFetch((url, init) => url.href === tokenUrl ? token() : stalled.response(init));
  const client = await createGmailService({ credentials }).createClient(async entry => {
    audit.push(entry);
    if (entry.event === "gmail.request") return requestAck.promise;
    auditingFailure.resolve();
    return responseAck.promise;
  });
  const read = client.search({ query: "q" });
  const rejected = assert.rejects(read, code("READ_FAILED"));
  let closed = false, settled = false;
  void rejected.then(() => { settled = true; });
  const closing = client[Symbol.asyncDispose]().then(() => { closed = true; });
  tick(121_000);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(closed, false);
  requestAck.resolve();
  const signal = await stalled.entered;
  assert.equal(signal.aborted, false);
  tick(15_000);
  await auditingFailure.promise;
  assertFailedAudit(audit);
  tick(121_000);
  assert.equal(audit[1].event, "gmail.response");
  assert.equal(audit[1].payload.metadata.elapsedMs, 136_000, "includes request ACK and read, excludes response ACK");
  await assert.rejects(client.search({ query: "late" }), { code: "CONTEXT_CLOSED" });
  assert.equal(closed, false);
  assert.equal(settled, false);
  responseAck.resolve();
  await rejected;
  await closing;
});
