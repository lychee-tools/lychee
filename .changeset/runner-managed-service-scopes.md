---
"@lychee-tools/runner": minor
---

Breaking: migrate custom entries in `services` to Contract's `createService` or an equivalent structural declaration with `audits` and `clientFactory(audit)`. Return an independently owned client from each factory call instead of sharing a raw client across acquisitions. Make every client method return a native Promise and await injected clients' methods in Jobs and Conversation tools.

Runner acquires and closes the managed clients for Jobs, Conversation Chat, and tool bindings. Factories receive a source-bound audit callback; pass its `signal` to work that can stop on acknowledgement failure. That failure stops new managed calls and client acquisitions in the Job run or Conversation turn, even if business code catches the operation error.
