# LLM Schema and JSON Boundaries

Structured generation, search, and chat tools share safe JSON capture and a strict generation subset. The generation schema and business validation serve different roles.

## Safe JSON capture

Use plain or null-prototype objects, dense arrays with the standard array prototype, finite numbers, booleans, null, and strings. Object keys and string values must be well-formed Unicode. Capture copies values by reading only property descriptors. It rejects proxies, cyclic references, extra enumerable array properties, enumerable accessors or symbol keys, and non-JSON values such as functions (including an enumerable `toJSON` function). Non-enumerable metadata and hooks are excluded, and hooks are not executed.

Compact UTF-8 JSON byte counts include keys, escapes, and punctuation. Negative zero is preserved and counted as `-0`. The root has depth 0 and each value counts as one node; shared values are counted per occurrence. See the [LLM Service](LLM-SERVICE.md#request-and-response-budgets) and [Chat Service](CHAT-SERVICE.md#request-and-response-budgets) for per-call budgets.

## Strict generation subset

Strict generation uses the subset below within the limits of [OpenAI's supported schemas](https://developers.openai.com/api/docs/guides/structured-outputs#supported-schemas). A schema that already fits is sent as-is. A schema that can be projected uses the projected result. Both cases send `strict: true`.

| Variant | Keywords beyond the common `title`, `description`, and `$defs` |
| --- | --- |
| String | `type`, `minLength`, `maxLength`, same-type `enum` or `const`, and supported `pattern` and `format` |
| Number or integer | `type`, exclusive or inclusive bounds, positive `multipleOf`, and same-type `enum` or `const` |
| Boolean or null | `type`, same-type `enum` or `const` |
| Object | `type`, `properties`, `required`, and `additionalProperties: false` |
| Array | `type`, a single `items` schema, `minItems`, and `maxItems` |
| Union | A nonempty `anyOf` of supported variants |
| Reference | A local `$ref`, mutually exclusive with a type or constraints |

The root is an explicitly closed object. Each property must be listed as required exactly once; an empty object may omit `required`. Bounds must be ordered, and array and string length bounds are nonnegative safe integers. Enumerations are nonempty, have no duplicates, and match the declared type. The check verifies the shape of the schema, not that it has a valid instance. Definitions may be named `__proto__`; use another name for instance properties.

### String constraints

`format` supports `date` and `date-time`. Strict `pattern` uses a subset of Unicode regular expression syntax: literal characters and escaped punctuation, start and end anchors, character classes and ranges, `\s` or `\S`, non-surrogate `\uXXXX`, abbreviated Unicode general categories in `\p{…}` (such as `L` or `Lu` but not `Cs`), noncapturing groups, alternation, and greedy quantifiers. Wildcard dots, capturing groups, lookahead and lookbehind, backreferences, character class set operations, and lazy quantifiers remain local validation constraints. Upstream matching only guides generation; local validation against the original schema retains JavaScript semantics.

### Projection

Root properties must be explicitly required. For nested objects, a single optional property can be expanded into two closed branches, one with the property and one without it. Scalar type arrays become `anyOf`, preserving explicit null. Projection may omit unsupported string `pattern` or `format`, `uniqueItems`, and recognized `if/then` implications over finite partial objects. These changes affect generation only; the original business constraints still apply during local validation.

### References and recursion

Use `#` or a fragment JSON Pointer to refer to a schema within the same root. All definitions are checked. Projection preserves references that can continue to point to their original target schema. If the target cannot be preserved, the schema cannot be projected. Every recursive cycle must pass through an object or array. Represent recursion with symbolic references and keep the JavaScript data itself acyclic.

### Strict schema budgets

- At most 5,000 properties and 1,000 enum values in total. For a string enum with more than 250 values, its values may total at most 15,000 Unicode code points.
- Property names, definition names, and string `enum` and `const` values may total at most 120,000 Unicode code points.
- At most 100,000 schema entries, including keywords, properties, required entries, definitions, enum values, and union branches. Checking the schema itself also has a 100,000-entry scan limit.
- At most 10 levels of object or array nesting described by the schema, including the root. Recursive groups may be counted conservatively. This is not a depth limit on recursive instance values.

Shared nodes are counted per occurrence in serialization. A reference target is counted where it is defined and is not expanded again at the reference. The strict schema budget is independent of the call's JSON capture budget.
