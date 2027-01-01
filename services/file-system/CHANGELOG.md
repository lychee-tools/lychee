# @lychee-tools/service-file-system

## 0.3.0

### Minor Changes

- 00c162b: Declare request and response audit payload schemas on File System and PDF Service definitions. The schemas describe the existing records, including confirmed and uncertain write effects. Recording, acknowledgement, and audit summaries are unchanged.
  
  The exported audit entry types now distinguish operation- and status-specific fields. Narrow by `event`, `payload.operation`, and `payload.status` (for responses) before accessing fields present only on those branches.
- cf95db1: Breaking (pre-1.0): Every Service definition must include an `audits` map. Declare each emitted event and its payload schema, or use `audits: {}` only if the Service emits no events. Let `defineService` infer the declaration, or replace explicit `Service<Client, Entry>` annotations with `Service<Client, typeof audits>`. Use `AuditEntryOf<typeof audits>` for standalone producer or reducer types.
  
  Upgrade these packages together with `@lychee-tools/contract@^0.4.0` to satisfy the new peer floor. Migrate custom Services registered with Runner as above; existing persisted records, acknowledgement, and summary behavior are unchanged.

### Patch Changes

- 46f3f7b: Fix links to repository documentation and test sources in the published package guides. Document installation with the Contract peer for Runner and the affected Services, including how to rebuild Runner's native file-lock binding after npm 12 approval.
- 6999e31: Count repeated audit responses only once per call in File System and PDF summaries, including both confirmed and uncertain write effects.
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

- 1e27a69: Publish counts of confirmed and uncertain writes in Runner summaries under each File System or PDF Service's registration name. Both packages also export their pure audit summarizer and its result type for direct use.
- 841a86e: Breaking: rename `writeOutcome` to `effects` on response audit payloads and on the `result` returned by each service's write-failure capture helper. Replace imports of `CreateDirectoryOutcome` with `FileSystemEffects` and `PdfWriteOutcome` with `PdfEffects`. In PDF audit, read confirmed outputs from `effects.created` instead of `writeOutcome.published`. To find destinations previously listed in `notPublished`, subtract the created and uncertain paths from the request's destinations.
- f2cebc8: Breaking: the File System and PDF write-failure capture helpers and their recording-failure flag are removed. Replace calls to the helpers with `error.effects` after checking `error instanceof FileSystemError` or `error instanceof PdfError`, respectively.
- 3029d46: Breaking: Service operation schemas are draft-07 JSON Schema objects, not TypeBox schema types. Migrate calls to `defineService` by passing literal `inputSchema` and `outputSchema` objects. Declare input `type: "object"` and list required keys explicitly; use `as const satisfies JsonSchemaObject` for shared literals and `SchemaValue<typeof schema>` in place of `Static<typeof schema>`. For complex schemas, narrow the projected JSON shape inside the client. The Runner still validates full schemas at runtime and its stored record format is unchanged.
  
  Runner and the built-in Services retain `@lychee-tools/contract` as their shared protocol peer; upgrade it together with them. Remove the direct `typebox` dependency if your code used it only for Lychee. Public operation, record, audit and usage schemas can be consumed by any compatible JSON Schema validator; replace TypeBox-specific static type extraction with the exported data types or `SchemaValue`.

### Patch Changes

- d8be90e: Add the Lychee wordmark and slogan to the package README.
- Updated dependencies [d8be90e]
- Updated dependencies [3029d46]
  - @lychee-tools/contract@0.3.0

## 0.1.1

### Patch Changes

- abaa576: Document Service audit as the source of structured write evidence when using Runner. The Services' programmatic error inspection helpers are unchanged.
- a42224a: Summarize recorded write outcomes in directory creation and PDF write error messages, within Runner's tool message limit. Errors identify confirmed, uncertain, and (for PDF) unpublished outputs when recorded, and advise checking uncertain paths before retrying. Error codes, audit records, and programmatic inspection helpers are unchanged.
- Updated dependencies [d77e58e]
- Updated dependencies [ffc4f02]
  - @lychee-tools/contract@0.2.2

## 0.1.0

- Introduce the File System Service for macOS and Linux with metadata listing, guarded move, and guarded Trash-only delete. The host's root is resolved once at construction and pinned to the resolved directory.
- Create directories with optional parent creation and trusted partial-failure evidence.
