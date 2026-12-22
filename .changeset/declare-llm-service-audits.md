---
"@lychee-tools/service-llm": minor
---

Declare the LLM and Chat Service audit events and payload schemas on the Service definitions. Audit callback and reducer types now describe the retained JSON, rather than the broader programmatic request and result types. If you construct audit records in TypeScript, use the schema-derived record types for the JSON payloads. Persisted records, acknowledgement, privacy boundaries, and usage summaries are unchanged.

Upgrade `@lychee-tools/contract` to the accompanying minor release for the `audits` declaration types.
