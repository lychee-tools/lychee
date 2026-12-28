<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://lychee.tools/brand/wordmark-dark.svg">
  <img src="https://lychee.tools/brand/wordmark-banner.svg" alt="Lychee" width="360">
</picture>

Build AI apps fast from plug-and-play services.

# Service contract (`@lychee-tools/contract`)

A **Service** is an execution capability supplied to an executor. It defines how to create a scoped client, what [audit evidence](#service-audit) it emits, and optionally how to [summarize](#pure-summaries) that evidence. A Service used as a conversation model also follows the [Chat model contract](#chat-model-service).

Install with `npm install @lychee-tools/contract`. The browser-safe entry exports the Service and Operation types, `createService`, JSON Schema types, audit helpers, and the [chat model contract](#chat-model-service). Contract has no dependencies or peers. The consuming project's tsconfig `lib` must include `esnext` or `esnext.disposable` for `AsyncDisposable` and `Symbol.asyncDispose`. The package ships ESM and TypeScript declarations for browsers and Node.js 24 or later.

## Service and Client

A `ServiceDefinition` describes a Service and provides its author-side `clientFactory(audit)` factory. `createService(definition)` is the only supported way to turn it into an executable `Service`. It captures the own enumerable `clientFactory` function without invoking it or changing the definition. The new, frozen Service exposes only the managed `createClient` for acquisition; it does not expose `clientFactory`. Keep `createClient` reserved for the managed Service. Metadata is retained by shallow descriptor copy; nested schemas are not copied or validated. Prefer inference for literal declarations. `isService(value)` distinguishes a managed Service from an author definition or a structural copy. Metadata-only use (for example, reading schemas or reducing recorded entries) does not require a client.

### How a Service is used

A host creates an `AuditScope` with `createAuditScope({ async record(source, entry) { … } })` and acquires a managed client only through `service.createClient(scope, source)`, where `source` is a nonempty string chosen by the host. The scope owns client lifetime and shares admission and audit fault state. An author factory receives neither the scope nor the source. It receives a callable `Audit<TEntry>`: await `audit(entry)` for acknowledgement, and pass its read-only `audit.signal` to work that can stop cooperatively on audit failure. Pass `audit` directly to helpers that need it. An entry-only helper can accept `AuditCallback<TEntry>`, which does not require a signal; the host's only option is the required two-argument `record` callback (`AuditScopeOptions["record"]`).

```ts
import { createAuditScope, createService } from "@lychee-tools/contract";

const counter = createService({
  description: "A scoped counter.",
  audits: { "counter.read": { description: "The counter was read." } },
  async clientFactory(audit) {
    return {
      async read() {
        await audit({ event: "counter.read" });
        return 1;
      },
    };
  },
});

// This host explicitly opts out of audit retention. A recording host supplies
// `record(source, entry)` and resolves it only when the entry is durably recorded.
await using scope = createAuditScope({ record: () => Promise.resolve() });
const counts = await counter.createClient(scope, "counts");
const count = await counts.read();
```

Use ordinary or null-prototype client objects with own enumerable string methods, and return a native `Promise` from the factory and every business method. No `async` keyword is required (for example, `read: () => Promise.resolve(1)`). Managed methods retain the original receiver and start synchronously at admission, even if extracted from the client. Synchronous throws and denied admission reject the returned Promise. Use `audits: {}` and omit calls to `audit` for a Service with no audit evidence.

Every managed client can be closed early with `[Symbol.asyncDispose]()`; otherwise its scope closes it. Authors may omit the native disposer on a resource-free client. A supplied native disposer must be an own data property, but need not be enumerable. It coordinates resources and any background work not returned to the host; it can still await acknowledgements while closing. A failed factory cleans up anything it has not handed over. Scope shutdown stops new acquisitions and calls, starts disposal without waiting for in-flight calls that may depend on cleanup, and waits for in-flight acquisition, operations, disposal, and all admitted audits. Disposers are captured and invoked once, including for late handoffs. Closing one client does not close the scope. Normal shutdown drains without aborting `audit.signal`.

Within a scope, registrations returning the same client root share one managed view and disposal. An audit keeps the source bound to the emitting factory's audit function, which need not be the registration used to call the method. Factories should not reuse a client root across independent scopes. Compatible Contract copies in the same JavaScript realm recognize the same issued scopes through a versioned weak registry. A structural copy of a scope cannot acquire clients. This is a cooperating-code API, not an in-process sandbox. Hosts still own source policy, registration/schema validation, and any host-specific checks (such as Proxy detection in Node); the portable API does not claim to detect Proxies.

## Operations

An **Operation** describes one string-keyed client method offered for model use. Its key is the client method name; symbol keys, including `Symbol.asyncDispose`, never become operations. Omit `operations` for a programmatic-only Service. Each operation has a description, a `read` or `write` kind, and [JSON Schema documents](#operation-schemas) for one object request and the business result. Supply the method's TypeScript signature independently of these schemas. An operation is neither a provider wire tool nor an approval.

All client methods use the same managed Promise boundary, with or without an Operation declaration. The client owns programmatic input validation. For model use, see Runner's [tool binding](https://github.com/lychee-tools/lychee/blob/main/packages/runner/CONVERSATION.md#conversation-configuration-and-tool-binding), [schema admission and validation](https://github.com/lychee-tools/lychee/blob/main/packages/runner/CONVERSATION.md#operation-schema-validation), and [write approval](https://github.com/lychee-tools/lychee/blob/main/packages/runner/CONVERSATION.md#write-tools-and-user-approval) policies.

### Operation schemas

Pass ordinary or null-prototype JSON Schema objects as `inputSchema` and `outputSchema`. Use draft-07: the input root explicitly declares `type: "object"` and has no root `$ref`; the output root is a schema object for any JSON value. For example, a boolean result uses `{ type: "boolean" }`, not a boolean schema at the root. Nested boolean schemas are allowed.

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

`createService` checks that the object shape projected from the input is assignable to the method's request parameter and that the awaited result is assignable to the projected output. `SchemaValue` projects primitive types, literal `const`/`enum`, object `properties`/`required`, dictionaries, homogeneous arrays, and `anyOf`/`oneOf` branches. It is a structural approximation, not a validator or an exact TypeScript encoding of closed objects, bounds, formats, or combined constraints. Tuple items, references, and untyped parts use broader JSON types; deeper subtrees also fall back to JSON types. For a complex request, accept the projected shape at the client boundary, then narrow to the specific business type with a runtime check. No schema builder or validator type is part of this interface.

## Service audit

Audit selectively preserves durable business evidence. It is not a complete trace of Service calls, a diagnostic log, or a record of user approvals. The Service supplies the event and any payload. A supplied payload must be a safe JSON object: an ordinary or null-prototype object with safe JSON values.

### Choose evidence to retain

As a Service author:

- Record the durable effects of the main business action. Also record evidence of writes that may have partially taken effect or whose outcome is uncertain, even when the call fails. Distinguish confirmed effects from possible effects.
- Record observed resource consumption that needs to be accounted for, even on a failed call.
- Retain the evidence needed to trace external access where traceability matters. Preserve the necessary evidence of observations that affect a decision and cannot be retrieved again as observed. Leave that decision evidence to the caller if only it knows which value mattered: when needed and not already captured in durable records, the caller records the value actually used and the decision it informed.

Choose the minimum facts sufficient for each logical business action. Pure computation usually needs no audit, and facts already adequately preserved in other records need not be copied. An operation's `read` or `write` kind does not decide what to retain, and internal attempts need separate entries only when they add necessary evidence. Missing evidence does not establish that an action did not happen or that consumption was zero.

This rule governs what authors retain; it does not require the executor to trace every operation. Follow any protocol-specific requirements, such as [Chat audit](#chat-audit), and the [acknowledgement rules](#audit-acknowledgement).

### Declare audit events

Every Service definition has an `audits` object, independent of its operations. Key it by exact, nonblank event names. Each `AuditEvent` has a nonblank `description` and, for events with a payload, a draft-07 `payloadSchema`. Use a schema object that [projects](#operation-schemas) to a JSON object or a union of object shapes. With a schema, the payload is required, even if the schema permits `{}`. Omit `payloadSchema` for an event that carries no payload. Use `audits: {}` only when the Service emits no events; its callback then accepts no entries. A Service can emit audits without defining `summarizeAudit`.

`createService` uses the same event-discriminated union for the callback in `clientFactory` and the stream in `summarizeAudit`. Keep the declaration narrow when sharing it: use `as const satisfies AuditEvents`. Use `AuditEntryOf<typeof audits>` to name the union for separately typed producers or reducers. For example, if TypeScript needs an explicit factory signature alongside `operations`, annotate its parameter as `Audit<AuditEntryOf<typeof audits>>` and supply the client return type.

```ts
import { createService, type AuditEvents, type ServiceDefinition } from "@lychee-tools/contract";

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

type MeterClient = { read(): Promise<number> };
const definition = {
  description: "Read a scoped byte meter.",
  audits,
  async clientFactory(audit) {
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
} as const satisfies ServiceDefinition<MeterClient, typeof audits>;

const service = createService(definition);
const testVariant = createService({ ...definition, description: "Read the test byte meter." });
```

Use `as const satisfies ServiceDefinition<Client, typeof audits>` to type the callbacks and keep the definition’s literal metadata. To reuse a factory or derive a variant, start from that raw definition and call `createService` with the resulting definition, rather than copying or rewrapping a managed Service. The returned `Service<Client, typeof audits>` instead takes the host's `AuditScope` and source. Omitting the audit generic describes a declaration with no events and still requires `audits: {}`.

The declaration describes facts and enables structural type checking. It does not by itself validate runtime values or historical records, change acknowledgement policy, or authorize exposing audit data or descriptions to a model. For Runner's checks, see [Service registration and audit sources](https://github.com/lychee-tools/lychee/blob/main/packages/runner/README.md#service-registration-and-audit-sources).

### Audit acknowledgement

The Service awaits `audit` before reporting operation success. When recording, the host acknowledges an entry only after it is durably stored. Acknowledgement attests to recording, not to transmission, billing, or any other side effect. Some Services, such as [Chat](#chat-audit), also use request acknowledgement as a gate before external work. A rejected acknowledgement is a recording failure, not a rollback. Do not assume that a missing response entry means there were no effects, and do not blindly retry.

The first failed sink acknowledgement faults the scope and aborts `audit.signal` for every client in that scope with a generic reason. The originating audit call rejects with its cause; unrelated clients do not get the entry or underlying cause through admission or the signal. The scope owner can inspect `scope.auditFailure` for the first source and cause. New business calls and acquisitions reject; any in-flight call or factory that would otherwise fulfill after the fault rejects as well, even if author code caught the failed acknowledgement. A business rejection does not itself fault the scope. Scope disposal rejects if recording failed, even when every business caller caught its error.

Record finalization is separate from business admission. Audit from admitted work and cleanup can reach the sink until its client lifetime ends. The sink decides what final evidence it can actually accept, including after a fault. The wrapper never retries an audit, fakes an acknowledgement, or exposes a later sink failure's underlying cause to another client.

### Schema evolution

Treat event names, field meanings, and measurement units as stable once written. Describe what was observed and when, including units for quantities. Evolve additively by default: add optional fields or new events and account for their absence in older records. Use a new field or event for a different meaning rather than reinterpreting existing evidence. An event description should make sense without access to the client or its live state.

### Pure summaries

A summary is a projection of the recorded facts. After a run is terminal, the executor supplies the complete frozen audit stream for each registration source with a `summarizeAudit` reducer, including an empty stream when that source has no entries. Rebuilding applies the current reducer to the recorded facts; it does not rerun the Service, recover missing evidence, or promise to reproduce the original summary. A zero count of observed records is not evidence that an unobserved effect or quantity was zero.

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

Under the [audit acknowledgement rules](#audit-acknowledgement), await `chat.request` acknowledgement before starting provider work and `chat.response` acknowledgement before delivering a `ChatResult`. Live completion requires both entries. Local rejection or pre-cancellation can leave only a non-completed response; a response recording failure or an interruption can leave only a request.
