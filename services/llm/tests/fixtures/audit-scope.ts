import { createAuditScope, type AuditEntry } from "@lychee-tools/contract";

/** Test recorder for a scope used only by clients of the given audit family. */
export function testAuditScope<E extends AuditEntry>(record: (entry: E) => Promise<void>) {
  return createAuditScope({ record: (_source, entry) => record(entry as E) });
}
