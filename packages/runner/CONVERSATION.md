# Conversation

A Conversation is a resumable dialogue. It preserves context across user inputs. Each ordinary input triggers one ConversationRun, during which the runner can call the model, read material, or request write authorization multiple times. See [Runner](README.md) for identities and the [RunRecord storage specification](RECORDS.md) for the persisted format and results.

## ConversationRunner

### Conversation public API

Import from the [Runner public entry](README.md#public-api). `createConversationRunner(options)` validates and captures configuration synchronously without I/O during construction.

```ts
export interface ConversationRunner {
  createConversation(): Promise<Conversation>;
  getConversation(identity: { conversationId: string }): Promise<Conversation | null>;
  listConversations(): Promise<ConversationSummary[]>;
  rebuildConversationResults(): Promise<void>;
}

export interface Conversation {
  readonly conversationId: string;
  getSummary(): Promise<ConversationSummary>;
  listRunResults(): Promise<readonly ConversationRunResult[]>;
  subscribeRecords(options: { signal: AbortSignal }): AsyncIterable<ConversationRecord>;
  sendMessage(message: { text: string }): Promise<void>;
  decide(decision: ToolDecision): Promise<void>;
  stop(): Promise<void>;
}
```

`sendMessage` acknowledges durable acceptance of the text, and `decide` acknowledges durable acceptance of the tool decision. Neither acknowledges completion of a reply or success of a tool operation. Use a subscription to observe processing, and use `listRunResults()` to read published results from the same source as `getSummary().results`.

```ts
// The host constructs conversations synchronously and reuses it. Execution services and credentials stay on the server.
declare const conversations: ConversationRunner;
declare function render(record: ConversationRecord): void;
const observation = new AbortController();
const signal = observation.signal;

const conversation = await conversations.createConversation();
const { conversationId } = conversation;
await conversation.sendMessage({ text: "Hello, please say hi in one sentence." });
for await (const record of conversation.subscribeRecords({ signal })) {
  render(record);
}
```

The host calls `observation.abort()` to end observation and `conversation.stop()` to request that execution stop.

### Conversation configuration and tool binding

The host supplies `recordDirectory`, `instructions`, and `services`. `recordDirectory` is an absolute local directory, and `instructions` is nonblank, valid Unicode. The host assembles credentials, resource paths, and availability; omit registrations for unconfigured resources. See the [Runner registry](README.md#service-registration-and-audit-sources) for audit sources. Runner uses the [Chat protocol](https://github.com/lychee-tools/lychee/blob/main/packages/contract/README.md#chat-model-service) to construct Open Responses subset requests and replay input. Persisted records use [Runner's projection](RECORDS.md#conversation-runrecord); for example, wire `call_id` maps to record `callId`.

Runner binds only auxiliary Services in per-tool-call scopes. Model tools come from their `Service.operations`, in registry order. The primary model must omit the `operations` property; declaring it is invalid. Registration names with operations must be non-reserved ASCII JavaScript identifiers; they become module names or write-tool prefixes. Read-operation names also follow the identifier rules. Any read operation enables [`run_code`](#javascript-json-query-tool) and [`load_api`](#read-only-api-discovery); only Services with read operations appear in the read catalog. Each write operation becomes a [native approval tool](#write-tools-and-user-approval). Services without operations derive no tools. Tool names must be unique; `run_code` and `load_api` are reserved even when absent. Model read access to Job and Conversation records is tracked in [#40](https://github.com/lychee-tools/lychee/issues/40).

Runner derives at most 64 tools. The built-in read tools use fixed parameters. The model receives the name, description, original parameter schema, and successful-result type hint; the hint does not replace validation. Unknown options and invalid declarations are rejected during construction with [`RunnerError.code: INVALID_ARGUMENT`](README.md#runnererror-and-diagnostics).

#### Operation schema validation

Author [operation schemas](https://github.com/lychee-tools/lychee/blob/main/packages/contract/README.md#operation-schemas) as plain JSON Schema. Runner takes independent safe JSON snapshots of the input and result documents. The [Chat parameter capture limits](https://github.com/lychee-tools/lychee/blob/main/packages/contract/README.md#chat-model-service) apply to both schemas: 1,000,000 UTF-8 JSON bytes, 128 levels from the root, and 100,000 nodes per schema. The description, including the generated successful-result hint, also has a 1,000,000-byte limit.

Runner compiles each schema independently with strict, synchronous Ajv (draft-07; omit `$schema` or declare `http://json-schema.org/draft-07/schema#`). This includes known `ajv-formats` formats, standard draft-07 constraints and combinators, and Ajv's use of `$defs` as a definitions container. Later dialects, unknown keywords and formats, and invalid strict-mode combinations are not supported. For example, use `anyOf` instead of a `type` array combining multiple non-null types. Validation uses own properties, without coercion, default insertion, or removal of additional properties. Annotations such as `contentEncoding` do not decode data.

Input `type` is exactly `"object"`, with no root `$ref`. Its subschema references use `#` or `#/…` JSON Pointers to schema positions in the current `$id` resource; literals in `const`, `enum`, and `default` are data, not reference targets. Result documents may use a root `$ref` and use Ajv's synchronous in-document reference resolution. Neither validator loads remote schemas. The result schema is applied only to a successfully returned business result, not to failure or approval evidence.

### Model call admission and history validation

A model adapter may relax domain constraints for generation. New calls are validated against the business schema of the tool registered for the current run, using the original arguments, and invalid calls are rejected before approval and execution. An unknown name, missing required ID, duplicate ID, or refusal content fails the entire batch. For a known tool with invalid arguments, an [argument-failure response](RECORDS.md#processing-intervals-and-relationships) closes the request with the same `callId` and `result.code: "INVALID_ARGUMENT"`, without execution or approval. Only explicitly valid, persisted requests can be admitted, and a write call also requires exact authorization. Historical reads and rebuilds check structure, source, and lifecycle even when historical tool names are absent from the current configuration. They do not compile historical schemas, revalidate business arguments, or grant execution authority.

### Tool exception serialization

Runner serializes an Error thrown during tool execution as `{ status: "failed", result: { name, message } }` in the recorded and model-facing tool result. The name and message are limited to 256 and 1,024 UTF-16 units, respectively. Hosts control [presentation](README.md#runnererror-and-diagnostics), using a documented Runner `result.code` when present. Internal stack traces are excluded from the tool result. Runner generates skipped results for calls it does not execute. See [Conversation faults](#conversation-faults) for closure on a recording fault.

### Write tools and user approval

A write operation becomes a native `<service>_<operation>` tool. Runner captures and compiles operation declarations without invoking caller getters and binds only own data methods on the scoped client. A managed write is bound to its captured registration source and original Operation object, actual receiver and function, currently approved call, and original arguments. It allows only one attempt. Model-visible names, aliases, and historical decisions grant no write authority. ChatModel receives the business input schema for write operations, and the business method still enforces the full domain rules. A Service operation reports failure by throwing an Error, which Runner [serializes as a failed tool result](#tool-exception-serialization). The Error message can summarize partial or uncertain writes; structured evidence stays in the Service audit, where the Service's `callId` pairs its records. A failed tool result does not establish that no external side effects occurred.

### Read-only API discovery

`load_api({ module, methods: null })` returns `{ module, type: "methods", methods }` (names and descriptions). When `methods` is a nonempty array of distinct names, the call returns `type: "declarations"` and complete read-only declarations in selection order. If a call admitted by argument validation selects an unknown module, unknown or write method, or duplicate method, the whole call fails with the [tool exception projection for `TypeError`](#tool-exception-serialization). Each result is limited to 1,000,000 UTF-8 JSON bytes, 128 levels, and 100,000 nodes. Exceeding these limits also produces a `TypeError` projection; callers can narrow their selection. Complete declarations retain the wire shape `{ name, description, kind, parameters, resultSchema }`. Discovery opens no clients, grants no permissions, and is not a prerequisite for execution.

### Native multi-call responses and group approval

Adjacent valid write calls in the same response can be approved as a group. See [Processing intervals and relationships](RECORDS.md#processing-intervals-and-relationships) for grouping rules. Submit the current approval group's complete, ordered `callIds`. `itemId` is distinct from the native `callId` used for approval. Use an array even for a single call.

```ts
export type ToolDecision = {
  callIds: string[];
  decision: "approve" | "reject";
  reason?: string;
};
```

`decide(decision)` durably accepts a decision without adding or claiming a user turn. The command accepts only the fields above. Runner adds `type: "tool.decision"` to form a `ToolDecisionRecord`, and subscriptions deliver the record with identity and sequence. The server transport can use `captureDecisionCommand` to validate and copy the command in advance; `decide` still validates independently before I/O. Resending the same decision and reason can acknowledge the original fact; a change is rejected. A later proposal can be decided first, but final results are persisted in request order. Neither JSON pasted by a user nor JSON of the same shape returned by a tool grants authorization.

Group approval is not a cross-call transaction. Each member executes independently, at most once, and retains its actual result. If A succeeds and B fails, C and D in the same proposal, if not yet started, are closed as `skipped` without creating clients or attempting execution, with `result.code: "PREVIOUS_CALL_FAILED"` and `failedCallId` identifying B. Other proposals are independent. A business result of `false` in a completed response is still a completion. Rejection closes the entire group with `result.code: "REJECTED"`. See [Additional writer constraints](RECORDS.md#additional-writer-constraints) for how stops and faults close open calls; only unstarted calls can be marked `skipped`. See [Partial-tail recovery](RECORDS.md#partial-tail-recovery) for interruptions.

### JavaScript JSON query tool

Runner generates the `run_code` description with sandbox rules and the read-only module catalog. Put business guidance in `instructions` and module or method guidance in Service or operation descriptions. Each method takes one object (pass `{}` for no arguments) and validates input and return values against the declared schemas. Synchronous results are captured immediately at the actual invocation; Promise results are captured after completion. Nested calls share the outer tool call's client scope. Each call checks execution ownership in the file queue and rechecks admission before it starts. Validated JSON is passed across the execution queue. `load_api` and the sandbox share the same captured read-only declarations. The sandbox has no access to host files, credentials, network, or process APIs.

The outer input is a closed `{ title: string, code: string }` object. Nonblank code is an async function body supporting top-level await and return. Nested methods all return Promises. The model writes `title` in the user's language to describe the intended action rather than claim completion. The target length is 10–20 visible characters, counted as characters rather than words. This is display text only: it carries no code, authority, or evidence of execution, and the target length is guidance.

```ts
import { defineService } from "@lychee-tools/contract";
import { createConversationRunner } from "@lychee-tools/runner";
import type { createChatService } from "@lychee-tools/service-llm";

declare const chat: ReturnType<typeof createChatService>;
const calculator = defineService({
  description: "Perform in-memory arithmetic on bounded integers in an object request, without external resources or state changes.",
  audits: {},
  async createClient() { return {
    add({ left, right }: { left: number; right: number }): number { return left + right; },
  }; },
  operations: { add: {
    description: "Add two integers between 0 and 100.", kind: "read",
    inputSchema: {
      type: "object", required: ["left", "right"], additionalProperties: false,
      properties: { left: { type: "integer", minimum: 0, maximum: 100 }, right: { type: "integer", minimum: 0, maximum: 100 } },
    },
    outputSchema: { type: "integer", minimum: 0, maximum: 200 },
  } },
});
createConversationRunner({
  recordDirectory: "/private/synthetic-conversations", instructions: "Use the calculator to add integers and return the result.",
  services: { chat, calculator },
});
```

```js
const first = await calculator.add({ left: 2, right: 3 });
const total = await calculator.add({ left: first, right: 4 });
return { first, total };
```

Success is `{ status: "completed", result: { value, output } }`. Undefined becomes null, and text and console output is returned in order. Failure is `{ status: "failed", result: { code, message, stack?, output? } }`. A script can catch method errors; a log or audit fault still terminates the turn.

| Boundary | Meaning for callers |
| --- | --- |
| Wall clock | Runner fixes the deadline at 600,000 ms, including script execution and time waiting for nested Services. Script comments cannot override it. |
| Sandbox and return value | The guest heap is limited to 64 MiB. The complete result JSON (including text output) is limited to 64 KiB. |
| Service concurrency | Calls to the same Service may run concurrently. A Service that needs an in-flight limit enforces it in its client. |

Completion, timeout, or stop closes new admission. Already admitted work that cannot be cancelled, and its audit work, continue to drain and can finish after the wall-clock limit.

#### CodeMode tool failure codes

The table defines `result.code` for sandbox execution and output projection. Tool [argument admission](#model-call-admission-and-history-validation) and [turn finalization](RECORDS.md#additional-writer-constraints) have separate rules.

| `result.code` | Meaning |
| --- | --- |
| `CODE_SCRIPT` | JavaScript parsing or execution failed, including an uncaught nested method exception |
| `CODE_TIMEOUT` | The script wall-clock limit was exceeded, including time waiting for nested methods |
| `CODE_ABORTED` | Sandbox execution received a cancellation signal |
| `CODE_SANDBOX` | The sandbox reported an infrastructure fault or a sandbox dependency threw |
| `IMAGES_UNSUPPORTED` | The output contains images; return JSON values or text |
| `OUTPUT_TOO_LARGE` | The complete result JSON exceeds the byte limit (failure results also count); filter or summarize first |
| `INVALID_OUTPUT` | The byte size is within the limit, but the result cannot be captured as safe JSON, for example because it is nested too deeply |

Output projection checks for images first, then checks byte size and safe JSON. These checks also apply to failure results returned by the sandbox.

### Lazy preparation and operation boundaries

Queries, identity creation, and subscriptions do not process old queues. The first send, decision, or stop prepares and recovers only the target, then recovers other Conversations in the background, reporting bad targets individually. Accepting ordinary text enables FIFO scheduling, including accepted but unprocessed inputs. A decision or stop on a cold Conversation can trigger recovery but does not start queued inputs.

### Conversation queries and subscriptions

`createConversation` publishes initial info and a zero-result set (see [Atomic publication of the first record](RECORDS.md#atomic-publication-of-the-first-record)). `getConversation({ conversationId })` resolves a handle by raw record identity and returns null if that identity does not exist. It does not check result file availability. `listConversations()` reads published results in descending `(updatedAt, conversationId)` order and returns `[]` if the root does not exist. `getSummary()` and `listRunResults()` use the same published result set and read only published results. The [Runner public entry](README.md#public-api) exports `ConversationSummary`, `ConversationRunResult`, and `ConversationErrorCode`. Their field meanings correspond to the [result files](RECORDS.md#result-files) and the summary fields below. Runner returns the published result prefix, and consumers aggregate across turns by the registration names they need. Reads do not compile historical tool schemas.

The reader derives `ConversationSummary` from published results without storing it separately: `conversationId`, `createdAt` (info line), `updatedAt` (the last result's `endedAt`, or the info line's `updatedAt` if there are no results), `runCount`, `latestResult` (the last result or `null`), and `results` (all results in file order).

`subscribeRecords` delivers validated raw records under the [Subscriptions and replay](RECORDS.md#subscriptions-and-replay) rules, including persisted runs whose results have not been published. The host determines field projection; observation grants no write permission.

A standalone read-only host uses `createConversationReader({ recordDirectory })` to query published results and subscribe to raw records without execution clients or summary definitions. See [Reader rules](RECORDS.md#reader-rules) for reads and [Error categories](RECORDS.md#error-categories) for storage operation failures.

### Conversation record validation

The [Runner public entry](README.md#public-api) exports the `ConversationRecord` type, `checkConversationRecord(input)`, and `conversationRecordSchema`. `checkConversationRecord` safely captures the input before validating the structure of a single line, without checking relationships. Subscriptions and rebuilding also verify identities, sequences, call pairing, and lifecycle (see [Processing intervals and relationships](RECORDS.md#processing-intervals-and-relationships)). `ConversationRecord` retains the generic `service.audit` envelope by default. With a concrete [Service registry type](README.md#service-registration-and-audit-sources), `service.audit` is narrowed by registration name and native entry. The public Conversation handles, runners, records, and result types take the registry as their single generic parameter. The primary model's entry and summary types come from its registry definition. Reads from disk validate the record protocol, including the [minimal primary model audit convention](https://github.com/lychee-tools/lychee/blob/main/packages/contract/README.md#chat-audit), rather than interpreting Service-specific extensions.

### User input and processing order

`sendMessage` stores each nonblank text in valid Unicode independently as `turn.user`. Runner claims it with `turn.start` in FIFO order; see [Processing intervals and relationships](RECORDS.md#processing-intervals-and-relationships). For example, while A awaits approval, B can already be durably accepted, but B's text does not reach the model until A ends.

Native Responses input includes completed prior turns and the current turn in claim order. Failed or stopped turns and unclaimed inputs are not sent. Runner sends the latest [persisted instructions](RECORDS.md#additional-writer-constraints) separately. Runner projects each [persisted `turn.start.time` snapshot](RECORDS.md#conversation-runrecord) as a developer message immediately before its corresponding user input. Each completed tool call contributes one result with the same callId, with the decision included in the review. Approval resumes the same turn. Chat continues only after all tool calls are closed. A visible answer with no tool calls completes the turn.

### Conversation concurrency and execution ownership

On the same machine, one execution instance owns creation, send, decision submission, and stop for the same canonical directory. Contention yields `RUN_BUSY`; see [Concurrency and locks](RECORDS.md#concurrency-and-locks). Each Conversation executes only one turn at a time, and different Conversations can execute in parallel. Observation and Job execution are independent.

### Stop and process exit

`stop()` acknowledges an in-memory stop request for the currently active turn. It succeeds when idle and coalesces repeat requests for the same active turn. Runner closes new admission, signals cancellable work, and waits for accepted calls and audit work. A natural terminal state persisted first is retained. Pending input is not cancelled; enabled scheduling continues after the turn is finalized. Process exit is not a successful stop.

### Conversation dependencies and primary model

An auxiliary Service scope belongs to one admitted outer tool call. Runner binds the required auxiliary clients in [registration order](README.md#service-registration-and-audit-sources) only after durably storing `tool.start`. Nested calls during the same tool execution reuse these clients. See [auxiliary tool scope finalization](README.md#auxiliary-tool-scope) for the order of disposal, draining pending work, and audit closure. If an auxiliary client factory throws or rejects and raw records are still writable, Runner stores the original cause as a [server-side diagnostic](RECORDS.md#runner-diagnostic-events), including while draining a stop. If the scope finalizes successfully and the turn can still execute, the failed tool response uses `name: "Error"` and a generic English message rather than exposing the factory's error. Scope finalization faults during binding and the binding cause are recorded separately as server-side diagnostics. The turn finalizes under the [fault rules](#conversation-faults).

The primary model client is created on demand during an active execution segment. When projected write tools require approval, Runner stores the projection before ending the segment to wait for the user's decision. See [primary model client finalization](README.md#primary-model-client) for the order of disposal, Chat audit closure, and draining accepted audits. If resumed execution calls the model again, Runner creates a new primary model client.

Primary model and auxiliary audit use the [Conversation audit envelope](RECORDS.md#conversation-service-audit). See [Persist terminal state before deriving results](RECORDS.md#persist-terminal-state-before-deriving-results) for summary computation after the run's terminal state. Service credentials and complete audit records stay on the server.

### Conversation faults

Configuration errors are thrown synchronously; commands and queries report errors through Promises, and subscriptions report errors through iteration. The execution host can receive Node warnings `RUNNER_CONVERSATION_RECOVERY`, `RUNNER_CONVERSATION_RECORDING`, and [result warnings](#rebuilding-conversation-results). An ACK acknowledges acceptance of an operation only.

When raw records can store the terminal state, Runner writes `errorCode` (`ConversationErrorCode`) and an English fallback `errorMessage` in a failed `turn.end`. Hosts localize by `errorCode`; see [RunnerError and diagnostics](README.md#runnererror-and-diagnostics). See [Conversation RunRecord](RECORDS.md#conversation-runrecord) for field values and [Additional writer constraints](RECORDS.md#additional-writer-constraints) for finalization of open tool requests.

| `errorCode` | Trigger |
| --- | --- |
| `MODEL_FAILED` | The primary model response has matching audit evidence but returns a status other than `completed`. Also used for otherwise unclassified exceptions in the execution loop, such as primary model output projection rejecting an unknown tool name. |
| `TOOL_FAILED` | Execution of a recorded request cannot find the corresponding tool, or the return value cannot be captured as safe JSON, violates the response structure, or has a `completed` result that does not satisfy the declared result schema. |
| `RECORDING_FAILED` | An execution ownership or tool admission state check finds a recording fault; raw record writing, audit, or logging fails; or primary model client or tool scope finalization fails (including while binding is incomplete). This category also covers missing primary model response audit evidence or evidence that does not match the returned status. |
| `INTERRUPTED` | Written only when a new execution owner [recovers](RECORDS.md#partial-tail-recovery) a claimed but unfinalized turn. |

Execution retains the first termination cause (failure or stop), which `RECORDING_FAILED` can override. When finalizing a stop, `turn.end` has `status` set to `stopped` and omits `errorCode`.

[Auxiliary client creation failures](#conversation-dependencies-and-primary-model), [ordinary tool exceptions](#tool-exception-serialization), and [CodeMode tool failures](#codemode-tool-failure-codes) are reported through `failed` tool responses, and the turn can continue.

A recording fault closes new execution admission and `.request` audit admission. If raw records remain writable, admitted work can finish draining and receive an ACK after its non-request audit records are durably persisted. Runner uses the [failed-turn closure rules](RECORDS.md#additional-writer-constraints) for unanswered tool requests rather than storing the operation's result or exception. A raw record write fault stops audit acknowledgements and can leave a valid unfinalized prefix that standalone observers can continue waiting on.

Runner does not automatically retry work that has started, and [recovery](RECORDS.md#partial-tail-recovery) only finalizes old calls. If results are missing or a run ends in failure, first verify side effects through read-only means. To continue, submit a new request through fresh input and obtain any required approval.

### Rebuilding Conversation results

Call `rebuildConversationResults({ recordDirectory, services })` directly, or call the runner's `rebuildConversationResults()` method with its captured configuration. Register sources in `services` for standalone rebuilding as in [Rebuilding Job results](JOB.md#rebuilding-results). The primary Conversation model always registers under `chat`. A result append fault emits the Node process warning `RUNNER_CONVERSATION_RESULT`. See [Rebuild rules](RECORDS.md#rebuild-rules) for rebuild behavior and conditions.
