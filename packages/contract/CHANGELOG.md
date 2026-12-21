# @lychee-tools/contract

## 0.3.0

### Minor Changes

- 3029d46: Breaking: Service operation schemas are draft-07 JSON Schema objects, not TypeBox schema types. Migrate calls to `defineService` by passing literal `inputSchema` and `outputSchema` objects. Declare input `type: "object"` and list required keys explicitly; use `as const satisfies JsonSchemaObject` for shared literals and `SchemaValue<typeof schema>` in place of `Static<typeof schema>`. For complex schemas, narrow the projected JSON shape inside the client. The Runner still validates full schemas at runtime and its stored record format is unchanged.
  
  Runner and the built-in Services retain `@lychee-tools/contract` as their shared protocol peer; upgrade it together with them. Remove the direct `typebox` dependency if your code used it only for Lychee. Public operation, record, audit and usage schemas can be consumed by any compatible JSON Schema validator; replace TypeBox-specific static type extraction with the exported data types or `SchemaValue`.

### Patch Changes

- d8be90e: Add the Lychee wordmark and slogan to the package README.

## 0.2.2

### Patch Changes

- d77e58e: Link the Service and Job documentation to runnable examples of JobRunner, including audit summaries and result queries.
- ffc4f02: Breaking for Runner: move the `chatService` option from `createConversationRunner` into `services.chat`, and drop workarounds for the previously reserved name. The primary model entry must omit `operations` and is not bound in tool scopes. Existing records and the `chat` summary key are unchanged.
  
  Use the full registry type as the single type parameter on Conversation Runner options, handles, records, and result types that describe the registry. Audit and summary types for the primary model are inferred from the `chat` definition.
  
  The Service contract documents disposal independently of Runner; Runner-specific finalization stays in the Runner docs.

## 0.2.1

### Patch Changes

- 1d5a9f3: Document the order of Runner Service scope finalization and clarify how Service disposers finish audit work.

## 0.2.0

### Minor Changes

- b953c5b: Require `typebox` 1.4.9 or later: the peer dependency range is now `^1.4.9` (was `^1.3.37`). Install `typebox@^1.4.9` in the consuming project; the package is tested against that version.

## 0.1.1

### Patch Changes

- 3679671: Ship `CHANGELOG.md` in the published package.
