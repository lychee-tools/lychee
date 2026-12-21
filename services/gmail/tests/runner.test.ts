import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJobRunner } from "@lychee-tools/runner";
import { createGmailService } from "@lychee-tools/service-gmail";
import { installFetch, json, threadPath, token, tokenUrl } from "./fetch-fixture.ts";
import { credentials, message, part, thread } from "./fixtures.ts";

test("a Job reads the registered Gmail Service and Runner persists the paired audit", async t => {
  const recordDirectory = await mkdtemp(join(tmpdir(), "lychee-service-gmail-"));
  t.after(() => rm(recordDirectory, { recursive: true, force: true }));

  const body = "Private fixture message body";
  const fetch = installFetch((url, init) => {
    if (url.href === tokenUrl) return token();
    assert.equal(url.href, `https://gmail.googleapis.com${threadPath}/t1?format=full`);
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fake-access");
    return json(thread([message(part("text/plain", body))]));
  });
  const runner = createJobRunner({
    recordDirectory, services: { mailbox: createGmailService({ credentials }) },
  });
  const run = await runner.run({
    jobId: "read-mail",
    async execute({ mailbox }) {
      assert.deepEqual(await mailbox.thread({ threadId: "t1" }), [{
        messageId: "m1", threadId: "t1", subject: "", from: "", to: "", date: "", text: body,
      }]);
    },
  });
  assert.equal(run.status, "completed");
  assert.equal(fetch.mock.callCount(), 2);

  const records = await Array.fromAsync(runner.subscribeRecords({ runId: run.runId, signal: AbortSignal.timeout(10_000) }));
  const audits = records.filter(record => record.type === "service.audit");
  assert.deepEqual(audits.map(({ service, event }) => [service, event]), [
    ["mailbox", "gmail.request"], ["mailbox", "gmail.response"],
  ]);
  const [request, response] = audits;
  assert.equal(request.payload.callId, response.payload.callId);
  assert.deepEqual(request.payload, { callId: request.payload.callId, operation: "thread", request: { threadId: "t1" } });
  assert.ok(response.event === "gmail.response");
  assert.deepEqual(response.payload.response, {
    status: "completed", result: [{ messageId: "m1", threadId: "t1", subject: "" }],
  });
});
