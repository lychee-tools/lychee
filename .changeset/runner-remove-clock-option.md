---
"@lychee-tools/runner": minor
---

Breaking for Runner: remove the `clock` option from `createConversationRunner` and the exported `ConversationClock` and `ConversationTimeContext` types.

Drop the top-level `clock` option. To let the model look up current time, register `createClockService({ timeZone })` from `@lychee-tools/service-clock` in `services` under a name of your choice (for example, `clock`), alongside `services.chat`. Put any time guidance in `instructions` or rely on the Service descriptions.

New turns omit the time snapshot and the associated developer message. Existing records need no migration: `ConversationRecord` still represents any persisted `turn.start.time`, and Runner replays its developer message unchanged.
