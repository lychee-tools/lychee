import assert from "node:assert/strict";
import test from "node:test";
import { createService } from "@lychee-tools/contract";
import { createJobRunner } from "../../index.ts";
import { event, payload, text } from "../fixtures/audit-events.ts";
import { testGuardMs } from "../hang-guard.ts";
import { fixture, runRecords } from "../fixtures.ts";

test("caught audit failure aborts sibling work and denies new calls but drains disposer evidence", { timeout: testGuardMs }, async t => {
  const f = await fixture(t), entered = Promise.withResolvers<void>();
  let starts = 0, disposals = 0;
  const failing = createService({ description: "Synthetic fault source", audits: {}, async clientFactory(audit) {
    return { async fail() {
      await assert.rejects(Reflect.apply(audit, undefined, [{ event: "undeclared" }]));
      assert.equal(audit.signal.aborted, true);
      return "caught";
    } };
  } });
  const evidence = payload({ callId: text }, ["callId"]);
  const sibling = createService({ description: "Synthetic sibling", audits: {
    opened: event("Resource opened", evidence), closed: event("Cleanup completed", evidence),
  },
    async clientFactory(audit) {
      await audit({ event: "opened", payload: { callId: "sibling" } });
      return {
        async run() {
          starts++;
          const aborted = new Promise<void>(resolve => audit.signal.addEventListener("abort", () => resolve(), { once: true }));
          entered.resolve(); await aborted;
        },
        async [Symbol.asyncDispose]() { disposals++; await audit({ event: "closed", payload: { callId: "sibling" } }); },
      };
    },
  });
  const runner = createJobRunner({ recordDirectory: f.directory, services: { failing, sibling } });
  const result = await runner.run({ jobId: "shared-fault", async execute(clients) {
    const pending = clients.sibling.run();
    await entered.promise;
    await assert.rejects(clients.failing.fail(), /acknowledgement failed/);
    await assert.rejects(clients.sibling.run(), /acknowledgement failed/);
    await assert.rejects(pending, /acknowledgement failed/);
  } });
  assert.equal(result.status, "failed"); assert.equal(result.errorCode, "RECORDING_FAILED");
  assert.deepEqual([starts, disposals], [1, 1]);
  // Use no new business operations in a healthy follow-up; it must still acquire and dispose.
  assert.equal((await runner.run({ jobId: "shared-fault", async execute() {} })).status, "completed");
  const rows = await runRecords(runner, result.runId);
  assert.equal(rows.at(-1)?.type, "job.end");
  assert.deepEqual(rows.filter(row => row.type === "service.audit").map(row => [row.service, row.event]), [["sibling", "opened"], ["sibling", "closed"]]);
  assert.equal(rows.filter(row => row.type === "runner.log" && row.event === "records.save_failed").length, 1);
});
