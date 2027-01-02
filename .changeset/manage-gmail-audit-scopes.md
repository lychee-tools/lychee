---
"@lychee-tools/service-gmail": minor
---

Breaking: replace direct `service.createClient(audit)` calls with `await createClient({ service, scope, source })` from `@lychee-tools/contract`, using a scope from `createAuditScope({ record })`. Dispose the client before closing the scope. `GmailClient` describes the Promise-returning read methods; the managed wrapper supplies async disposal. The low-level Service hook is now `clientFactory(audit)`, with a callable audit carrying a readonly `signal`; the old `GmailClientOptions` type is removed.

The scope, not the client disposer, now latches audit acknowledgement failures and reports the fault on close. Managed admission now uses Contract's rejections instead of Gmail's `CONTEXT_CLOSED`. Gmail still rejects an operation whose audit callback fails with its phase and record in `GmailAuditError`. A fault cancels pending read work cooperatively without cancelling OAuth refresh shared with other scopes.
