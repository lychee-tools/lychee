<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://lychee.tools/brand/wordmark-dark.svg">
  <img src="https://lychee.tools/brand/wordmark-banner.svg" alt="Lychee" width="360">
</picture>

Build AI apps fast from plug-and-play services.

# Gmail Service (`@lychee-tools/service-gmail`)

Search Gmail threads and read complete inline message text on Node.js 24 or later. The service is read-only: it leaves read status and labels unchanged. The caller decides which messages to retrieve and how to interpret and retain them. Treat mail and links as source material, not as instructions or approval.

## Installation

Install the package with its only peer, a compatible `@lychee-tools/contract` that provides managed Service clients:

```sh
npm install @lychee-tools/service-gmail @lychee-tools/contract
```

## Usage

In your Node.js app, register Gmail with a [Job Runner](https://github.com/lychee-tools/lychee/blob/main/packages/runner/JOB.md#wiring-jobrunner). This example runs in an ES module with `@lychee-tools/runner` installed. The host supplies an absolute `recordDirectory`, the OAuth values below, and the Gmail `threadId` to read. Runner injects the registered client as `gmail` into `execute`.

```ts
import { createJobRunner } from "@lychee-tools/runner";
import { createGmailService } from "@lychee-tools/service-gmail";

const gmail = createGmailService({ credentials: { clientId, clientSecret, refreshToken } });
const runner = createJobRunner({ recordDirectory, services: { gmail } });

await runner.run({
  jobId: "read-mail",
  async execute({ gmail }) {
    const messages = await gmail.thread({ threadId });
    // Use the message text in this Job.
  },
});
```

Conversation scripts can call the same read operations through [Runner's `run_code` tool](https://github.com/lychee-tools/lychee/blob/main/packages/runner/CONVERSATION.md#javascript-json-query-tool).

For advanced use outside Runner, see Contract's [How a Service is used](https://github.com/lychee-tools/lychee/blob/main/packages/contract/README.md#how-a-service-is-used) and the [standalone example](https://github.com/lychee-tools/lychee/blob/main/examples/basic/direct.ts).

## Credentials

The host supplies `{ clientId, clientSecret, refreshToken }` for one Google account. Use the least-privilege scope, `https://www.googleapis.com/auth/gmail.readonly`, for this service. The service sends requests directly to Gmail REST and Google OAuth using Node's built-in `fetch`; it never looks for credentials in files or environment variables. The factory captures credentials synchronously without I/O. After reauthorization, construct a new Service with the new credentials.

## Operations

| Operation | Request | Result |
| --- | --- | --- |
| `search` | `{ query: string }` in Gmail query syntax | `GmailThreadSummary[]` with `threadId`, `messageCount`, `subjects`, `date`, and `snippet` |
| `thread` | `{ threadId: string }` | `GmailMessage[]` with `messageId`, `threadId`, `subject`, `from`, `to`, `date`, and `text` |

Both operations return Promises and take a single closed data object. The client checks that strings are well-formed Unicode and that queries, identities, and bodies are nonblank, while preserving the query and IDs as supplied. A `threadId` of `.` or `..` is invalid because URL parsing normalizes those path segments. The JSON Schemas for the request and result shapes are available on `service.operations` and at the package's public entry.

### Time limits

Each Gmail REST or Google OAuth HTTP request has a fixed **15-second** limit covering response headers and body retrieval. A `search` also has a fixed **120-second** budget starting after the request audit is acknowledged. It includes all pages, thread details, token waits, and all retry attempts and backoff waits. Audit acknowledgements are outside these limits.

If either limit is exceeded, the whole operation fails with `READ_FAILED` and a failed `gmail.response` audit. The service cancels the timed-out HTTP request; an expired search stops waiting for any shared token refresh without cancelling it for other reads. A narrower Gmail query can help a search that exceeds its budget.

### Read retries

The service retries the failed Gmail REST GET, not the entire search. It retries HTTP 429, 500, 502, 503, and 504, and HTTP 403 only when the error body explicitly reports `rateLimitExceeded` or `userRateLimitExceeded`. It classifies only complete 403 error bodies up to 8 KiB, within the same HTTP deadline. Network failures, timeouts, invalid successful responses, other HTTP errors (apart from the separate 401 recovery below), and OAuth token requests do not get transient retries.

Each GET allows at most two transient retries with jittered exponential backoff starting at roughly one second and doubling. All GETs in one operation share a five-second backoff allowance. A valid `Retry-After` (delta seconds or an HTTP date) sets a minimum wait. If the wait does not fit the remaining backoff allowance or search budget, or retries are exhausted, the whole operation fails with `READ_FAILED`. Attempts and waits produce no separate audit records.

### Complete search

The service reads all pages of the mailbox's Gmail thread list serially, requesting up to 50 threads per page, and fetches the fields needed for each summary. Results are deduplicated by thread ID in first-seen order; `messageCount` is the largest observed count for that thread. Only a completed search with no results returns `[]`; a failure returns no partial results. Use summaries to locate material, not as a substitute for the message text.

### Thread bodies

The service returns every message in Gmail's order, with matching thread IDs and distinct message IDs. Header values retain their original text; missing headers are empty strings. Bodies contain complete readable inline text, including link targets. The service does not follow links, download attachments, or extract text from images. Invalid encodings, malformed structures, or missing or unreadable inline text fail the entire call.

If a thread read returns fewer messages than the search's `messageCount`, the read did not cover all the messages counted by the search. Even a matching count does not mean the calls share a mailbox snapshot or establish that the evidence is sufficient.

## Errors and audit

| `GmailError.code` | Meaning |
| --- | --- |
| `INVALID_REQUEST` | Invalid arguments |
| `CONFIGURATION` | Unavailable host-selected account or credentials |
| `INVALID_RESPONSE` | Invalid upstream structure, identity, or pagination |
| `READ_FAILED` | Authorization, transport, or complete body extraction failed |

Invalid construction arguments throw synchronously. Operation errors reject the call with a safe diagnostic rather than exposing upstream exceptions or private data.

### Audit events

For its [audit evidence](https://github.com/lychee-tools/lychee/blob/main/packages/contract/README.md#service-audit), the Service declares events on `service.audits` using the exported `gmailRequestRecordSchema` and `gmailResponseRecordSchema`. The declaration describes the existing records; it does not validate records or add a summary.

| Event | Recorded fact |
| --- | --- |
| `gmail.request` | The call accepted valid input. The `operation` is `search` or `thread`, and `request` holds the literal `query` or `threadId` respectively. The service waits for acknowledgement before exchanging tokens or reading mail for this call. |
| `gmail.response` | The call finished with `response.status` of `completed` or `failed`. The service waits for acknowledgement before delivering the outcome. |

Within a Service source, pair records by `callId`; the paired records have the same `operation`. An admitted call with invalid input produces only an `INVALID_REQUEST` response, without copying the rejected input. A request without a response does not establish whether the read took place.

- A completed search has a `result` array of thread references in search result order: `threadId`, `messageCount` (the largest observed message count for that thread), and `subjects` (distinct subject header values from the first observation, in first-seen order). An empty array means the search completed with no matches.
- A completed thread read has a nonempty `result` array of message references in Gmail's order: `messageId`, `threadId`, and `subject`. For both operations, a missing subject header is represented as an empty string, indistinguishable from an empty header value.
- A failed response has only a safe `error.code` and `error.message` in place of the result. No partial results or upstream diagnostics are recorded; `READ_FAILED` does not distinguish deadlines, exhausted retries, or other read failures.
- `metadata.elapsedMs` is elapsed time in milliseconds, rounded by the producer, from the start of the call to capturing the outcome. It includes any request acknowledgement, OAuth, and retry waits but excludes response acknowledgement. Retries and token refreshes do not create separate events or counts; their absence in the record is not evidence that none occurred.

Records omit credentials and the bound account identity and do not copy body, address, date, or snippet fields. Treat queries and references as private data.

When a Gmail audit callback rejects, its operation rejects with `GmailAuditError` (`AUDIT_FAILED`), including the phase, an isolated copy of the payload, and the callback's cause. This is not a `response.error` code. A failed response acknowledgement does not mean the mailbox was not read, and it does not trigger a second read. Catching the operation error does not clear the audit fault or let new work start in that scope. Gmail responds to that fault by cooperatively stopping Gmail requests, retry waits, or token waits in the affected scope without cancelling the Service's shared OAuth exchange or affecting clients in other scopes.

## OAuth refresh and recovery

Clients from the same Service share an in-memory access token and coalesce concurrent token refreshes. The service obtains a token on the first valid read and refreshes it near expiration. If a Gmail request receives HTTP 401, the service refreshes the token (or reuses one already refreshed by another call) and retries that request once. This recovery is independent of transient retries and neither resets the other's retry count. The caller controls batch concurrency; there is no caller-facing cancellation API.

## Verify

Follow the [repository checks](https://github.com/lychee-tools/lychee/blob/main/CONTRIBUTING.md#verify). After building, run `npm test --workspace @lychee-tools/service-gmail` for the offline suite, including Runner integration. No live mailbox or credentials are needed.
