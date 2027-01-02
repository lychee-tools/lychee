<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://lychee.tools/brand/wordmark-dark.svg">
  <img src="https://lychee.tools/brand/wordmark-banner.svg" alt="Lychee" width="360">
</picture>

Build AI apps fast from plug-and-play services.

# Service contract (`@lychee-tools/contract`)

A **Service** is an execution capability supplied to an executor. It defines how to create a scoped client, what [audit evidence](#service-audit) it emits, and optionally how to [summarize](#pure-summaries) that evidence. A Service used as a conversation model also follows the [Chat model contract](#chat-model-service).

Service authors define the client, its operations, and the evidence it emits. The executor owns client acquisition and release, assigns audit sources, and supplies the recorder. A program using a Service directly acts as its own executor.

Install with `npm install @lychee-tools/contract`. The browser-safe entry exports the Service and Operation types, `createService`, `createAuditScope`, `createClient`, JSON Schema types, audit helpers, and the [chat model contract](#chat-model-service). Contract has no dependencies or peers. The consuming project's tsconfig `lib` must include `esnext` or `esnext.disposable` for `AsyncDisposable` and `Symbol.asyncDispose`. The package ships ESM and TypeScript declarations for browsers and Node.js 24 or later.

## Service and Client

A `Service` is a structural declaration with metadata and a public `clientFactory(audit)`. Use `createService(definition)` to infer the declaration, check its Operation schemas against the client types, and take a shallow frozen descriptor snapshot without invoking the factory. Plain typed declarations also work. Direct factory calls are low-level: the caller owns admission, recording and cleanup. Metadata-only use does not require a client.

The factory receives a callable `AuditCallback<TEntry>`, not the scope or source. Await `audit(entry)` for acknowledgement and pass its read-only `audit.signal` to work that can stop cooperatively on recording failure. Passing `audit` directly to helpers preserves both capabilities.

### How a Service is used

Create an audit scope with `createAuditScope({ record })`. The required `record(source, entry)` callback returns a Promise that resolves to [acknowledge the entry](#audit-acknowledgement) or rejects if recording fails. Acquire a managed client with `createClient({ service, scope, source })`, using a nonempty source string. The example uses `await using` to release the client before closing its scope.

```ts
import { createAuditScope, createClient, createService } from "@lychee-tools/contract";

const service = createService({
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

// This host explicitly opts out of audit retention. A recording host resolves
// record(source, entry) only when the entry is durably recorded.
await using scope = createAuditScope({ record: () => Promise.resolve() });
await using client = await createClient({ service, scope, source: "counts" });
const count = await client.read();
```

### Client ownership and shutdown

Use ordinary or null-prototype client objects with own enumerable string methods, and return a native `Promise` from the factory and every business method. No `async` keyword is required (for example, `read: () => Promise.resolve(1)`). Managed methods retain the original receiver and start synchronously at admission, even if extracted from the client. Synchronous throws and denied admission reject the returned Promise. Use `audits: {}` and omit calls to `audit` for a Service with no audit evidence.

A Service must not mutate a business result (including a [Chat result](#chat-model-service)) or any data reachable from it after publishing the result to its caller. Fulfilling the returned Promise with the result counts as publishing it. Before publishing, separate the result from any shared mutable internal data the Service may change later.

Each managed client is independently owned. Declare the scope before its clients so `await using` disposes clients first. Await acquisitions and use, then close each client before closing its scope. A factory hands over independently disposable resources on every acquisition; the wrapper does not deduplicate shared roots or resources across acquisitions. If a factory rejects before handoff, the author cleans up anything not handed over. If a client arrives after scope closure or a latched fault, acquisition rejects and releases any valid captured disposer before settling. If cleanup also fails, the acquisition rejects with both errors.

Client disposal is idempotent. It stops new calls, starts the native disposer before waiting on in-flight methods that might depend on it, and drains admitted calls and their outstanding audit acknowledgements. The native disposer is optional for a resource-free client; when supplied it must be an own function-valued data property. It coordinates resources and any background work not returned to the host. Admitted calls and the disposer may emit final evidence while the scope is open. After client disposal the client's `audit` rejects even if the scope remains open. A disposer may start a reentrant close but must not await its own close; likewise, a call or ACK must not wait on finalization that depends on it.

An audit scope does not own, dispose, or wait for clients or factories. Its `active` flag is false after the first recording fault or once shutdown begins. The host can use `scope.createAudit(source)` to bind a source; new bindings require an active scope. Scope shutdown rejects new submissions from all its callbacks and drains ACKs already submitted before releasing any owned recorder resources. It does not abort `audit.signal` on normal shutdown. Closing a scope early stops new managed work, but admitted work can still settle and its later audit submissions reject; the host remains responsible for closing the clients. There is no retry or substitute acknowledgement.

### Recorder ownership

For a recorder dedicated to one scope, give that scope an optional `[Symbol.asyncDispose]` method on its options. It must be an own function-valued data property; it need not be enumerable. The scope captures the function at creation and calls it with the original options as its receiver. With no method, the scope has no external resources to release. For a shared database or recorder, omit the method and let the external owner close the resource after **all** using scopes have closed.

```ts
import { createAuditScope, type AuditEntry } from "@lychee-tools/contract";

function scopeForOwnedDatabase(database: {
  record(source: string, entry: AuditEntry): Promise<void>;
  close(): Promise<void>;
}) {
  return createAuditScope({
    async record(source, entry) { await database.record(source, entry); },
    async [Symbol.asyncDispose]() { await database.close(); },
  });
}
```

Scope disposal stops submissions synchronously, waits for all submitted ACKs to settle (including failures), then awaits the options disposer once. Concurrent or repeated disposal returns the same Promise. The disposer cannot submit more audit through the closing scope or await that scope's own disposal. A cleanup failure alone rejects scope disposal with that error without setting `auditFailure` or aborting the signal. If recording and cleanup both fail, disposal rejects with an `AggregateError` containing the generic ACK error first and the cleanup error second; the original ACK source and cause remain in the owner's `scope.auditFailure`. None of this disposes clients.

Compatible Contract copies interoperate through these structural interfaces. The API is for cooperating code, not a sandbox or a portable Proxy detector. The executor chooses how source names identify Services in its records.

## Operations

An **Operation** describes one string-keyed client method offered for model use. Its key is the client method name; symbol keys, including `Symbol.asyncDispose`, never become operations. Omit `operations` for a programmatic-only Service. Each operation has a description, a `read` or `write` kind, and [JSON Schema documents](#operation-schemas) for one object request and the business result. Supply the method's TypeScript signature independently of these schemas. An operation is neither a provider wire tool nor an approval.

All client methods use the same managed Promise boundary, with or without an Operation declaration. The client owns input validation for programmatic calls. An executor that exposes an Operation as a model tool validates model arguments against `inputSchema` before calling the client and validates the result against `outputSchema` before returning it to the model. Contract does not perform those runtime checks. Tool exposure, binding, and authorization are executor policy; `kind: "write"` describes behavior, not permission to act.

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

`createService` uses the same event-discriminated union for the callback in `clientFactory` and the stream in `summarizeAudit`. Keep the declaration narrow when sharing it: use `as const satisfies AuditEvents`. Use `AuditEntryOf<typeof audits>` to name the union for separately typed producers or reducers. For example, if TypeScript needs an explicit factory signature alongside `operations`, annotate its parameter as `AuditCallback<AuditEntryOf<typeof audits>>` and supply the client return type.

```ts
import { createService, type AuditEvents, type Service } from "@lychee-tools/contract";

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
} as const satisfies Service<MeterClient, typeof audits>;

const service = createService(definition);
const testVariant = createService({ ...definition, description: "Read the test byte meter." });
```

Use `as const satisfies Service<Client, typeof audits>` to type the callbacks and retain literal metadata. Reuse a declaration directly or pass a variant to `createService` for another checked snapshot. Omitting the audit generic describes a declaration with no events and still requires `audits: {}`.

Service authors emit only declared events and supply payloads that match their schemas. The declaration enables structural type checking; it does not validate entries at runtime. An executor that relies on entries conforming to a declaration must check them at that boundary, whether receiving live entries or reading stored records. Registration, validation timing, and access to audit data are executor policy; the [acknowledgement rules](#audit-acknowledgement) still apply.

### Audit acknowledgement

The Service awaits `audit` before reporting operation success. When recording, the host acknowledges an entry only after it is durably stored. Acknowledgement attests to recording, not to transmission, billing, or any other side effect. Some Services, such as [Chat](#chat-audit), also use request acknowledgement as a gate before external work. A rejected acknowledgement is a recording failure, not a rollback. Do not assume that a missing response entry means there were no effects, and do not blindly retry.

The first failed sink acknowledgement faults the scope and aborts `audit.signal` for every client in that scope with a generic reason. The originating audit call rejects with its cause; unrelated clients do not get the entry or underlying cause through admission or the signal. The scope owner can inspect `scope.auditFailure` for the first source and cause. New business calls and acquisitions reject; any managed acquisition or business call that would otherwise fulfill after the fault rejects as well, even if author code caught the failed acknowledgement. A business rejection does not itself fault the scope. Scope disposal rejects if recording failed, even when every business caller caught its error.

Record finalization is separate from business admission. Audit from admitted work and cleanup can reach the sink while the client is draining and the scope has not started shutdown. The sink decides what final evidence it can actually accept, including after a fault. The wrapper never retries an audit, fakes an acknowledgement, or exposes a later sink failure's underlying cause to another client.

### Schema evolution

Treat event names, field meanings, and measurement units as stable once written. Describe what was observed and when, including units for quantities. Evolve additively by default: add optional fields or new events and account for their absence in older records. Use a new field or event for a different meaning rather than reinterpreting existing evidence. An event description should make sense without access to the client or its live state.

### Pure summaries

A summary is a projection of the recorded facts. When deriving a summary after execution ends, the executor passes each `summarizeAudit` reducer the complete ordered stream of frozen audit entries for its source, including an empty stream when that source has no entries. Rebuilding applies the current reducer to the recorded facts; it does not rerun the Service, recover missing evidence, or promise to reproduce the original summary. A zero count of observed records is not evidence that an unobserved effect or quantity was zero.

A `summarizeAudit` author has these obligations:

- Derive the result solely from the supplied audit stream, with no external state or side effects.
- Handle frozen entries, including an empty stream.
- Finish reading the stream before returning.
- Return a safe JSON result.

Use a single sequential pass for portability. Support for repeated iteration and limits on summary size are executor policy.

## Chat model Service

`ChatModel.chat(request)` uses the [Open Responses subset](OPEN-RESPONSES.md). `ChatRequest` supplies `instructions`, ordered `input` items, `tools`, and an optional local cancellation signal. Each tool's `parameters` is a JSON Schema supplied by the caller and kept within `chatParameterLimits` (UTF-8 JSON bytes, depth counted from the root at zero, and nodes). A `ChatModel` accepts any schema within these limits.

The promise resolves to a `ChatResult`: `completed` carries ordered output items; `failed`, `refused`, and `incomplete` carry an error with `code` and `message`. This interface covers text and function tools; transport, streaming, and provider extensions belong to the adapter. A chat Service client may provide `[Symbol.asyncDispose]()` to close acquired model/transport resources.

### Chat audit

`ChatAuditEntry` is this contract's Service audit convention, not part of [Open Responses](OPEN-RESPONSES.md), which defines wire requests, responses, items, and streaming events. Each logical call uses a nonempty `callId`, unique within the turn; `chat.request` and `chat.response` for the same call share that ID. The response includes `status` and carries a safe `ChatError` only for `failed`, `refused`, or `incomplete`. Cancellation is recorded as `cancelled` and returns a `failed` result.

Under the [audit acknowledgement rules](#audit-acknowledgement), await `chat.request` acknowledgement before starting provider work and `chat.response` acknowledgement before delivering a `ChatResult`. Live completion requires both entries. Local rejection or pre-cancellation can leave only a non-completed response; a response recording failure or an interruption can leave only a request.
