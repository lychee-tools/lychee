import assert from "node:assert/strict";
import test from "node:test";
import { createAuditScope, createClient, type AuditEntry } from "@lychee-tools/contract";
import { createGmailService, GmailError } from "@lychee-tools/service-gmail";
import { assertGmailAuditPayloads } from "./audit-schema.ts";
import { installFetch, json, threadPath, token, tokenUrl } from "./fetch-fixture.ts";
import { code, credentials, thread } from "./fixtures.ts";

const faulted = { message: "Audit scope acknowledgement failed." };
const failedRead = { status: "failed", error: { code: "READ_FAILED", message: new GmailError("READ_FAILED").message } };

for (const phase of ["request ACK", "HTTP", "retry backoff", "OAuth"] as const) {
  test(`a sibling ACK fault stops a Gmail read during ${phase} without poisoning a separate scope`, { timeout: 3_000 }, async t => {
    if (phase === "retry backoff") t.mock.timers.enable({ apis: ["setTimeout"] });
    const cause = new Error("fixture sink failure");
    const entered = Promise.withResolvers<void>(), requestAck = Promise.withResolvers<void>();
    const refresh = Promise.withResolvers<Response>();
    let exchangeSignal: AbortSignal | undefined, gmailSignal: AbortSignal | undefined;
    const calls: string[] = [];
    installFetch((url, init) => {
      assert.ok(init?.signal);
      if (url.href === tokenUrl) {
        calls.push("oauth");
        exchangeSignal = init.signal;
        if (phase === "OAuth") { entered.resolve(); return refresh.promise; }
        return token();
      }
      calls.push(url.pathname);
      if (url.pathname === `${threadPath}/t1`) return json(thread());
      assert.equal(url.pathname, `${threadPath}/interrupted`);
      gmailSignal = init.signal;
      entered.resolve();
      if (phase === "HTTP") {
        const reply = Promise.withResolvers<Response>();
        gmailSignal.addEventListener("abort", () => reply.reject(gmailSignal?.reason), { once: true });
        return reply.promise;
      }
      assert.equal(phase, "retry backoff");
      return new Response(null, { status: 429, headers: { "retry-after": "5" } });
    });

    const service = createGmailService({ credentials });
    const entries: AuditEntry[] = [], healthyEntries: AuditEntry[] = [];
    const scope = createAuditScope({ async record(source, entry) {
      if (source === "faulting") {
        assert.equal(entry.event, "gmail.response", "faulting call has invalid input, so it emits only a response");
        throw cause;
      }
      assert.equal(source, "reader");
      entries.push(entry);
      if (phase === "request ACK" && entry.event === "gmail.request") { entered.resolve(); await requestAck.promise; }
    } });
    t.after(() => assert.rejects(scope[Symbol.asyncDispose](), faulted));
    await using healthyScope = createAuditScope({ async record(source, entry) {
      assert.equal(source, "independent");
      healthyEntries.push(entry);
    } });
    await using healthy = await createClient({ service, scope: healthyScope, source: "independent" });
    {
      await using reader = await createClient({ service, scope, source: "reader" });
      await using faulting = await createClient({ service, scope, source: "faulting" });
      const interrupted = assert.rejects(reader.thread({ threadId: "interrupted" }), code("READ_FAILED"));
      try {
        await entered.promise;
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(entries.map(e => e.event), ["gmail.request"]);
        await assert.rejects(faulting.thread({ threadId: "." }), { code: "AUDIT_FAILED", phase: "afterResponse", cause });
        assert.deepEqual(scope.auditFailure, { source: "faulting", cause });
        await assert.rejects(reader.thread({ threadId: "never-start" }), faulted);
        await assert.rejects(createClient({ service, scope, source: "late" }), faulted);
        assert.equal(healthyScope.active, true);
      } finally { requestAck.resolve(); }
      await interrupted;
      if (phase === "HTTP") assert.equal(gmailSignal?.aborted, true);
      assert.deepEqual(calls, phase === "request ACK" ? [] : phase === "OAuth" ? ["oauth"] : ["oauth", `${threadPath}/interrupted`]);
      assertGmailAuditPayloads(entries);
      assert.deepEqual(entries.map(e => e.event), ["gmail.request", "gmail.response"]);
      assert.equal(entries[0].payload?.callId, entries[1].payload?.callId);
      assert.deepEqual(entries[1].payload?.response, failedRead);
    }
    if (phase === "OAuth") {
      assert.equal(exchangeSignal?.aborted, false, "the scope does not own the shared OAuth exchange");
      const read = healthy.thread({ threadId: "t1" });
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(calls, ["oauth"], "the other scope joins the exchange instead of starting another");
      refresh.resolve(token());
      assert.equal((await read)[0].text, "Full fixture body");
    } else {
      assert.equal((await healthy.thread({ threadId: "t1" }))[0].text, "Full fixture body");
    }
    assert.equal(calls.filter(call => call === "oauth").length, 1);
    assertGmailAuditPayloads(healthyEntries);
    assert.deepEqual(healthyEntries.map(e => e.event), ["gmail.request", "gmail.response"]);
    assert.deepEqual(healthyEntries[1].payload?.response, {
      status: "completed", result: [{ messageId: "m1", threadId: "t1", subject: "" }],
    });
    assert.equal(healthyScope.auditFailure, undefined);
  });
}
