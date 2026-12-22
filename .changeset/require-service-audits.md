---
"@lychee-tools/contract": minor
"@lychee-tools/runner": minor
"@lychee-tools/service-clock": minor
"@lychee-tools/service-file-system": minor
"@lychee-tools/service-gmail": minor
"@lychee-tools/service-llm": minor
"@lychee-tools/service-pdf": minor
---

Breaking (pre-1.0): Every Service definition must include an `audits` map. Declare each emitted event and its payload schema, or use `audits: {}` only if the Service emits no events. Let `defineService` infer the declaration, or replace explicit `Service<Client, Entry>` annotations with `Service<Client, typeof audits>`. Use `AuditEntryOf<typeof audits>` for standalone producer or reducer types.

Upgrade these packages together with `@lychee-tools/contract@^0.4.0` to satisfy the new peer floor. Migrate custom Services registered with Runner as above; existing persisted records, acknowledgement, and summary behavior are unchanged.
