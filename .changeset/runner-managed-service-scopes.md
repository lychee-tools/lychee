---
"@lychee-tools/runner": minor
---

Breaking (pre-1.0): Acquire independently managed Service clients for Jobs, Conversation Chat, and tools. Register Services with Contract’s `createService` (or a structural `clientFactory(audit)` declaration) and make every business method return a native Promise. Factories receive a source-bound audit callback with a read-only `signal`; an audit acknowledgement failure closes admission for the Job run or Conversation turn. Return an independently owned client from every acquisition rather than sharing a raw client across registrations.
