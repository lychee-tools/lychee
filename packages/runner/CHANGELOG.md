# @lychee-tools/runner

## 0.4.0

### Minor Changes

- 3029d46: Breaking: Service operation schemas are draft-07 JSON Schema objects, not TypeBox schema types. Migrate calls to `defineService` by passing literal `inputSchema` and `outputSchema` objects. Declare input `type: "object"` and list required keys explicitly; use `as const satisfies JsonSchemaObject` for shared literals and `SchemaValue<typeof schema>` in place of `Static<typeof schema>`. For complex schemas, narrow the projected JSON shape inside the client. The Runner still validates full schemas at runtime and its stored record format is unchanged.
  
  Runner and the built-in Services retain `@lychee-tools/contract` as their shared protocol peer; upgrade it together with them. Remove the direct `typebox` dependency if your code used it only for Lychee. Public operation, record, audit and usage schemas can be consumed by any compatible JSON Schema validator; replace TypeBox-specific static type extraction with the exported data types or `SchemaValue`.

### Patch Changes

- d8be90e: Add the Lychee wordmark and slogan to the package README.
- Updated dependencies [d8be90e]
- Updated dependencies [3029d46]
  - @lychee-tools/contract@0.3.0

## 0.3.0

### Minor Changes

- a41ba2f: Breaking: remove the `agent` option from `createConversationRunner`. Drop `agent` and register exactly the Services the model should reach: operations are exposed in registry order. Move business guidance from `agent.description` and `sourceInstructions` into `instructions` or Service and operation descriptions. If a Service needs a concurrency limit, enforce it in its client and report overflow as an Error.
  
  The JavaScript tool now has the fixed name `run_code` and a fixed 600 s script deadline. Update any references to a custom query tool name; `run_code` and `load_api` are reserved.
- ffc4f02: Breaking for Runner: move the `chatService` option from `createConversationRunner` into `services.chat`, and drop workarounds for the previously reserved name. The primary model entry must omit `operations` and is not bound in tool scopes. Existing records and the `chat` summary key are unchanged.
  
  Use the full registry type as the single type parameter on Conversation Runner options, handles, records, and result types that describe the registry. Audit and summary types for the primary model are inferred from the `chat` definition.
  
  The Service contract documents disposal independently of Runner; Runner-specific finalization stays in the Runner docs.
- aaa731c: Breaking for Runner: remove the `clock` option from `createConversationRunner` and the exported `ConversationClock` and `ConversationTimeContext` types.
  
  Drop the top-level `clock` option. To let the model look up current time, register `createClockService({ timeZone })` from `@lychee-tools/service-clock` in `services` under a name of your choice (for example, `clock`), alongside `services.chat`. Put any time guidance in `instructions` or rely on the Service descriptions.
  
  New turns omit the time snapshot and the associated developer message. Existing records need no migration: `ConversationRecord` still represents any persisted `turn.start.time`, and Runner replays its developer message unchanged.
- 2241905: Breaking: remove the `toolAudit` option from `createConversationRunner` and the exported `ToolAuditPolicy` type. Hosts should omit the option and remove any imports of the type. Runner no longer rechecks stop or execution ownership after persisting a Service audit entry. Stop remains best effort: an admitted write can still produce side effects.
  
  To determine what happened, the model should re-read the affected data or check the Service audit when available and the write Error's outcome summary ([#42](https://github.com/lychee-tools/lychee/pull/42)). A failed tool result does not establish that no write occurred.
- 6a71840: Breaking: remove the `tools` option from `createConversationRunner`. Omit it even if it was empty. Move each host tool into a Service operation with an input schema, an output schema, and a `read` or `write` kind. Reads are available through `run_code` and discoverable through `load_api`; writes become native `<service>_<operation>` tools that require approval. Operation methods return business results directly and throw Errors on failure.
  
  Host tools that read Job records have no direct replacement yet. See [#40](https://github.com/lychee-tools/lychee/issues/40) for model read access to Job and Conversation records.
- abaa576: Breaking: remove the host write failure projector. Drop `agent.sources.<name>.captureWriteFailure` and any imports of `CaptureWriteFailure`. Runner reports a thrown operation Error as `{ name, message }` in a failed tool result. Services that need to report a partial or uncertain write should put a readable summary in the Error message. Keep structured evidence such as `writeOutcome` in the Service audit. On `RECORDING_FAILED`, Runner no longer retains a custom failure result. See [#40](https://github.com/lychee-tools/lychee/issues/40) for future model access to audit.

### Patch Changes

- d77e58e: Link the Service and Job documentation to runnable examples of JobRunner, including audit summaries and result queries.
- Updated dependencies [d77e58e]
- Updated dependencies [ffc4f02]
  - @lychee-tools/contract@0.2.2

## 0.2.1

### Patch Changes

- 1d5a9f3: Document the order of Runner Service scope finalization and clarify how Service disposers finish audit work.
- Updated dependencies [1d5a9f3]
  - @lychee-tools/contract@0.2.1

## 0.2.0

### Minor Changes

- b953c5b: `@lychee-tools/contract` and `typebox` are now peer dependencies instead of regular dependencies, so the Services and schemas you write share one copy with Runner. Install them yourself: `npm install @lychee-tools/runner @lychee-tools/contract typebox`. The accepted ranges are `@lychee-tools/contract` `^0.2.0` and `typebox` `^1.4.9` (was `^1.3.37`). Runner now requires `@earendil-works/pi-codemode` `^1.10.0` (was `^1.3.0`), which npm installs for you.

### Patch Changes

- Updated dependencies [b953c5b]
  - @lychee-tools/contract@0.2.0
