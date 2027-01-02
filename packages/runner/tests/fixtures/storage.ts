/** Tiny JSON-backed fixture with audited read and commit gates. It has no ledger validation. */
import { randomUUID } from "node:crypto";
import { event, number, object, payload as auditPayload, text } from "./audit-events.ts";
import { readFile, rename, writeFile } from "node:fs/promises";
import type { AuditCallback, AuditEntry, JsonValue } from "@lychee-tools/contract";
import { fakeClient } from "./disposable.ts";
import { summarizeStorageAudit } from "./usage.ts";

type Row = { id: string; title: string; area: string; item_ids: string[]; pending_items: JsonValue[] };
export type FixtureData = { procurements: Row[]; transactions: JsonValue[]; fulfillments: JsonValue[] };
export type FixtureChange = { type: "create_procurement"; procurement: Row }
  | { type: "set_procurement_area"; procurement_id: string; area: string }
  | { type: "set_procurement_title"; procurement_id: string; title: string };
function fixtureError(name: string, message: string, details: object = {}) {
  return Object.assign(new Error(message), { name, ...details });
}
export function createStore(filePath: string, { audit }: { audit?: AuditCallback } = {}) {
  return fakeClient({
    async read(request: object): Promise<FixtureData> {
      const callId = randomUUID();
      if (!request) throw new TypeError("Synthetic read expects options");
      const evidence = { callId, filePath, request };
      await audit?.({ event: "storage.read.request", payload: evidence });
      try {
        const data = JSON.parse(await readFile(filePath, "utf8")) as FixtureData;
        await audit?.({ event: "storage.read.response", payload: { ...evidence, response: { status: "completed", result: data } } });
        return data;
      } catch (cause) {
        await audit?.({ event: "storage.read.response", payload: { ...evidence, response: { status: "failed", error: { code: "INVALID_DATA" } } } });
        throw cause;
      }
    },
    async applyChanges(input: { changes: FixtureChange[] }): Promise<boolean> {
      if (!input || !Array.isArray(input.changes)) throw new TypeError("Synthetic update expects changes");
      const changes = structuredClone(input.changes);
      const identity = { callId: randomUUID(), filePath };
      await audit?.({ event: "storage.beforeTransaction", payload: identity });
      const before = JSON.parse(await readFile(filePath, "utf8")) as FixtureData;
      const after = structuredClone(before);
      for (const change of changes) {
        const callId = randomUUID();
        const operation = change.type === "create_procurement" ? "createProcurement" : change.type === "set_procurement_area" ? "setProcurementArea" : "setProcurementTitle";
        const request = { arguments: [change] };
        await audit?.({ event: "ledger.request", payload: { callId, operation, request } });
        if (change.type === "create_procurement") after.procurements.push(change.procurement);
        else {
          const row = after.procurements.find(item => item.id === change.procurement_id);
          if (!row) {
            const error = { code: "NOT_FOUND", message: "Synthetic missing target" };
            await audit?.({ event: "ledger.response", payload: { callId, operation, request, response: { status: "failed", error } } });
            await audit?.({ event: "storage.afterTransaction", payload: { ...identity, elapsedMs: 1, outcome: "not-written", error } });
            throw fixtureError("FixtureDataError", error.message, error);
          }
          if (change.type === "set_procurement_area") row.area = change.area;
          else row.title = change.title;
        }
        await audit?.({ event: "ledger.response", payload: { callId, operation, request, response: { status: "completed", result: null } } });
      }
      const changed = JSON.stringify(before) !== JSON.stringify(after);
      await audit?.({ event: "storage.beforeCommit", payload: changed ? { ...identity, changed, before, after } : { ...identity, changed, sha256: "0".repeat(64) } });
      if (changed) {
        const next = `${filePath}.fixture-next`;
        await writeFile(next, JSON.stringify(after));
        try { await rename(next, filePath); }
        catch (cause) {
          const error = { code: "WRITE_UNCERTAIN", message: "Synthetic write acknowledgement lost" };
          await audit?.({ event: "storage.afterTransaction", payload: { ...identity, elapsedMs: 1, outcome: "uncertain", error } });
          throw fixtureError("FixtureWriteError", error.message, { cause, ...error });
        }
      }
      const outcome = changed ? "committed" : "unchanged", payload = { ...identity, elapsedMs: 1, outcome };
      try { await audit?.({ event: "storage.afterTransaction", payload }); }
      catch (cause) { throw fixtureError("FixtureAuditError", "Synthetic audit failed", { phase: "afterTransaction", outcome, record: payload, cause }); }
      return changed;
    },
  });
}
export type Store = ReturnType<typeof createStore>;
export const storageClient = { create: createStore };
const identity = { callId: text, filePath: text }, read = { ...identity, request: object };
const ledger = { callId: text, operation: text, request: auditPayload({ arguments: { type: "array", items: object } }, ["arguments"]) };
const error = auditPayload({ code: text, message: text }, ["code"]);
const success = auditPayload({ status: { const: "completed" }, result: {} }, ["status", "result"]);
const failure = auditPayload({ status: { const: "failed" }, error }, ["status", "error"]);
const reply = { anyOf: [success, failure] } as const;
const storageAudits = {
  "storage.read.request": event("Started reading the fixture file.", auditPayload(read, ["callId", "filePath", "request"])),
  "storage.read.response": event("Finished reading the fixture file.", auditPayload({ ...read, response: reply }, ["callId", "filePath", "request", "response"])),
  "storage.beforeTransaction": event("Started a fixture transaction.", auditPayload(identity, ["callId", "filePath"])),
  "ledger.request": event("Prepared a change in the fixture transaction.", auditPayload(ledger, ["callId", "operation", "request"])),
  "ledger.response": event("Applied or rejected a fixture change.", auditPayload({ ...ledger, response: reply }, ["callId", "operation", "request", "response"])),
  "storage.beforeCommit": event("Prepared fixture commit evidence.", { anyOf: [
    auditPayload({ ...identity, changed: { const: true }, before: object, after: object }, ["callId", "filePath", "changed", "before", "after"]),
    auditPayload({ ...identity, changed: { const: false }, sha256: text }, ["callId", "filePath", "changed", "sha256"]),
  ] }),
  "storage.afterTransaction": event("Recorded the fixture transaction outcome.", { anyOf: [
    auditPayload({ ...identity, elapsedMs: number, outcome: { enum: ["committed", "unchanged"] } }, ["callId", "filePath", "elapsedMs", "outcome"]),
    auditPayload({ ...identity, elapsedMs: number, outcome: { enum: ["not-written", "uncertain"] }, error }, ["callId", "filePath", "elapsedMs", "outcome", "error"]),
  ] }),
};
export function createStorageService(filePath: string) {
  return { description: "Synthetic JSON file", audits: storageAudits, async clientFactory(audit: AuditCallback<AuditEntry>) { return storageClient.create(filePath, { audit }); }, summarizeAudit: summarizeStorageAudit };
}
