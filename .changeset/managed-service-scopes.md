---
"@lychee-tools/contract": minor
---

Breaking: `defineService` now accepts a `ServiceDefinition` and produces the only supported executable `Service`. Authors migrate `createClient(audit)` to `createClient({ audit, signal })` and return a `Promise` from every business method, even for unaudited or programmatic-only methods. Callers migrate to `await using scope = createServiceScope({ audit: persistAuditDurably })` and `await service.createClient(scope.createContext(source))`, then await the client's methods. To opt out of retention explicitly, use `{ audit: () => Promise.resolve() }`. Managed scopes close clients and latch a rejected audit acknowledgement across all their clients. Metadata-only use does not require client creation.
