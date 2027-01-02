import assert from "node:assert/strict";
import { event, payload as auditPayload, text } from "../fixtures/audit-events.ts";
import test from "node:test";
import { hangGuardMs } from "../hang-guard.ts";
import { createJobRunner } from "../../index.ts";
import type { AuditCallback, AuditEntry } from "@lychee-tools/contract";
import { temporaryHistory } from "../fixtures/temporary-history.ts";

const drain = { callId: "admitted" };
const callPayload = auditPayload({ callId: text }, ["callId"]);

for (const name of ["extra", "non-object", "array", "missing-event", "bad-event", "unicode", "getter", "payload-getter",
  "proxy", "revoked-proxy", "payload-cycle", "payload-depth", "extra-argument", "missing-argument"] as const) {
  test(`invalid audit entry (${name}) is sticky without a partial record`, async t => {
    const { directory } = await temporaryHistory(t);
    let traps = 0;
    const hostile = () => { traps++; throw new Error("audit capture must not invoke this"); };
    const entry = { event: "bad", payload: { callId: "not-recorded" } };
    let args: unknown[];
    switch (name) {
      case "extra": args = [{ ...entry, service: "spoofed" }]; break;
      case "non-object": args = [null]; break;
      case "array": args = [[entry]]; break;
      case "missing-event": args = [{ payload: entry.payload }]; break;
      case "bad-event": args = [{ ...entry, event: "   " }]; break;
      case "unicode": args = [{ ...entry, event: "\ud800" }]; break;
      case "getter": args = [{ get event() { return hostile(); } }]; break;
      case "payload-getter": args = [{ event: "bad", get payload() { return hostile(); } }]; break;
      case "proxy": args = [new Proxy(entry, { ownKeys: hostile, getPrototypeOf: hostile, get: hostile })]; break;
      case "revoked-proxy": { const r = Proxy.revocable(entry, {}); r.revoke(); args = [r.proxy]; break; }
      case "payload-cycle": { const cycle: { loop?: unknown } = {}; cycle.loop = cycle; args = [{ ...entry, payload: cycle }]; break; }
      case "payload-depth": { let deep: unknown = null; for (let i = 0; i < 258; i++) deep = { deep }; args = [{ ...entry, payload: deep }]; break; }
      case "extra-argument": args = [entry, 3]; break;
      case "missing-argument": args = []; break;
    }
    let audit!: AuditCallback;
    const runner = createJobRunner({ recordDirectory: directory, services: { sink: { description: "Synthetic scoped test service.", audits: {
      before: event("Recorded before the injected error.", callPayload),
      after: event("Drained accepted work after the error.", callPayload),
    },
      async clientFactory(callback) { audit = callback; return { async [Symbol.asyncDispose]() {} }; },
    } } });
    const badArity = name === "extra-argument" || name === "missing-argument";
    const run = await runner.run({ jobId: "closed-entry", async execute() {
      await audit({ event: "before", payload: drain });
      if (badArity) {
        await assert.rejects(Reflect.apply(audit, undefined, args), /exactly one entry/);
        assert.equal(audit.signal.aborted, false, "malformed invocation never submits an ACK");
      } else {
        await assert.rejects(Reflect.apply(audit, undefined, args), { code: "INVALID_ARGUMENT" });
        assert.equal(audit.signal.aborted, true);
      }
      await assert.rejects(audit({ event: "not-admitted", payload: { callId: "not-recorded" } }),
        badArity ? { code: "INVALID_ARGUMENT" } : /acknowledgement failed/);
      assert.equal(audit.signal.aborted, true);
      await assert.rejects(audit({ event: "no-id" }), /acknowledgement failed/);
      await audit({ event: "after", payload: drain });
    } });
    assert.equal(run.status, "failed"); assert.equal(run.errorCode, "RECORDING_FAILED"); assert.equal(traps, 0);
    const rows = await Array.fromAsync(runner.subscribeRecords({ runId: run.runId, signal: AbortSignal.timeout(hangGuardMs) }));
    assert.equal(rows.at(-1)?.type, "job.end");
    assert.deepEqual(rows.filter(r => r.type === "service.audit").map(r => r.event), ["before", "after"]);
  });
}

test("recording and statistics use the same entry fields, without materializing absent payloads", async t => {
  const { directory } = await temporaryHistory(t);
  let received: AuditEntry[] = [];
  const runner = createJobRunner({ recordDirectory: directory, services: { sink: { description: "Synthetic scoped test service.", audits: {
    empty: { description: "Omitted the payload." },
    absent: { description: "Supplied undefined as an absent payload." },
    object: event("Supplied an empty object.", { type: "object", additionalProperties: false }),
    data: event("Supplied a nested object.", auditPayload({ nested: { type: "array", items: {} } }, ["nested"])),
  },
    async clientFactory(audit) {
      return { send: audit, async [Symbol.asyncDispose]() {} };
    },
    async summarizeAudit(entries) {
      received = await Array.fromAsync(entries);
      assert(received.every(Object.isFrozen));
      return { entries: received.length };
    },
  } } });
  const result = await runner.run({ jobId: "same-entry", async execute({ sink }) {
    await sink.send({ event: "empty" });
    await sink.send({ event: "absent", payload: undefined });
    await sink.send({ event: "object", payload: {} });
    await sink.send({ event: "data", payload: { nested: [null, { zero: -0, type: "nested" }] } });
  } });
  assert.equal(result.status, "completed"); assert.deepEqual(result.summary, { sink: { entries: 4 } });
  const shape = (entry: AuditEntry) => ({ event: entry.event, ...(Object.hasOwn(entry, "payload") ? { payload: structuredClone(entry.payload) } : {}) });
  const expected = [{ event: "empty" }, { event: "absent" }, { event: "object", payload: {} }, { event: "data", payload: { nested: [null, { zero: -0, type: "nested" }] } }];
  assert.deepEqual(received.map(shape), expected);
  const rows = await Array.fromAsync(runner.subscribeRecords({ runId: result.runId, signal: AbortSignal.timeout(hangGuardMs) }));
  assert.equal(rows.at(-1)?.type, "job.end");
  assert.deepEqual(rows.filter(r => r.type === "service.audit").map(shape), expected);
});
