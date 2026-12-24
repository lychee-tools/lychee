# @lychee-tools/service-llm

## 0.3.0

### Minor Changes

- 0bd5ff1: Declare the LLM and Chat Service audit events and payload schemas on the Service definitions. Audit callback and reducer types now describe the retained JSON, rather than the broader programmatic request and result types. If you construct audit records in TypeScript, use the schema-derived record types for the JSON payloads. Persisted records, acknowledgement, privacy boundaries, and usage summaries are unchanged.
  
  Upgrade `@lychee-tools/contract` to the accompanying minor release for the `audits` declaration types.
- cf95db1: Breaking (pre-1.0): Every Service definition must include an `audits` map. Declare each emitted event and its payload schema, or use `audits: {}` only if the Service emits no events. Let `defineService` infer the declaration, or replace explicit `Service<Client, Entry>` annotations with `Service<Client, typeof audits>`. Use `AuditEntryOf<typeof audits>` for standalone producer or reducer types.
  
  Upgrade these packages together with `@lychee-tools/contract@^0.4.0` to satisfy the new peer floor. Migrate custom Services registered with Runner as above; existing persisted records, acknowledgement, and summary behavior are unchanged.

### Patch Changes

- c89a79c: Clarify shared Service, Operation, audit, and summary obligations separately from Runner execution and storage rules and LLM adapter behavior. This documentation change does not change runtime behavior.
- 402e35f: Fix links to the Service contract, Runner, and contributor guides in the published LLM and Chat documentation. Document how to install the package with its only peer, `@lychee-tools/contract`.
- c3ba00c: Document the npm 12 install-script decision for the transitive `protobufjs` dependency.
- 59eb55a: Clarify when Service authors retain business audit evidence rather than trace calls, and link the built-in Service guides to the shared rule. Clock still emits no audit events; callers retain the time values they actually use when needed to explain a decision. No runtime behavior or record format changes.
- 638f284: Keep invalid usage observations from overriding Codex outcomes or discarding independent audit metadata. Enforce safe token totals and boolean search completeness, require associated evidence for complete search counts, and reject credential echoes in structured business results without rewriting them.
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
- 4fb102d: Allow Node-only TypeScript projects to check the public LLM and Chat declarations with `skipLibCheck: false`, while keeping pi-ai credential stores compatible.
- Updated dependencies [d8be90e]
- Updated dependencies [3029d46]
  - @lychee-tools/contract@0.3.0

## 0.1.1

### Patch Changes

- ffc4f02: Breaking for Runner: move the `chatService` option from `createConversationRunner` into `services.chat`, and drop workarounds for the previously reserved name. The primary model entry must omit `operations` and is not bound in tool scopes. Existing records and the `chat` summary key are unchanged.
  
  Use the full registry type as the single type parameter on Conversation Runner options, handles, records, and result types that describe the registry. Audit and summary types for the primary model are inferred from the `chat` definition.
  
  The Service contract documents disposal independently of Runner; Runner-specific finalization stays in the Runner docs.
- Updated dependencies [d77e58e]
- Updated dependencies [ffc4f02]
  - @lychee-tools/contract@0.2.2
