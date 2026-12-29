import assert from "node:assert/strict";
import { createAuditScope, createClient, type AuditEntry } from "@lychee-tools/contract";
import { createCounterService } from "./counter.ts";

const recorded: { source: string; entry: AuditEntry }[] = [];
// An in-memory recorder for this demo only; production evidence needs durable storage.
await using scope = createAuditScope({
  async record(source, entry) { recorded.push({ source, entry }); },
});
// Declared second so the client is disposed while the scope is still open.
await using counter = await createClient({ service: createCounterService(3), scope, source: "counter" });
const count = await counter.read({});
assert.equal(count, 3);
assert.deepEqual(recorded, [{ source: "counter", entry: { event: "counter.read", payload: {} } }]);
console.log("Direct Counter:", count, "audit:", recorded[0]);
