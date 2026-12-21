---
"@lychee-tools/contract": minor
"@lychee-tools/runner": minor
"@lychee-tools/service-clock": minor
"@lychee-tools/service-file-system": minor
"@lychee-tools/service-gmail": minor
"@lychee-tools/service-llm": minor
"@lychee-tools/service-pdf": minor
---

Breaking: Service operation schemas are draft-07 JSON Schema objects, not TypeBox schema types. Migrate calls to `defineService` by passing literal `inputSchema` and `outputSchema` objects. Declare input `type: "object"` and list required keys explicitly; use `as const satisfies JsonSchemaObject` for shared literals and `SchemaValue<typeof schema>` in place of `Static<typeof schema>`. For complex schemas, narrow the projected JSON shape inside the client. The Runner still validates full schemas at runtime and its stored record format is unchanged.

Runner and the built-in Services retain `@lychee-tools/contract` as their shared protocol peer; upgrade it together with them. Remove the direct `typebox` dependency if your code used it only for Lychee. Public operation, record, audit and usage schemas can be consumed by any compatible JSON Schema validator; replace TypeBox-specific static type extraction with the exported data types or `SchemaValue`.
