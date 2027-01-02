---
"@lychee-tools/service-llm": minor
---

Breaking: LLM and Chat now use managed Contract clients. For direct use, replace `service.createClient(audit)` with `createAuditScope({ record })` and `await createClient({ service, scope, source })` from `@lychee-tools/contract`. The recorder receives `(source, entry)` and acknowledges storage with a Promise. Declare the scope before its clients with `await using` so each client is disposed before the scope. Low-level author code uses `clientFactory(audit)`, whose callback includes a read-only `signal` for acknowledgement faults.

The shared scope now owns acknowledgement faults and reports them when disposed; client disposal drains work and reports resource cleanup failures. Catching an operation's audit error does not clear the scope fault. Request and response evidence and the LLM and Chat operation audit error shapes are unchanged.
