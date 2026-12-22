<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://lychee.tools/brand/wordmark-dark.svg">
  <img src="https://lychee.tools/brand/wordmark-banner.svg" alt="Lychee" width="360">
</picture>

Build AI apps fast from plug-and-play services.

# Service contract (`@lychee-tools/contract`)

A **Service** is an execution capability supplied to an executor. It defines a scoped client, audit evidence, and an optional pure summary; the executor owns when that capability is created and disposed. Service authors should use this document for the shape and behavioral obligations of a Service, and the [Open Responses subset](OPEN-RESPONSES.md) and [chat audit](#chat-audit) conventions for a conversation model.

Install with `npm install @lychee-tools/contract`. The browser-safe entry exports the Service and Operation types, `defineService`, JSON Schema types, audit helpers, and the [chat model contract](#chat-model-service). Contract has no dependencies or peers. The consuming project's tsconfig `lib` must include `esnext` or `esnext.disposable` for `AsyncDisposable` and `Symbol.asyncDispose`. The package ships ESM and TypeScript declarations for browsers and Node.js 24 or later.

## Service and Operation

A **Service** describes a scoped client. The execution party chooses its registration name. A Service has a nonempty description, creates a client with `createClient(audit)`, and may supply a pure `summarizeAudit`. The client type extends `object`, and disposal is optional: a client may provide an own data property named `Symbol.asyncDispose`, with the standard asynchronous-disposable signature. The execution party owns acknowledgment of audit records and calls a captured disposer when the scope ends.

An **Operation** describes one string-keyed client method offered for model use. Its key is the client method name; symbol keys, including `Symbol.asyncDispose`, never become operations. Omit `operations` for a programmatic-only Service. Each operation has a description, a `read` or `write` kind, and [JSON Schema documents](#operation-schemas) for one object request and the business result. Supply the method's TypeScript signature independently of these schemas.

Use ordinary or null-prototype objects, own enumerable data properties for definitions and string-keyed client methods, and an optional own data-property `[Symbol.asyncDispose]` (which need not be enumerable). The execution party captures an independent snapshot while preserving the original receiver at execution. Symbol lifecycle accessors and inherited disposers are invalid; other symbol client members are unsupported. `defineService` returns the supplied definition unchanged: it checks types, but does not open a client, capture or validate schemas, or add policy. Let `defineService` infer the definition when declaring operations or audit events. An operation is neither a provider wire tool nor an approval.

Every Service declares its [audit events](#declare-audit-events) independently of its operations.

### Operation schemas

Pass ordinary or null-prototype JSON Schema objects as `inputSchema` and `outputSchema`. Use draft-07: the input root explicitly declares `type: "object"` and has no root `$ref`; the output root is a schema object for any JSON value. For example, a boolean result uses `{ type: "boolean" }`, not a boolean schema at the root. Nested boolean schemas are allowed. Runner's [schema admission and validation rules](https://github.com/lychee-tools/lychee/blob/main/packages/runner/CONVERSATION.md#operation-schema-validation) apply when it exposes operations to a model. Direct calls and Jobs still call the client programmatically; the client owns their validation.

Keep schema literals narrow. Inline declarations are inferred; for a reused constant, use `as const satisfies JsonSchemaObject` rather than annotating it as the broad `JsonSchemaObject` type. For example:

```ts
import type { JsonSchemaObject, SchemaValue } from "@lychee-tools/contract";

const inputSchema = {
  type: "object",
  properties: { name: { type: "string", minLength: 1 }, loud: { type: "boolean" } },
  required: ["name"],
  additionalProperties: false,
} as const satisfies JsonSchemaObject;
type Request = SchemaValue<typeof inputSchema>; // { name: string; loud?: boolean }
```

`defineService` checks that the object shape projected from the input is assignable to the method's request parameter and that the awaited result is assignable to the projected output. `SchemaValue` projects primitive types, literal `const`/`enum`, object `properties`/`required`, dictionaries, homogeneous arrays, and `anyOf`/`oneOf` branches. It is a structural approximation, not a validator or an exact TypeScript encoding of closed objects, bounds, formats, or combined constraints. Tuple items, references, and untyped parts use broader JSON types; deeper subtrees also fall back to JSON types. For a complex request, accept the projected shape at the client boundary, then narrow to the specific business type with a runtime check. No schema builder or validator type is part of this interface.

## Service audit

Audit entries are facts intended for durable storage. They are distinct from application logs, method calls, and user approvals. The Service supplies the event and payload; the execution party binds the registration source. A supplied payload must be a safe JSON object: an ordinary or null-prototype object with safe JSON values.

Await `audit` before reporting operation success. When recording, the execution party acknowledges only after the entry is durably stored. Acknowledgement attests to recording, not to transmission, billing, or any other side effect. Some Services, such as [Chat](#chat-audit), also use request acknowledgement as a gate before external work. A rejected acknowledgement is a recording failure, not a rollback. A missing response does not prove there was no effect, and a missing measurement is not zero. A direct caller that deliberately opts out of retention can supply a no-op callback; that does not create durable evidence.

Treat event names, field meanings, and measurement units as stable once written. Describe what was observed and when, including units for quantities. Evolve additively by default: add optional fields or new events and account for their absence in older records. Use a new field or event for a different meaning rather than reinterpreting existing evidence. An event description should make sense without access to the client or its live state.

### Declare audit events

Pass `audits` to `defineService` as an object keyed by the exact, nonblank event names. Each `AuditEvent` has a `description` and, for events with a payload, a draft-07 `payloadSchema`. Use a schema object that [projects](#operation-schemas) to a JSON object, or to a union of object shapes. With a schema, the payload is required, even if the schema permits `{}`. Omit `payloadSchema` for an event that carries no payload.

`defineService` uses the same event-discriminated union for the callback in `createClient` and the stream in `summarizeAudit`. Keep the declaration narrow when sharing it: use `as const satisfies AuditEvents`. Use `AuditEntryOf<typeof audits>` to name the union for separately typed producers or reducers. For example, if TypeScript needs an explicit factory signature alongside `operations`, annotate its audit parameter as `AuditCallback<AuditEntryOf<typeof audits>>` and supply the client return type.

```ts
import { defineService, type AuditEvents } from "@lychee-tools/contract";

const audits = {
  "meter.read": {
    description: "A byte count was observed by reading the meter.",
    payloadSchema: {
      type: "object",
      properties: { bytes: { type: "integer", minimum: 0 } },
      required: ["bytes"],
    },
  },
  "meter.closed": { description: "The meter client was closed." },
} as const satisfies AuditEvents;

const service = defineService({
  description: "Read a scoped byte meter.",
  audits,
  async createClient(audit) {
    return {
      async read() {
        await audit({ event: "meter.read", payload: { bytes: 5 } });
        return 5;
      },
      async [Symbol.asyncDispose]() {
        await audit({ event: "meter.closed" });
      },
    };
  },
  async summarizeAudit(entries) {
    let observedBytes = 0;
    for await (const entry of entries) {
      if (entry.event === "meter.read") observedBytes += entry.payload.bytes;
    }
    return { observedBytes };
  },
});
```

The `audits` property is required; supply `audits: {}` only when the Service emits no events. Its callback then accepts no entries. A Service can emit audits without defining `summarizeAudit`.

Prefer inference from `defineService`. When explicitly typing a definition, use `Service<Client, typeof audits>` to retain the declaration and derive both callback types from it. `Service<Client>` describes a Service with no events and still requires `audits: {}`.

The declaration describes facts and enables structural type checking. It does not validate runtime values or historical records, change recording or acknowledgement policy, or authorize exposing audit data or descriptions to a model. Runner applies its [Service audit validation rules](https://github.com/lychee-tools/lychee/blob/main/packages/runner/README.md#service-registration-and-audit-sources) at registration and recording, and checks inputs to result derivation against the current declarations. See the runnable [counter Service](https://github.com/lychee-tools/lychee/blob/main/examples/basic/counter.ts) for a read operation that waits for audit acknowledgement before returning.

## How a Service is used

At a conceptual level, a Service client belongs to one of these scopes:

| Consumer scope | Client lifetime and caller |
| --- | --- |
| One programmatic run | One client is created for each run, then disposed when the run ends. The run's own code calls the client. |
| One model tool call | Each admitted outer tool call gets one scope. Nested calls share that scope, and all clients are disposed when the call ends. The model drives these tools, so each write operation requires the user's approval. |
| The conversation model | A model client is created on demand while the model is active. The execution party disposes it before waiting for a user's decision and creates a new client on demand when processing continues. The execution party calls the model. |

For a Service author, these lifetimes mean:

- Keep clients short-lived and assume that the same factory can be asked to create them repeatedly. Open resources on demand, release them in `[Symbol.asyncDispose]()`, and do not keep mutable state shared between clients. Omit the disposer for a resource-free client.
- `[Symbol.asyncDispose]()` drains work that the client started, including awaiting acknowledgement of final audit entries for that work before returning. The factory cleans up any resource that it did not hand over to an acquired client. The execution party disposes an acquired client once for its scope and skips clients without a captured disposer.
- Follow the [audit acknowledgement obligation](#service-audit) before reporting operation success.
- A read operation may be called more than once. A write operation executes at most once for each approval; before approval, its arguments are validated against `inputSchema`, and each returned result is validated against `outputSchema`.
- `summarizeAudit` receives the complete audit stream for its registration source after the run is terminal. Authors must derive the result only from that frozen stream.

## Pure summaries

A summary is a projection of the recorded facts. Rebuilding applies the current `summarizeAudit` logic to those facts; it does not rerun the Service, recover missing evidence, or promise to reproduce the original summary. A Service with no reducer has no summary key; a reducer receives an empty stream when its source has no entries. A zero count of observed records is not evidence that an unobserved effect or quantity was zero.

A `summarizeAudit` author has these obligations:

- Derive the result solely from the supplied audit stream, with no external state or side effects.
- Handle frozen entries, including an empty stream.
- Finish reading the stream before returning.
- Make at most 16 sequential passes over the stream, with one iterator active at a time.
- Return a safe JSON result. The complete summary is limited to 1,000,000 UTF-8 bytes, 128 levels, and 100,000 nodes.

## Chat model Service

`ChatModel.chat(request)` uses the [Open Responses subset](OPEN-RESPONSES.md). `ChatRequest` supplies `instructions`, ordered `input` items, `tools`, and an optional local cancellation signal. Each tool's `parameters` is a JSON Schema supplied by the caller and kept within `chatParameterLimits` (UTF-8 JSON bytes, depth counted from the root at zero, and nodes). A `ChatModel` accepts any schema within these limits.

The promise resolves to a `ChatResult`: `completed` carries ordered output items; `failed`, `refused`, and `incomplete` carry an error with `code` and `message`. This interface covers text and function tools; transport, streaming, and provider extensions belong to the adapter. A chat Service client may provide `[Symbol.asyncDispose]()` to close acquired model/transport resources.

### Chat audit

`ChatAuditEntry` is this contract's Service audit convention, not part of [Open Responses](OPEN-RESPONSES.md), which defines wire requests, responses, items, and streaming events. Each logical call uses a nonempty `callId`, unique within the turn; `chat.request` and `chat.response` for the same call share that ID. The response includes `status` and carries a safe `ChatError` only for `failed`, `refused`, or `incomplete`. Cancellation is recorded as `cancelled` and returns a `failed` result.

Await the durable `chat.request` acknowledgement before starting provider work, and await the durable `chat.response` acknowledgement before delivering a `ChatResult`. Live completion requires both entries. Local rejection or pre-cancellation can leave only a non-completed response; a response recording failure or an interruption can leave only a request. Acknowledgements attest to recording, not transmission or billing.
