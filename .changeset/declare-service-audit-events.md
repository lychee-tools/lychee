---
"@lychee-tools/contract": minor
---

Add optional `audits` declarations to `defineService`. Derive event-discriminated audit entry types from payload JSON Schemas so a Service's client and summary use the same contract. Definitions without a declaration retain their existing audit types. Document acknowledgement, stable persisted evidence, and rebuilding summaries from recorded facts.
