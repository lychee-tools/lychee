---
"@lychee-tools/runner": minor
---

Breaking: remove the `tools` option from `createConversationRunner`. Omit it even if it was empty. Move each host tool into a Service operation with an input schema, an output schema, and a `read` or `write` kind. Reads are available through `run_code` and discoverable through `load_api`; writes become native `<service>_<operation>` tools that require approval. Operation methods return business results directly and throw Errors on failure.

Host tools that read Job records have no direct replacement yet. See [#40](https://github.com/lychee-tools/lychee/issues/40) for model read access to Job and Conversation records.
