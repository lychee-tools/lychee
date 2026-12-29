# Chat Service

Use the [shared Service configuration](README.md#service-configuration) to create a Chat Service. Its client's `chat(request)` makes a single model request under the [shared Chat Service contract](https://github.com/lychee-tools/lychee/blob/main/packages/contract/README.md#chat-model-service) and its [Open Responses subset](https://github.com/lychee-tools/lychee/blob/main/packages/contract/OPEN-RESPONSES.md). The context comes exclusively from the explicit input to this call, not a remote session or local session files. [Runner](https://github.com/lychee-tools/lychee/blob/main/packages/runner/CONVERSATION.md) manages conversations, messages, approvals, tool execution, and replay.

## Requests

Supply nonblank `instructions`, nonempty ordered `input`, and explicit `tools` (which may be empty). Tools use function declarations with names of 1–64 ASCII letters, digits, underscores, or hyphens, unique within the request. Model requests enable reasoning summaries and request opaque reasoning continuation data.

### Tool argument schemas

`parameters` accepts a schema under the [shared tool contract](https://github.com/lychee-tools/lychee/blob/main/packages/contract/README.md#chat-model-service). The adapter uses the [strict generation subset](SCHEMAS.md#strict-generation-subset) and sends a strict declaration if the original schema already complies or can be projected. Otherwise, it sends the original parameter schema without `strict`, subject to the [Chat request budgets](#request-and-response-budgets). This decision is the same whether the caller omits `strict` or supplies either boolean value. The adapter decides whether to fall back before submission. The tool executor validates arguments against the original schema; Runner follows its [call admission rules](https://github.com/lychee-tools/lychee/blob/main/packages/runner/CONVERSATION.md#model-call-admission-and-history-validation).

```ts
import { createAuditScope, createClient, type AuditEntry } from "@lychee-tools/contract";
import { createChatService, type CredentialStore, type LlmModelConfig } from "@lychee-tools/service-llm";
declare const credentials: CredentialStore;
declare const model: LlmModelConfig;
declare const timeoutMs: number;
// Resolves only after the private record has been saved.
declare function savePrivateAudit(source: string, entry: AuditEntry): Promise<void>;

await using scope = createAuditScope({ record: savePrivateAudit });
const service = createChatService({ credentials, model, timeoutMs });
await using client = await createClient({ service, scope, source: "chat" });
const response = await client.chat({
  instructions: "Reply in one sentence.",
  input: [{ role: "user", content: "Hello." }],
  tools: [],
});
if (response.status === "completed") console.log(response.output);
```

## Response statuses and errors

`completed` carries ordered `output` items; `refused`, `incomplete`, and `failed` carry an `error` with a `code` and safe `message`. Admission failures use `INVALID_REQUEST`. A provider refusal returns `refused` with `REFUSED`.

After completion, the client delivers all validated items together, in the model's output order rather than the order content arrived. Function calls require `call_id`; the native `id` is optional and validated independently if present. Output item IDs and function call IDs each consist of 1–128 ASCII letters, digits, underscores, or hyphens. Each is unique in its own namespace and distinct from existing identities in the input. Without a complete terminal state the result is `incomplete`. Inconsistent format, identities, or output evidence produce a safe error; partial output is not delivered as a successful result.

## Request and response budgets

Input and declarations use the [safe JSON rules](SCHEMAS.md#safe-json-capture). The overall request budget applies to the prepared request, including instructions, input, generation parameters, and prepared tool declarations. The parameter schema's depth and node budgets are independent of its enclosing declaration.

| Scope | Limit |
| --- | --- |
| Tool declaration list | 64 entries |
| Each original tool declaration | 10,000,000 UTF-8 JSON bytes |
| Each complete declaration (after projection or fallback) | 1,000,000 UTF-8 JSON bytes |
| Entire prepared request | 10,000,000 UTF-8 JSON bytes, depth 128, 100,000 nodes |
| Successful HTTP response stream | 10,000,000 bytes |

Exceeding a request limit returns `INVALID_REQUEST`. Exceeding the response stream limit returns `TRANSPORT`. A valid individual parameter schema does not guarantee admission of the combined request.

## Request deadline and cancellation

Chat uses its own Service's `timeoutMs` under the [shared request deadline rules](LLM-SERVICE.md#request-deadline). The first of timeout or cancellation wins. The optional `signal` takes an `AbortSignal`. After admission, cancellation observed before transport starts prevents it from starting. Cancellation during transport signals the underlying work to stop; the provider may already have processed or billed the request. Cancellation returns `failed` with `TRANSPORT`.

## Audit: compact evidence

`LlmChatAuditEntry` extends the [shared Chat audit convention](https://github.com/lychee-tools/lychee/blob/main/packages/contract/README.md#chat-audit) with compact request evidence and usage observations. See [Audit](README.md#audit) for the adapter's acknowledgement handling.

| Event | Contents |
| --- | --- |
| `chat.request` | `callId`, `provider`, `model`, `timeoutMs`, `instructionsSha256`, and `toolsSha256`. |
| `chat.response` | `callId`, `elapsedMs`, and `status`; may include `tokenUsage` if observed. Only `failed`, `refused`, and `incomplete` carry a safe error. |

`instructionsSha256` is the SHA-256 of the exact prepared instructions in UTF-8. `toolsSha256` is the SHA-256 of the complete prepared tool declaration array in canonical UTF-8 JSON: object keys are sorted by UTF-16 code units, while array order and negative zero are preserved. Projection or fallback happens before hashing. Records retain only digests, not the raw instructions, chat history, raw declarations, model output, candidates, diagnostics, or reasoning continuation data.

`ChatAuditError` (`AUDIT_FAILED`) retains the failed side's `entry` and `cause`. Use `entry.event` to distinguish request from response.

## Usage and reduction

`elapsedMs` and optional `tokenUsage` use the [shared field semantics](LLM-SERVICE.md#shared-timing-and-token-fields). Invalid token observations are omitted without changing the response status. Call `summarizeChatAudit(records)` from the public entry to reduce the asynchronous audit stream for this source by `callId`. Available records are retained even if only one side exists; if both are present, they are supplied in request, then response order. Missing token breakdowns count toward incomplete requests. This source does not count native web search usage. Reduction does not create clients or modify source records. Invalid usage or overflow fails reduction.
