---
"@lychee-tools/runner": minor
---

Breaking: remove the `toolAudit` option from `createConversationRunner` and the exported `ToolAuditPolicy` type. Hosts should omit the option and remove any imports of the type. Runner no longer rechecks stop or execution ownership after persisting a Service audit entry. Stop remains best effort: an admitted write can still produce side effects.

To determine what happened, the model should re-read the affected data or check the Service audit when available and the write Error's outcome summary ([#42](https://github.com/lychee-tools/lychee/pull/42)). A failed tool result does not establish that no write occurred.
