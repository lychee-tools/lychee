---
"@lychee-tools/service-file-system": minor
"@lychee-tools/service-pdf": minor
---

Breaking: File System and PDF Service declarations now expose `clientFactory(audit)` instead of `createClient(audit)`. For direct use, replace `service.createClient(audit)` with `await createClient({ service, scope, source })`. Create the scope with `createAuditScope({ record })`; both helpers come from `@lychee-tools/contract`. The recorder receives `(source, entry)` and acknowledges only after durable storage; use an explicit no-op to opt out of retention. Dispose each client before disposing its audit scope. The callable audit callback now carries a readonly `signal` for acknowledgement faults. Operation results, audit entries, and write recovery evidence are unchanged.
