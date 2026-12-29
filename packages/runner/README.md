<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://lychee.tools/brand/wordmark-dark.svg">
  <img src="https://lychee.tools/brand/wordmark-banner.svg" alt="Lychee" width="360">
</picture>

Build AI apps fast from plug-and-play services.

# Runner

Runner is a server-side Node.js library for execution and recording. Use **JobRunner** to run a defined task and **ConversationRunner** to host multi-turn model and tool interactions while preserving conversation context. The server manages execution configuration, credentials, and complete records. Records are stored in the record directory specified by `recordDirectory`.

## Installation and runtime requirements

Runner supports Node.js 24 or later on macOS (`darwin`) and Linux. The `fs-ext` dependency used for [POSIX file locks](RECORDS.md#locking-mechanism) is compiled by `node-gyp` at install time and requires Python and a C++ compiler.

Install Runner with its only peer, `@lychee-tools/contract`:

```sh
npm install @lychee-tools/runner @lychee-tools/contract
```

The [Service contract](https://github.com/lychee-tools/lychee/blob/main/packages/contract/README.md) defines the shared Service lifecycle, audit, and chat protocols. Operation schemas are ordinary JSON Schema objects. npm installs the implementation dependencies listed in [package.json](package.json).

If npm 12 skips the `fs-ext` install script because it has not been approved, run these commands in the consuming project after installation:

```sh
npm install-scripts approve fs-ext
npm rebuild fs-ext
```

Approval is recorded in the consuming project's `package.json`. Rebuilding compiles the native binding Runner needs to load. Pass `--no-allow-scripts-pin` to the approval command to approve later versions of `fs-ext` as well.

## Concepts

- A **Job** is a task definition identified by a `jobId`. Each execution is a **JobRun** with a distinct `runId`. For example, if you run the same daily check twice, you can inspect the results separately.
- A **Conversation** is a persistent conversation identified by a `conversationId`. Each ordinary user input creates a **ConversationRun**, identified by `(conversationId, turnSequence)`. Approval continues the same turn.
- A **Service** supplies clients and audit evidence to Jobs and Conversations.
- A **RunRecord** is a persisted fact about execution. A **RunResult** is the published result of a run, derived once its complete terminal state has been recorded. A **Summary** aggregates published results. A Job's `RunResult` provides [business log counts by level](RECORDS.md#job-results-resultsjobsjobidjsonl). Consult the raw records to verify execution and side effects, even if the result has not been published.
- **Identity naming**: In code and docs, qualify every identity by kind (`jobId`, `runId`, `conversationId`, `callId`, `itemId`, and so on) rather than using `id` alone. ESLint enforces this convention for local identifiers in this package's source; the `id` property of external protocol objects is unaffected.
- The **record directory** is the private local directory designated by `recordDirectory`. It stores raw records, published results, and lock files. Its on-disk format is defined by the language-independent [RunRecord storage specification](RECORDS.md).

## Service registration and audit sources

Both JobRunner and ConversationRunner take a Service registry as `services`. Jobs access clients by registration name through `execute(clients, logger)`. Each registration key is the `service` source name in that Service's audit records. Only sources with a `summarizeAudit` reducer appear in the [published `summary`](RECORDS.md#contents-of-summary), which uses the registration key for the reducer's value. See the [Service contract](https://github.com/lychee-tools/lychee/blob/main/packages/contract/README.md) for the Service shape, Operation schemas, and Service author obligations.

Runner acquires clients using the Contract package’s `createClient({ service, scope, source })` in the order returned by `Object.entries(services)` over the registry's own enumerable string keys. The executor snapshots the definitions without opening clients. A Service author supplies `clientFactory(audit)` (for example via `createService`); every business method returns a Promise and receives its normal arguments, while the factory receives only the source-bound audit callback with its read-only `signal`. The host decides which capabilities to register and supplies credentials and resource paths. For Conversation model tools, see [tool derivation from the registry](CONVERSATION.md#conversation-configuration-and-tool-binding).

Runner requires the [audit declaration](https://github.com/lychee-tools/lychee/blob/main/packages/contract/README.md#declare-audit-events) as an own enumerable `audits` data property. At registration Runner captures an independent safe JSON snapshot and compiles the declarations. Missing or invalid declarations throw `INVALID_ARGUMENT` synchronously, before clients or record files are opened. Later edits to the definitions do not change validation.

Runner captures the complete map within 1,000,000 compact UTF-8 bytes, 128 levels from the root, and 100,000 nodes, using own enumerable JSON data properties. It compiles payload schemas with the [strict synchronous draft-07 validator](CONVERSATION.md#operation-schema-validation), including its own-field and non-mutating validation rules and the same local schema-position reference rules as operation inputs.

Runner binds the audit callback to the registration name and validates the detached entry against that source's declaration before persistence. A JavaScript `undefined` payload is captured as absence. Acknowledgement follows the [durable append rules](RECORDS.md#appending-and-durability). Invalid entries reject the callback and follow the [Job](JOB.md#recording-faults-and-audit-finalization) or [Conversation](CONVERSATION.md#conversation-faults) recording-fault rules. Schema-validation errors do not include declaration or payload contents.

[Result derivation](RECORDS.md#persist-terminal-state-before-deriving-results) and [rebuilding](RECORDS.md#rebuild-rules) also check stored entries against the captured declarations for the operation. Raw readers and subscriptions validate the [storage envelope and relationships](RECORDS.md#service-audit-envelope) without a Service registry.

ConversationRunner requires `services.chat` to be a [ChatModel Service](https://github.com/lychee-tools/lychee/blob/main/packages/contract/README.md#chat-model-service). The name `chat` identifies the primary model's audit source in records. The primary model must satisfy both its declaration and the [Conversation Chat protocol](RECORDS.md#conversation-service-audit). The same registry works with JobRunner, where `chat` is an ordinary Service.

To give the model current time and time-zone dates, register the [Clock Service](https://github.com/lychee-tools/lychee/blob/main/services/clock/README.md) under a name of your choice.

See [Job](JOB.md#execution-interface-and-lifecycle) and [Conversation](CONVERSATION.md#conversation-dependencies-and-primary-model) for client creation and invocation semantics.

## Service scope finalization

Runner follows the [Contract ownership and shutdown rules](https://github.com/lychee-tools/lychee/blob/main/packages/contract/README.md#client-ownership-and-shutdown). Each acquisition owns a client independently. Register the same definition more than once only if it hands over independent clients; a repeated raw client within one binding is rejected before execution. Runner captures raw methods and disposers without invoking getters or Proxy traps.

### Job run

Runner shares one `createAuditScope({ record })` across the Job's Services. When execution or binding ends, Runner closes business logging and all acquired clients. Client cleanup can record final evidence while the scope is open. After admitted operations and client audits settle, Runner closes the audit scope, stops and drains the writer, and stores `job.end` if execution started and recording can complete.

### Auxiliary tool scope

An admitted tool owns its auxiliary clients, reused by its nested calls. When execution or binding ends, Runner closes those clients and drains pending tool work before publishing a response. Closing these clients does not close the turn's audit scope.

### Primary model client

The model client belongs to one active execution segment and is closed before parking for approval or finishing. Primary model and auxiliary clients share the turn's audit scope, which closes only after the last clients are closed, before terminal publication. A rejected ACK remains fatal to the turn even if business code handles it.

## Public API

The code entry for Runner is `@lychee-tools/runner`, which provides the APIs and types for Job and Conversation execution, queries, record observation, and maintenance. The [record JSON Schemas](RECORDS.md#json-schema) are available as raw JSON at `@lychee-tools/runner/schemas/<name>.schema.json`. These package entries are the only public paths.

| To | See |
| --- | --- |
| Define, run, and observe a Job | [JobRunner](JOB.md) |
| Create, run, and observe a Conversation with tools derived from Services | [ConversationRunner](CONVERSATION.md) |
| Supply clients and audit evidence to Jobs and Conversations | [Service contract](https://github.com/lychee-tools/lychee/blob/main/packages/contract/README.md) |
| Query Job results, subscribe to raw Job records, or rebuild Job results | [Job queries, subscriptions, and rebuilding](JOB.md#job-queries-subscriptions-and-rebuilding) |
| Query Conversation results, subscribe to raw records, or rebuild results | [Conversation queries and subscriptions](CONVERSATION.md#conversation-queries-and-subscriptions), [Rebuilding Conversation results](CONVERSATION.md#rebuilding-conversation-results) |
| Read or write a record directory, including from another language: directory layout, record formats, write and read protocols, and locks | [RunRecord storage specification](RECORDS.md), [JSON Schema](RECORDS.md#json-schema), [Shared conformance cases](conformance/cases/) |
| Interpret validated records delivered by subscriptions (`JobRecord` or `ConversationRecord`) | [JobRecord type](JOB.md#jobrecord-type), [Conversation record validation](CONVERSATION.md#conversation-record-validation) |
| Handle Runner errors and diagnostics | [RunnerError and diagnostics](#runnererror-and-diagnostics) |

The standalone [Service contract](https://github.com/lychee-tools/lychee/blob/main/packages/contract/README.md) supplies the core Service types and the Chat protocol.

## RunnerError and diagnostics

`RunnerError.is(value)` identifies errors from this library. Errors include `code`, `phase`, and any available identities. A Job's `jobStarted` indicates whether business execution began. A Conversation error can include `turnSequence`; diagnostics store that identity as `inputSequence`. Verify specific side effects against the records. `RunnerError.code` (`RunnerErrorCode`) is a storage category from [Error categories](RECORDS.md#error-categories), or an API category: `INVALID_ARGUMENT` for invalid caller arguments or `CONTEXT_CLOSED` when the execution context has closed the relevant capability.

Use the stable code to classify failures and choose localized labels: `RunnerError.code` for API errors, `errorCode` for [Job](JOB.md#recorded-failures) and [Conversation](CONVERSATION.md#conversation-faults) failures, and `result.code` for tool responses with a documented Runner code. Runner-generated messages are English free text for diagnostics and fallback display. Captured causes or tool-provided text can retain their original language. See [Runner diagnostic events](RECORDS.md#runner-diagnostic-events) for stable `runner.log` identifiers.

`captureDiagnostic(value)` returns a bounded, redacted, frozen JSON error snapshot. `RunnerError.diagnostic` supplies an already captured snapshot of the same kind. Runner delivers complete records to subscribers; the host determines the projection. Snapshots may include causes and stack traces, so review unmarked secrets in free text. See [Tool exception serialization](CONVERSATION.md#tool-exception-serialization) for tool failure projection.

## Safe JSON capture

Runner captures snapshots from own data properties of JavaScript inputs without reading input getters or triggering Proxy traps. Object snapshots have a null prototype, and array snapshots have the standard prototype and contiguous indices. Shared references are copied independently at each occurrence. See [Safe JSON](RECORDS.md#safe-json) for value, Unicode, and negative-zero rules.

- Logs, audit payloads, and result summaries use strict capture: ordinary fields must have enumerable string keys, with an exception for the array's built-in `length`. When a byte budget applies, capture counts compact UTF-8 JSON as it goes.
- Capture of Conversation operation schemas, tool arguments, and tool results considers only enumerable own properties. Schema builders can attach metadata using non-enumerable properties, including symbol keys. Enumerable fields still require string keys and data properties, and every array index must still be enumerable. The byte limit applies to the snapshot's complete compact UTF-8 JSON.

## Quick start

- [Define a Job](JOB.md#define-a-job), [register Services](#service-registration-and-audit-sources), and [run the Job and inspect the result](JOB.md#invocation-example).
- [Create a Conversation, send a message, and subscribe to records](CONVERSATION.md#conversation-public-api).

## Verification

[CONTRIBUTING](https://github.com/lychee-tools/lychee/blob/main/CONTRIBUTING.md) lists the commands that verify this package with the rest of the repository; `npm test --workspace @lychee-tools/runner` runs only Runner's tests. Runner tests use synthetic Services, Chat doubles, and temporary directories, and preload an offline HTTP guard. Verification covers execution, recording, queries, rebuilding, and agreement between the [shared conformance cases](RECORDS.md#shared-conformance-cases) and the [JSON Schemas](RECORDS.md#json-schema). Source and tests import from this directory, npm packages, and Node built-ins; ESLint enforces this boundary. Host applications use the public entries in their own verification suites to check Service registration, audit interpretation, and adapter integration.
