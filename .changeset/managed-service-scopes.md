---
"@lychee-tools/contract": minor
---

Breaking: replace `defineService` with `createService(definition)`, the inference, Operation-checking and shallow snapshot helper. Use the structural `Service<Client, typeof audits>` type for authored declarations. Rename the author factory from `createClient(audit)` to `clientFactory(audit)`. Its `AuditCallback<TEntry>` is still callable, and now has a required read-only `signal` for cooperative acknowledgement-failure notification. Return a native Promise from all public business methods, including unaudited methods.

Hosts use `await using scope = createAuditScope({ record: persistAuditDurably })` followed by `await using client = await createClient({ service, scope, source })`. The recorder receives `(source, entry)`; use an explicit no-op to opt out of retention. The client owns its resources and must be disposed before the scope. The scope drains submitted ACKs, not factories or clients, then awaits its optional options `[Symbol.asyncDispose]` for recorder resources it owns. Leave the disposer off when recorder resources are shared and released by an external owner. Await acquisitions and calls before releasing the scope so admitted work and cleanup can record final evidence.
