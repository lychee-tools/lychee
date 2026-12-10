# Open Responses

This subset is defined against [Open Responses 2026-04-24](https://www.openresponses.org/specification/2026-04-24).

[Open Responses](https://www.openresponses.org/specification) is an open specification for interoperable model requests, responses, and tool calls across providers. The [specification project](https://github.com/openresponses/openresponses#whats-in-this-repo) publishes schemas rather than an official JavaScript client library. This package defines TypeScript types for the subset used by `ChatModel`, independently of any provider SDK.

## Items and fields

`ChatInputItem` supports string-content `message` items for `user`, `developer`, and `assistant`; assistant messages with `output_text` parts; `reasoning` items; `function_call` items; and string-valued `function_call_output` items. A `ChatOutputItem` is an assistant message with `output_text`, a reasoning item, or a function call.

The item and content fields use the specification's names. Messages use `type`, `id`, `role`, `content`, `status`, and `phase` where applicable; `output_text` parts have `text` and optional `annotations`. Reasoning items have `id`, `summary` (with `summary_text` parts), and optional opaque `encrypted_content`. Function calls use `call_id`, `name`, and JSON-string `arguments`, with optional `id` and `status`; function outputs use `call_id` and string `output`. Where item `status` is exposed, this subset uses `completed`. Assistant request text uses the input shape; assistant output text also exposes optional `logprobs`.

## Function tools

`ChatFunctionTool` uses `type: "function"`, `name`, `description`, `parameters`, and the optional boolean `strict` field of [`FunctionToolParam`](https://www.openresponses.org/reference#object-FunctionToolParam). When supplied, `strict` indicates whether to enforce strict argument validation.
