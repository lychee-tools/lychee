<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://lychee.tools/brand/wordmark-dark.svg">
  <img src="https://lychee.tools/brand/wordmark-banner.svg" alt="Lychee" width="360">
</picture>

Build AI apps fast from plug-and-play services.

# LLM and Chat Services (`@lychee-tools/service-llm`)

Server-side model clients for making structured judgments about supplied material, searching public information, or making a single chat request with tool declarations. The library handles authentication, transport, and result validation. Callers choose what to send and verify the results against their business requirements.

## Supported provider

The library supports **OpenAI Codex** using OAuth credentials from a ChatGPT subscription (stored under `openai-codex`). Calls count against that account's quota. Choose a model ID from the Codex catalog supported by this library. Search uses the provider's hosted web search. Structured output and strict tool argument generation use the [strict generation subset](SCHEMAS.md#strict-generation-subset).

## Installation and runtime

Use Node.js 24 or later. Install the package with its only peer, a version of `@lychee-tools/contract` that supports Service audit declarations:

```sh
npm install @lychee-tools/service-llm @lychee-tools/contract
```

The library implements the [Service contract](https://github.com/lychee-tools/lychee/blob/main/packages/contract/README.md). npm installs implementation dependencies, including `@earendil-works/pi-ai@1.10.0` and TypeBox, automatically.

The transitive `protobufjs` postinstall script is unnecessary for this library at runtime. With npm 12, run `npm install-scripts deny protobufjs` after installing to record that decision in your project's `package.json`.

## Service configuration

Import both Services from `@lychee-tools/service-llm`, their only public entry. The factories `createLlmService({ credentials, model, timeoutMs })` and `createChatService({ credentials, model, timeoutMs })` share the same configuration. Importing the package or creating a Service does not read credentials or send requests.

- **`credentials`**: The host supplies a `CredentialStore` with credentials for the [supported provider](#supported-provider). This type is structurally compatible with [pi-ai’s `CredentialStore`](https://github.com/earendil-works/pi/blob/v1.10.0/packages/ai/README.md#credential-store), so a pi-ai store such as `InMemoryCredentialStore` can be passed directly. The injected store is the sole credential source; the library does not fall back to environment variables, credential discovery, or API keys.
- **`model`**: A required `LlmModelConfig` (`{ id, thinking }`). Choose `id` from the [supported catalog](#supported-provider), which does not change with local Pi configuration, plugins, or remote discovery. The `thinking` values are `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`; choose one supported by the selected model. A missing or unsupported model configuration fails at construction with `CONFIGURATION`.
- **`timeoutMs`**: A required inference deadline in milliseconds. Supply a positive safe integer no larger than 2,147,483,647. An invalid value fails at construction with `CONFIGURATION`. See [Request deadline](LLM-SERVICE.md#request-deadline) for what the deadline covers.

Each Service captures its model and deadline by value. Create a separate instance for a different configuration. Individual requests and model tools take only business inputs.

## Services at a glance

| Service | Purpose | Runner integration | Audit |
| --- | --- | --- | --- |
| [LLM Service](LLM-SERVICE.md) | Make structured judgments about text or PDFs, or search public information. | Register in `services` under a host-chosen name for use in jobs and as a conversation tool. | `llm.*`; the source name is the registered name, such as `llm`. |
| [Chat Service](CHAT-SERVICE.md) | Execute a model request with tool declarations. | Use as the [primary Conversation model](https://github.com/lychee-tools/lychee/blob/main/packages/runner/README.md#service-registration-and-audit-sources). | `chat.*`. |

For direct use, get a new client with `await service.createClient(audit)`. The host supplies the [audit callback](#audit) and disposes of the client. When integrated with [Runner](https://github.com/lychee-tools/lychee/blob/main/packages/runner/README.md#service-registration-and-audit-sources), Runner creates and disposes of clients and receives their audit records.

## Client lifecycle

Both clients use the same disposal contract. `[Symbol.asyncDispose]()` rejects new calls with `CONTEXT_CLOSED` and waits for accepted operations, audit callbacks, pending credential store operations, and background cleanup. Repeated disposal calls share the same result. Disposal does not cancel requests and may finish after an individual call is cancelled or times out. Disposal collects audit and cleanup failures in an `AggregateError`. Cleanup failures reported as an `AggregateError` by the credential store are included only as safe messages.

## Audit

Both Service definitions expose a read-only `audits` map keyed by event name. Its descriptions and payload JSON Schemas describe the records these clients emit, and supply the TypeScript types shared by the audit callbacks and reducers. These declarations are structural, not runtime validators: live request admission, acknowledgement, access control, and reduction of historical evidence keep their own rules.

`createClient(audit)` takes an awaitable `audit({ event, payload })` callback that receives independent snapshots. After admission, the client records the intended request and waits for acknowledgement before resolving credentials or starting transport. Each call emits at most one response record and waits for acknowledgement before delivering the result. A request record and its acknowledgement establish what was prepared and stored, not whether it was sent, processed, or billed.

Under the [Service contract's acknowledgement requirements](https://github.com/lychee-tools/lychee/blob/main/packages/contract/README.md#service-audit), the receiver durably saves the record before acknowledging it. A direct caller that explicitly does not retain records may supply a no-op callback. If the request acknowledgement fails, model work does not start. If the response acknowledgement fails, the call rejects with an audit error. Check its evidence and any saved records before retrying to avoid resending a request that may already have been processed.

Records omit credential fields and authentication headers. Hosts restrict access and store records as private data. Record size and structure are governed by the receiver, including [Runner's record rules](https://github.com/lychee-tools/lychee/blob/main/packages/runner/RECORDS.md#general-jsonl-rules) when using Runner.

## Usage summaries

The public entry provides [LLM](LLM-SERVICE.md#llm-audit-reduction) and [Chat](CHAT-SERVICE.md#usage-and-reduction) audit reduction, plus a [shared usage summary schema and validator](LLM-SERVICE.md#published-usage-summaries).

## Verification

Follow the [repository checks](https://github.com/lychee-tools/lychee/blob/main/CONTRIBUTING.md#verify). From the repository root, build with `npm run build`, then run `npm test --workspace @lychee-tools/service-llm` for this package's suite, which uses mocked provider requests. Live provider verification requires separate authorization.
