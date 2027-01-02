---
"@lychee-tools/service-file-system": minor
"@lychee-tools/service-pdf": minor
---

Breaking: File System and PDF Service declarations now expose `clientFactory(audit)` instead of `createClient(audit)`. Hosts should create an audit scope with `createAuditScope({ record })` and acquire clients with `createClient({ service, scope, source })`, both from `@lychee-tools/contract`. The recorder receives `(source, entry)` and acknowledges only after durable storage; use an explicit no-op to opt out of retention. Dispose each client before disposing its audit scope. The callable audit callback now carries a readonly `signal` for acknowledgement faults. Operation results, audit entries, and write recovery evidence are unchanged.
