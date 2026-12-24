# @lychee-tools/service-clock

## 0.3.0

### Minor Changes

- cf95db1: Breaking (pre-1.0): Every Service definition must include an `audits` map. Declare each emitted event and its payload schema, or use `audits: {}` only if the Service emits no events. Let `defineService` infer the declaration, or replace explicit `Service<Client, Entry>` annotations with `Service<Client, typeof audits>`. Use `AuditEntryOf<typeof audits>` for standalone producer or reducer types.
  
  Upgrade these packages together with `@lychee-tools/contract@^0.4.0` to satisfy the new peer floor. Migrate custom Services registered with Runner as above; existing persisted records, acknowledgement, and summary behavior are unchanged.

### Patch Changes

- af93f6e: Declare that Clock produces no audit events. Clock reads and result summaries are unchanged.
- 46f3f7b: Fix links to repository documentation and test sources in the published package guides. Document installation with the Contract peer for Runner and the affected Services, including how to rebuild Runner's native file-lock binding after npm 12 approval.
- 59eb55a: Clarify when Service authors retain business audit evidence rather than trace calls, and link the built-in Service guides to the shared rule. Clock still emits no audit events; callers retain the time values they actually use when needed to explain a decision. No runtime behavior or record format changes.
- Updated dependencies [c89a79c]
- Updated dependencies [00a6477]
- Updated dependencies [46f3f7b]
- Updated dependencies [cf95db1]
- Updated dependencies [59eb55a]
- Updated dependencies [3129fa1]
  - @lychee-tools/contract@0.4.0

## 0.2.0

### Minor Changes

- 3029d46: Breaking: Service operation schemas are draft-07 JSON Schema objects, not TypeBox schema types. Migrate calls to `defineService` by passing literal `inputSchema` and `outputSchema` objects. Declare input `type: "object"` and list required keys explicitly; use `as const satisfies JsonSchemaObject` for shared literals and `SchemaValue<typeof schema>` in place of `Static<typeof schema>`. For complex schemas, narrow the projected JSON shape inside the client. The Runner still validates full schemas at runtime and its stored record format is unchanged.
  
  Runner and the built-in Services retain `@lychee-tools/contract` as their shared protocol peer; upgrade it together with them. Remove the direct `typebox` dependency if your code used it only for Lychee. Public operation, record, audit and usage schemas can be consumed by any compatible JSON Schema validator; replace TypeBox-specific static type extraction with the exported data types or `SchemaValue`.

### Patch Changes

- d8be90e: Add the Lychee wordmark and slogan to the package README.
- Updated dependencies [d8be90e]
- Updated dependencies [3029d46]
  - @lychee-tools/contract@0.3.0
