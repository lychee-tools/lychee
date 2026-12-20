---
"@lychee-tools/runner": minor
---

Breaking: remove the `agent` option from `createConversationRunner`. Drop `agent` and register exactly the Services the model should reach: operations are exposed in registry order. Move business guidance from `agent.description` and `sourceInstructions` into `instructions` or Service and operation descriptions. If a Service needs a concurrency limit, enforce it in its client and report overflow as an Error.

The JavaScript tool now has the fixed name `run_code` and a fixed 600 s script deadline. Update any references to a custom query tool name and rename host tools that use `run_code` or `load_api`; both names are reserved.
