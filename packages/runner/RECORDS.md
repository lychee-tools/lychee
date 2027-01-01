# RunRecord storage specification

This document is the language-independent specification for Runner's persisted format. Implementations in any language interoperate when they use this specification to read and write the same record directory. It defines the directory layout, JSONL file format, fields and relationships for each kind of raw record and result line, write and read protocols, rebuild rules, and concurrency locks. TypeScript callers use the [Runner public entry](README.md#public-api). See [Job](JOB.md) and [Conversation](CONVERSATION.md) for execution and type contracts.

The specification also has two machine-readable forms: [JSON Schema](#json-schema) describes the structure of each line, and the [shared conformance cases](#shared-conformance-cases) provide valid and invalid files and expected results. The written rules, JSON Schemas, and shared conformance cases agree. For constraints the schemas cannot express (relationships, lifecycle, and time validity), the written rules and shared conformance cases govern.

## Scope

- The runtime environment is a local macOS/POSIX filesystem where multiple processes share a record directory. The specification relies on atomic replacement by `rename`, the durability semantics of `fsync`, and advisory locks via `flock`.
- Network filesystems and Windows are out of scope.
- In this specification, “reject” means the reader or writer fails with the corresponding [error category](#error-categories) and leaves existing files unchanged.
- Character classes are ASCII: digits are `0`–`9`, and letters are `A`–`Z` and `a`–`z`.

### Error categories

These categories describe storage operation failures. The recorded run terminal-state `errorCode` and tool response `result.code` have separate contracts.

| Category | Meaning |
| --- | --- |
| `INVALID_DATA` | Persisted content violates this specification: a malformed line (including a partial line outside the tail), invalid UTF-8, unsafe JSON, an oversized line or summary, invalid fields, sequences or relationships, an invalid directory entry name, or a duplicate identity |
| `IO_FAILED` | Filesystem access or reads fail; ownership, permissions, links, or file type do not meet requirements; a path or file is replaced or a file is truncated during reads or writes; or a lock operation, append, flush, or publication fails |
| `RUN_BUSY` | The required lock is held |
| `NOT_FOUND` | The requested raw records or the Job specified for rebuilding do not exist; queries handle empty values according to their respective read rules |

## Directory layout

```text
<recordDirectory>/
  jobs/<jobId>/<runId>.jsonl                   Raw records for one Job run
  conversations/<conversationId>.jsonl        All raw records for one Conversation
  results/jobs/<jobId>.jsonl                   Published run result set for one Job
  results/conversations/<conversationId>.jsonl Info line and published results for one Conversation
  locks/jobs.lock                             Mutual exclusion for Job execution and Job result rebuilding
  locks/conversations.lock                    Mutual exclusion for Conversation execution ownership and result rebuilding
```

### Ownership and permissions

- `recordDirectory` must be an absolute path explicitly supplied by the caller. The path may use a symbolic-link alias; the canonical real directory governs. Managed subdirectories and files below the root must be real entries.
- All managed directories and files must belong to the current user. Permission bits must be exactly `0700` for directories and `0600` for regular files. Writers must create entries that meet these requirements.
- Readers and writers must reject managed entries that are symbolic links, files with multiple hard links, of the wrong file type, or have incorrect permissions or owners, with `IO_FAILED`.
- If the root does not exist, readers must treat it as empty history: lists are empty and subscriptions treat the target as nonexistent. Writers must create the root and required subdirectories and make their creation durable.
- Other entries under the root (such as a host's own derived files) are out of scope and Runner ignores them.

### Names and enumeration

- Names starting with `.` are temporary writer entries. Readers must ignore them when enumerating, as well as files not ending in `.jsonl`.
- Subdirectory names under `jobs/` are jobIds. A jobId that does not match the [identifier format](#identifier-and-time-formats) is `INVALID_DATA`. A filename within such a directory, without `.jsonl`, is its runId. A runId that does not match the identity format is `INVALID_DATA`. The same runId under two Job directories is `INVALID_DATA`.
- A filename in `conversations/`, without `.jsonl`, is its conversationId and must match the identity format.
- A filename in `results/jobs/`, without `.jsonl`, is its jobId and must match the jobId format. A filename in `results/conversations/`, without `.jsonl`, is its conversationId and must match the identity format. Job enumeration does not inspect `results/conversations/`. Other files directly under `results/` belong to neither category; readers must ignore them.
- Known Jobs are the union of filenames in `results/jobs/` and directory names in `jobs/`. A Job with zero results is still known.
- The Job and Conversation identity spaces are independent. The same string can be both a runId and a conversationId.

## General JSONL rules

These rules apply to all raw record and result files.

### Lines and encoding

- A file consists of zero or more lines. Each complete line must be UTF-8-encoded JSON text followed by a newline LF (`0x0A`); newlines within the text must be JSON-escaped. Writers must output compact single-line JSON.
- Bytes after the last LF are a **partial tail**, not a record.
- Invalid UTF-8 is `INVALID_DATA`. Decoding must not strip a byte-order mark. A line beginning with U+FEFF is not a JSON object and is `INVALID_DATA`, whether it is the first line or a later line. All read paths (subscription, rebuilding, aggregation, Conversation loading, and result reading) follow the same rule. U+FEFF inside a JSON string value is valid and must be preserved as is.
- Raw record lines must not exceed 100,000,000 bytes, Job result lines 101,000,278 bytes, or Conversation result lines 101,000,188 bytes. All limits exclude LF and apply to partial tails too. Writers must reject oversized records; readers must reject oversized lines with `INVALID_DATA`.
- Each complete line must be a JSON object. For duplicate keys in an object on the line, the last value wins; writers must not emit duplicate keys.

### Safe JSON

Business fields in raw records, such as `payload`, `arguments`, and `result`, use safe JSON:

- Values must be `null`, booleans, finite numbers, strings, arrays, or objects. Object keys must be strings. Strings, including keys, must be well-formed Unicode without unpaired surrogates, including in escapes such as `\ud800`.
- Numbers must be parsed as finite IEEE-754 doubles. Overflow, such as `1e999`, is `INVALID_DATA`. Negative zero (`-0`) is distinct from `0`. Writers must preserve its `-0` representation and readers must preserve the value.
- The root value (the whole line) has depth 0. No value may exceed depth 256. A line must contain at most 1,000,000 values, counting the root, each array element, and each object property value, but not keys.
- A violation of any of these rules is `INVALID_DATA`. Writers must reject unsafe input without leaving a record.

The `summary` in result files has a smaller budget: maximum depth 128, at most 100,000 values, and at most 1,000,000 bytes in compact encoding. Its root must be an object.

### Stored message text

Stored messages are free text and may be in another language, including text written by earlier versions. Readers preserve them as written, and result publication and rebuilding copy the terminal `errorMessage` as written. No language migration is needed.

### Closed field sets

The field set for each `type` is closed. Any field other than the required and optional fields listed below is `INVALID_DATA`, as is an absent required field or an invalid field type or value. Keys inside `payload` and `arguments` are business data and are not subject to the closed field set.

### Identifier and time formats

| Name | Format |
| --- | --- |
| identity (runId, conversationId) | `^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`, where `$` means the actual end of the string |
| jobId | `^[a-z][a-z0-9]*(-[a-z0-9]+)*$`, at most 128 characters |
| nativeId (callId, itemId) | `^[A-Za-z0-9_-]{1,128}$` |
| Nonblank string | At least one character outside ECMAScript `\s`. Whitespace is U+0009–U+000D, U+0020, U+00A0, U+1680, U+2000–U+200A, U+2028, U+2029, U+202F, U+205F, U+3000, and U+FEFF |
| `at` (raw record time) | UTC, `YYYY-MM-DDTHH:MM:SS[.mmm]Z`: uppercase `T` and `Z`, fraction omitted or exactly three digits, seconds `00`–`59`. The date and time must exist on the calendar (`2026-02-30` is invalid) |
| Result time (`startedAt`, `endedAt`, `createdAt`, `updatedAt`) | As for `at`, with exactly three fractional digits |
| Local date | `YYYY-MM-DD`, a date that exists on the calendar |

The `pattern` in JSON Schema files uses ECMAScript regular expression semantics. Writers must generate millisecond-precision UTC timestamps (`2026-01-01T00:00:00.000Z`).

### Common envelope

Every raw record must have `sequence`, `at`, `type`, and an owner field: `runId` in Job files and `conversationId` in Conversation files.

- The owner field must equal the identity in the filename.
- `sequence` must be an integer from 1 through 2^53−1, starting at 1 for the first record in the file and increasing by 1 for each record.
- `at` is the write time and need not be monotonic. `sequence` determines order.

### Runner diagnostic events

In Job and Conversation records, `runner.log` carries infrastructure diagnostics and may include internal error details. Writers use the `error` level; readers accept all defined levels and any nonblank `event`, including historical free text. The following stable identifiers describe what Runner emits, not a field enumeration for readers.

| Scope | `event` | Diagnostic |
| --- | --- | --- |
| Job | `service.call_failed` | Service call failure |
| Job | `service.dispose_failed` | Service client disposal failure |
| Job | `job.execution_failed` | Exception from Job execution |
| Job | `records.save_failed` | Job recording fault |
| Conversation | `conversation.dependency_failed` | Conversation execution diagnostic, including dependency failures |

## Job raw records

File: `jobs/<jobId>/<runId>.jsonl`.

| type | Required fields | Optional fields |
| --- | --- | --- |
| `job.start` | `jobId` | |
| `job.log` | `level`, `event` | `payload` |
| `runner.log` | `level`, `event` | `payload` |
| `service.audit` | `service`, `event` | `payload` |
| `job.end` (completed) | `status`=`completed` | |
| `job.end` (failed) | `status`=`failed`, `errorCode`, `errorMessage` | |

- `level` must be `info`, `warning`, or `error`; `event` must be a nonblank string; `payload` must be a safe JSON object. Omitting the field and writing an empty object are distinct records.
- `jobId` must match the jobId format; `errorCode` must be `JOB_FAILED` or `RECORDING_FAILED`; `errorMessage` must be a nonblank string.
- `job.log` is a business log. See [Runner diagnostic events](#runner-diagnostic-events) for `runner.log` and the [audit envelope](#service-audit-envelope) for `service.audit`.

### Job lifecycle and relationships

1. The first record must be `job.start` and its `jobId` must equal the containing directory's name. `job.start` must not appear again.
2. At most one `job.end` may appear, and it must be last. No bytes, including a partial tail, may follow it.
3. A file with no `job.end` is a valid unfinalized prefix (a run in progress or a process crash). Its partial tail must stay in place and must not be treated as a record. Its runId remains occupied.
4. A file must contain at least one complete record. A zero-byte file or a file with only a partial line is `INVALID_DATA`. Writers must use [atomic publication of the first record](#atomic-publication-of-the-first-record) to prevent such files.
5. `service.audit` must also satisfy the [callId rules](#callid-rules).

```jsonl
{"runId":"r00000000","sequence":1,"at":"2026-01-01T00:00:00.000Z","type":"job.start","jobId":"example"}
{"runId":"r00000000","sequence":2,"at":"2026-01-01T00:00:00.050Z","type":"job.log","level":"info","event":"Read complete","payload":{"count":3}}
{"runId":"r00000000","sequence":3,"at":"2026-01-01T00:00:00.052Z","type":"job.end","status":"completed"}
```

## Conversation RunRecord

File: `conversations/<conversationId>.jsonl`. One file stores the whole Conversation and can contain multiple processing intervals.

| type | Required fields | Optional fields |
| --- | --- | --- |
| `conversation.info` | | |
| `turn.user` | `message` | |
| `turn.start` | `turnSequence` | `instructions`, `time` |
| `turn.assistant` | `message` | `itemId` |
| `turn.reasoning` | `itemId`, `encryptedContent`, `summary` | |
| `tool.request` | `callId`, `name`, `arguments`, `kind` | `itemId` |
| `tool.decision` | `callIds`, `decision` | `reason` |
| `tool.start` | `callId` | |
| `tool.response` | `callId`, `status`, `result` | |
| `tool.log` | `callId`, `level`, `event` | `payload` |
| `runner.log` | `level`, `event` | `payload` |
| `service.audit` | `service`, `event`, `payload` (required for the `chat` source, optional for other sources) | |
| `turn.end` | `turnSequence`, `status` | `errorCode`, `errorMessage` (required for failed only) |

Field values:

- `conversation.info`: `sequence` must be exactly 1.
- `turn.user`'s `message` and `turn.end`'s `errorMessage` must be nonblank strings. `turn.assistant`'s `message` may be any string, including an empty string.
- `turnSequence` must be an integer of at least 1. `instructions` must be a nonblank string.
- `time` is an optional `turn.start` field and must be a closed object when present. When the time zone is unknown, `capturedAt` must use the `at` format, `timeZone` must be `null`, `timeZoneSource` must be `"unknown"`, and `inputLocalDate` and `capturedLocalDate` must be `null`. When the time zone is known, `timeZone` must match `^[A-Za-z0-9_+./-]{1,128}$`, `timeZoneSource` must match `^[a-z][a-z0-9-]{0,127}$` and differ from `unknown`, and both local dates must use the local date format.
- `itemId` and `callId` must be nativeIds, except that `callId` in `tool.log` must be a nonblank string.
- `turn.reasoning`: `encryptedContent` must be a string or `null`; `summary` must be an array of strings.
- `tool.request`: `name` must match `^[A-Za-z0-9_-]{1,64}$`; `arguments` must be a safe JSON object; `kind` must be `read` or `write`.
- `tool.decision`: `callIds` must be a nonempty array of distinct nativeIds; `decision` must be `approve` or `reject`; `reason` must be a string.
- `tool.response`: `status` must be `completed`, `failed`, or `skipped`; `result` may be any safe JSON value.
- `tool.log`, `runner.log`: `level` and `event` follow the same rules as Job logs. See [Runner diagnostic events](#runner-diagnostic-events) for `runner.log`, which has no `callId` field.
- `turn.end`: `status` must be `completed`, `failed`, or `stopped`; `errorCode` must be `MODEL_FAILED`, `TOOL_FAILED`, `RECORDING_FAILED`, or `INTERRUPTED`.

### Processing intervals and relationships

Readers must validate the file with a sequential state machine. Any violation is `INVALID_DATA`.

**File and identity**

1. The first record must be `conversation.info`, and it must appear only once. The owner field must equal the conversationId in the filename.
2. The file must contain at least one complete record.

**Input queue and processing intervals**

3. The `sequence` of a `turn.user` is that input's turnSequence. `turn.user` can appear anywhere, including within a processing interval. Unclaimed inputs are queued by `sequence`.
4. `turn.start` opens a processing interval. No processing interval may be active, and `turnSequence` must identify the queued input with the lowest `sequence` (first in, first out). The first `turn.start` must carry `instructions`; a later `turn.start` that omits them uses the most recently persisted value.
5. A processing interval runs from `turn.start` through its corresponding `turn.end`. New `turn.user` records can be interleaved within the interval. The result's `startedAt` comes from `turn.start.at`.
6. `turn.assistant`, `turn.reasoning`, `tool.*`, `runner.log`, and `service.audit` may appear only within an active processing interval. Any other position is `INVALID_DATA`.

**Model audit and the projection window**

7. Primary model calls are represented by audit entries whose `service` is `chat`: `chat.request` and `chat.response` (see [Conversation Service audit](#conversation-service-audit)). A `chat.request` requires no outstanding `chat.request` and no open tool requests. Its `callId` must not have been used by any `chat.request` or `chat.response` within this processing interval. It clears tool state from previous batches.
8. A `chat.response` must use a `callId` not used by any `chat.response` in this processing interval. If there is an outstanding `chat.request`, the `callId` must match it. No tool requests may be open. A `chat.response` without a corresponding `chat.request` is one-sided evidence in historical archives and is also valid.
9. **Projection window**: `turn.assistant`, `turn.reasoning`, and `tool.request` (collectively, projection records) may appear only after a `chat.response` with status `completed`. Any other record (`chat.request`, `tool.decision`, `tool.start`, `tool.response`, `tool.log`, `runner.log`, a non-`chat` `service.audit`, or a non-`completed` `chat.response`) closes the window. Projection records and `turn.user` do not close it.
10. `itemId` must be unique across the entire file. The `callId` of each `tool.request` must also be unique across the entire file.

**Tool lifecycle**

11. A `tool.request` opens a request until the corresponding `tool.response` closes it. The `callId` of a `tool.log` must reference an open request.
12. `tool.start` must target the earliest open request, which must not have started before. A `write` request also requires an existing `approve` decision.
13. `tool.response` must target an open request with no previous response. Except for an “argument failure,” it must close the earliest open request. An argument failure is a response with `status` set to `failed` for a request that has neither started nor received a decision, with a `result` object containing `code: "INVALID_ARGUMENT"`. It can close any open request. This `result.code` is a record field and is distinct from the [`RunnerError` code](README.md#runnererror-and-diagnostics) of the same name. A `completed` response for a `write` requires an existing `approve` decision. A `skipped` response requires that the request has never started.
14. **Approval group**: Within a batch (`tool.request` records since the most recent `chat.request` or one-sided `completed` response), a group is a maximal sequence of requests with consecutive `sequence` values, all with `kind` set to `write`, none closed by argument failure. A `tool.decision` must contain exactly all members of one approval group in `callIds`, in request order. Every member must still be open and undecided. The decision applies to the whole group.

**Processing interval finalization**

15. The `turnSequence` of `turn.end` must match the active processing interval, with no open requests. A `completed` end also requires no outstanding `chat.request`, the most recent `chat.response` to have status `completed`, and, since the most recent `chat.request` (or one-sided `completed` response), a `turn.assistant` whose `message` contains a nonblank character and no `tool.request`. A turn may end as `failed` or `stopped` while a `chat.request` is outstanding.
16. `service.audit` for non-`chat` sources must follow the [callId rules](#callid-rules) within the scope of the current processing interval.

This example contains one completed processing interval:

```jsonl
{"conversationId":"r00000001","sequence":1,"at":"2026-01-01T00:00:00.000Z","type":"conversation.info"}
{"conversationId":"r00000001","sequence":2,"at":"2026-01-01T00:00:01.000Z","type":"turn.user","message":"Hello"}
{"conversationId":"r00000001","sequence":3,"at":"2026-01-01T00:00:01.100Z","type":"turn.start","turnSequence":2,"instructions":"Be brief."}
{"conversationId":"r00000001","sequence":4,"at":"2026-01-01T00:00:01.200Z","type":"service.audit","service":"chat","event":"chat.request","payload":{"callId":"m1"}}
{"conversationId":"r00000001","sequence":5,"at":"2026-01-01T00:00:02.000Z","type":"service.audit","service":"chat","event":"chat.response","payload":{"callId":"m1","status":"completed"}}
{"conversationId":"r00000001","sequence":6,"at":"2026-01-01T00:00:02.001Z","type":"turn.assistant","message":"Hello!"}
{"conversationId":"r00000001","sequence":7,"at":"2026-01-01T00:00:02.100Z","type":"turn.end","turnSequence":2,"status":"completed"}
```

### Additional writer constraints

Before appending, writers must run new records through the same state machine and enforce the additional constraints below. Readers do not check these constraints when reading historical files.

- The writer must first validate each `tool.request`'s arguments against the tool declaration. Invalid requests must still be recorded and must be closed immediately with an argument failure. They must not accept decisions or start.
- `tool.decision` must target only approval groups with valid arguments; `tool.start` must target only requests with valid arguments.
- A `completed` response requires a preceding `tool.start` for that request. An `INVALID_ARGUMENT` failure other than an argument failure also requires the request to have started.
- The `result` of a `skipped` response must be an object with `code` set to `STOPPED`, or with `code` set to `PREVIOUS_CALL_FAILED` and `failedCallId` referencing an earlier member of the same approval group that started, closed as `failed`, and shares the same decision.
- A `completed` `chat.response` requires an outstanding `chat.request` with the same `callId`.
- The writer must include `instructions` in `turn.start` on the first claim and when the value differs from the last persisted value, and omit them otherwise.
- Model output without visible text must not produce a `turn.assistant` record and thus does not split approval groups. The writer must store an empty object for `tool.request` arguments that cannot be captured safely.
- Each member of a rejected approval group must close with a `failed` response and `result.code` set to `REJECTED`.
- During normal execution, the writer must close unanswered tool requests in request order before storing `turn.end`, preserving acknowledged responses. For a failed turn, these responses must be `failed` and their `result.code` must match the turn's `turn.end.errorCode` (`MODEL_FAILED`, `TOOL_FAILED`, or `RECORDING_FAILED`). On stop, requests that have not started must close as `skipped` (`result.code` set to `STOPPED`); requests that started but have no confirmed result must close as `failed` (`result.code` set to `RESULT_UNAVAILABLE`). When no failure cause is available, results that cannot be confirmed likewise use `failed` and `RESULT_UNAVAILABLE`. On takeover, the writer must follow the finalization rules in [Partial-tail recovery](#partial-tail-recovery).

## Service audit envelope

`service.audit` uses the same envelope in both file types: `service` (any well-formed string, including the empty string for Jobs), a nonblank `event`, and an optional safe JSON object `payload`. The `service` is the source name bound at registration; see [Contents of summary](#contents-of-summary) for which sources appear in results. The envelope does not prescribe the order of each Service's stages. Generic readers and subscriptions validate the stored envelope and protocol relationships without a Service registry. Runner's [writer-side declaration validation](README.md#service-registration-and-audit-sources) is an additional check, not a change to the wire envelope. A missing stage means missing evidence. A missing follow-up audit record does not establish that an external operation did not occur.

### callId rules

A call's identity is `payload.callId` (a string in the top-level `payload` object). Records without a string there do not participate.

- **Ownership**: Each callId belongs to exactly one `service`. Use by a second source in the same scope is `INVALID_DATA`.
- **Duplicate events**: When the same callId and `event` appear again, `payload` must equal the first payload. Equality uses canonical JSON comparison independent of key order; `-0` and `0` are not equal. Valid duplicates remain in the file.
- **Scope**: For a Job, the scope is the entire file. For a Conversation, it is one processing interval and resets at `turn.start`. The `chat` source follows the next section instead of these rules.

### Conversation Service audit

Entries whose `service` is the [primary model's registration key](README.md#service-registration-and-audit-sources) follow this protocol. Other sources (including names with the same prefix, such as `chatty`) follow the ordinary audit rules.

| event | `payload` |
| --- | --- |
| `chat.request` | `callId` (a nonblank string); may also contain arbitrary safe JSON fields |
| `chat.response`, with `status` of `completed` or `cancelled` | `callId`, `status`, without `error` |
| `chat.response`, with `status` of `failed`, `refused`, or `incomplete` | `callId`, `status`, `error` (a closed object with nonblank strings `code` and `message`) |

`chat` events must contain `payload`. The `chat` source may use only the events in the table. The table defines the minimum payload protocol for storage. See the [Chat audit contract](https://github.com/lychee-tools/lychee/blob/main/packages/contract/README.md#chat-audit) for the live Service protocol. Readers must preserve extra payload fields as written. Their meaning is defined by the registered Service. Assistant text, reasoning, and tool proposals are stored as separate projection records in native response order. A rejected or invalid response does not produce projection records for its batch. Audit records do not constitute tool approval.

## Result files

Result files are published, rebuildable artifacts derived from complete terminal states in the raw records. They are independent of raw files: orphaned or stale results remain valid until explicitly rebuilt.

### Job results: `results/jobs/<jobId>.jsonl`

Each line is exactly one `run.result`:

| Field | Value |
| --- | --- |
| `type` | `"run.result"` |
| `jobId`, `runId` | Must equal the containing file's jobId and the runId to which the result belongs |
| `startedAt`, `endedAt` | Result time format; from `job.start.at` and `job.end.at`, padded to three fractional digits |
| `status` | `completed` or `failed`, from `job.end` |
| `errorCode`, `errorMessage` | Required for `failed` only, from `job.end` |
| `logCounts` | Required closed object `{ info, warning, error }`. Each value must be an integer from 0 through 9,007,199,254,740,991. Count `job.log` records in the raw run by level; a level with no records has count 0. `runner.log` is a separate diagnostic record. |
| `summary` | Safe JSON object subject to the [summary budget](#safe-json) |

```jsonl
{"type":"run.result","startedAt":"2026-01-01T00:00:00.000Z","endedAt":"2026-01-01T00:00:00.052Z","jobId":"example","runId":"r00000000","logCounts":{"info":1,"warning":0,"error":0},"summary":{"counter":{"reads":1}},"status":"completed"}
```

- An empty file represents a Job with zero results. Append order is publication order; the file need not be sorted by time.
- Each runId must be unique within the file. `jobId` must equal the filename's jobId.
- Raw record files are authoritative for runId identity. A raw runId must be unique across all Job directories. Paths that enumerate raw records (admission, rebuilding, and raw record subscription) must validate this and report `INVALID_DATA` on violation. If a result line's runId has a raw file with the same name, that file must be in the same jobId directory. Admission checks this for that Job's own result lines only. Rebuilding derives results anew from raw records, so rebuilt results always satisfy this requirement.
- An orphaned result (one with no raw records) is a stale derived line. It neither participates in cross-Job uniqueness nor occupies its runId (see [runId format and allocation](#runid-format-and-allocation)). If another Job's run acquires its runId, the two result files contain the same runId. Queries do not check across files and both lines are visible. Admission of the Job with the orphaned result fails with `INVALID_DATA`. [Rebuilding](#rebuild-rules) that Job removes the orphaned result and allows the Job to run again.
- If a Job directory exists under `jobs/` but its result file is missing from `results/jobs/`, a rebuild is required before that Job can start a new run.

### Conversation results: `results/conversations/<conversationId>.jsonl`

The file must begin with an info line, followed by one `run.result` per subsequent line:

| Line | Fields |
| --- | --- |
| info | `type`=`"conversation.info"`, `conversationId`, `createdAt`, `updatedAt`; `createdAt` comes from `conversation.info.at`, and `updatedAt` equals `createdAt` |
| `run.result` | `type`, `conversationId`, `turnSequence`, `startedAt` (`turn.start.at`), `endedAt` (`turn.end.at`), `summary`, `status` (`completed`, `failed`, or `stopped`, from `turn.end`); only `failed` includes `errorCode` and `errorMessage`, both taken from the raw `turn.end` |

```jsonl
{"type":"conversation.info","conversationId":"r00000001","createdAt":"2026-01-01T00:00:00.000Z","updatedAt":"2026-01-01T00:00:00.000Z"}
{"type":"run.result","conversationId":"r00000001","turnSequence":2,"startedAt":"2026-01-01T00:00:01.100Z","endedAt":"2026-01-01T00:00:02.100Z","summary":{"chat":{"requests":1}},"status":"completed"}
```

- `turnSequence` must increase strictly from one result line to the next, and the first result line must have a value greater than 1. `conversationId` must equal the filename's conversationId. Results follow processing interval finalization order.
- A zero-byte file or a file that does not begin with an info line is `INVALID_DATA`.

### Contents of summary

The keys of `summary` must be the source names registered with a pure summary function (`summarizeAudit`). Each such source must have a key even when its input stream is empty. Its value is the safe JSON returned by that function. The [Service contract](https://github.com/lychee-tools/lychee/blob/main/packages/contract/README.md#pure-summaries) and each Service define the business meaning of the keys and values. The entire mapping shares the [summary budget](#safe-json).

## runId format and allocation

- Newly allocated Job runIds and conversationIds must share the same format: the letter `r` followed by 8 characters from the lowercase Crockford Base32 alphabet `0123456789abcdefghjkmnpqrstvwxyz`, at least one of the 8 characters must be a digit.
- A new identity must not duplicate an occupied identity. If a candidate is occupied, the allocator must retry with a different candidate.
  - Job space: A candidate is occupied if and only if an entry named `<candidate>.jsonl` exists under any Job directory. Unfinalized raw files and entries of any type count. This check uses names only, without opening raw files or reading result files. A Job directory must itself be a valid managed directory; otherwise the operation fails with `IO_FAILED`. Allocation does not validate the rest of the history. Admission validates only that Job's own result file. An orphaned runId in a Job result file (whose raw file no longer exists) is not occupied and can be allocated again:
    - Allocated to the same Job: Appending the result fails with `IO_FAILED` because the runId is duplicated, and the raw records remain. Explicit [rebuilding](#rebuild-rules) replaces the orphaned result with the result from the new raw records.
    - Allocated to another Job: The new run completes normally, and admission and execution of other Jobs are unaffected. See [Job results](#job-results-resultsjobsjobidjsonl) for the consequences of duplicate IDs in result files.
  - Conversation space: The conversationIds in filenames in `conversations/` and `results/conversations/` are occupied. The allocator must reject allocation if these names are invalid or the entries do not meet requirements.
- Allocation and publication of the first record must be serialized by the owner lock for the respective space (`jobs.lock` for Jobs, `conversations.lock` for Conversations). See [Concurrency and locks](#concurrency-and-locks). Allocation in one space does not wait on allocation in the other.
- Readers must accept any identity that matches the identity format; they do not require the allocation format.

## Write protocol

### Atomic publication of the first record

New files (Job raw files, Conversation raw files, and result files) must be published atomically. The writer must first write the entire contents to a temporary file in the same directory with a name beginning with `.` and `fsync` it, then `rename` it to the final name and make the directory entry durable. Before publication, the final name does not exist. After publication, the reader sees a file that contains at least the complete first record. For Job and Conversation raw files, the writer must check under the owner lock, before publication, that the final name does not exist. If it already exists, the writer must reject publication (`IO_FAILED`) and leave the existing file unchanged.

- Job: Publish `job.start` as the first line.
- Conversation: Publish `conversation.info` (`sequence` 1) as the first line, then publish the info line of the result file. If a result file with the same name already exists at creation, the writer must reject creation to avoid reviving historical results.
- Result sets: Publish the entire contents (an empty set or rebuilt results) in the same manner, replacing a file with the same name.

### Appending and durability

- A record is durable only after it has been appended and `fsync` succeeds. The writer must acknowledge it only then.
- Each file must have at most one writer at a time, and appends must be strictly serialized. Before writing, the writer must allocate `sequence` (previous sequence plus 1) and `at` (current UTC time at millisecond precision) and validate the record completely against this specification. A validation failure must leave no bytes.
- Readers see a prefix of complete lines, possibly followed by a partial tail. One Conversation append can contain multiple records. If the write is interrupted, the prefix of its complete lines remains.
- After an append failure, the acknowledged complete prefix must remain and the writer must stop appending to the file. If the writer detects that the file it is writing was replaced or its permissions changed, it must stop writing with `IO_FAILED`. Business side effects and audit records are persisted independently and neither rolls the other back.

### Partial-tail recovery

- Job raw files are not recovered. Unfinalized files and partial tails left by a crash must remain unchanged. Readers must ignore partial tails, and rebuilding must skip unfinalized files.
- After acquiring `conversations.lock`, a new Conversation owner must recover each file when loading it: (1) If a partial tail exists, discard it by atomic replacement, preserving complete records and sequences (the file identity changes, so older subscriptions must reconnect). (2) If a processing interval is active, append a `tool.response` for each open request in request order, with `status` set to `failed` and `result.code` set to `RESULT_UNAVAILABLE`. Then append `turn.end` (`failed`, with `errorCode` set to `INTERRUPTED`). Do not re-execute old calls. (3) Keep accepted but unclaimed inputs in the queue. Recovery must not fabricate missing projection records, invitations, or approvals.

### Persist terminal state before deriving results

1. The terminal record (`job.end` for a Job, `turn.end` for a Conversation) must be durably appended first. A failed run does not erase recorded business facts.
2. The writer must then compute summaries sequentially in registration order and combine them into `summary`. Each summary function receives an iterable over all native `service.audit` entries for its source (from the whole file for a Job or from the current processing interval for a Conversation), or an empty stream if there are none. Each invocation may start at most 16 sequential traversals, with at most one active iterator at a time and no overlapping `next()` calls. An iteration violation prevents result publication even if the function catches the error. The function may stop reading early; the writer closes any iterator still active when the function finishes.
3. For a Job, before computing summaries the writer must validate the entire raw file (format, relationships, and completeness) and derive `logCounts` from `job.log`. Every `service` that appears in the file must be registered; otherwise the operation fails with `INVALID_DATA` and no result is published.
4. The writer must append a result line only after successfully computing `summary` (see [Appending and durability](#appending-and-durability)). If computation or append fails, the raw terminal state and previously published results must remain unchanged. [Rebuild](#rebuild-rules) when needed.
5. On the first run of a Job, the writer must publish an empty result set before `job.start`. If raw files already exist but no result file does, or if the result set is corrupt, the writer must reject the start (`INVALID_DATA`). A rebuild is required first.

## Reader rules

### Read consistency

- Each read returns the complete-line prefix as it exists when the file is opened. Later appends are left for the next read, so a single read does not constitute a cross-file snapshot.
- A file replaced or truncated during a read is `IO_FAILED`, including replacement by partial-tail recovery or rebuilding.
- Result queries must fully validate all selected result files before filtering and return independent copies. Results are independent of raw records; orphaned and stale results remain visible.
- When fetching a single Job result by runId, readers must select the line from the Job that contains the raw records: read each Job's result file in turn and return a line if a raw file with the same name exists under its Job directory (judged by name only). If there is no such line but exactly one orphaned line, return it. If there are no lines, return no result. Multiple orphaned lines for the same runId across Jobs are `INVALID_DATA`: there is no authority to determine which line is valid, and the reader must not choose arbitrarily.
- A missing result file for a known Conversation is `INVALID_DATA`. If a result file exists but the raw file is missing, only list queries can see the old results.
- Readers must not acquire locks.

### Subscriptions and replay

- A subscription must replay all complete records from the start of the file in `sequence` order, then wait for new complete lines in the same file. Reader and writer need not be in the same process.
- Replay must decode each line, parse JSON, and validate safe JSON, fields, and relationships. A validation failure is `INVALID_DATA` and terminates the subscription.
- The file must have at least one complete record. Reaching the end with only a partial tail or no records is `INVALID_DATA`. An ordinary partial tail after complete records indicates an in-progress write; the reader must wait for the rest of the line.
- Cancelling a subscription releases only that observation and does not affect execution. On reconnect, deduplicate by resource identity and `sequence`.
- A Job's `job.end` ends the stream. The subscription automatically completes after delivering it. Any bytes after `job.end`, including a partial tail, are `INVALID_DATA`. A Conversation subscription continues observing later input after `turn.end`.
- If the target Job raw file or the Conversation raw file for an existing handle does not exist when a subscription locates raw records at startup, the subscription must report `NOT_FOUND`.

## Rebuild rules

Rebuilding must derive and publish results anew based only on complete, valid raw terminal states. It must not execute Jobs or tools or modify raw files; partial tails remain.

- **Common**: Process only one relevant result set at a time. Rebuilding multiple objects publishes each file separately, not as a global transaction. On failure, already published files must remain unchanged. The rebuild registry must cover every `service` in the raw records, including retired sources, and declare its events. Rebuilding checks every stored audit against the current source declaration, even for an unfinished run or a source with no reducer. A missing source or mismatch fails with `INVALID_DATA` before the affected collection is replaced; no mismatched entries reach a reducer. Before the first stable release, historical audit formats are not guaranteed to match current declarations. If the root does not exist, rebuilding the entire set returns immediately. A rebuild for a specified Job reports `NOT_FOUND` as described below.
- **Job rebuild** (holding `jobs.lock`): For the specified jobId, or all [known Jobs](#names-and-enumeration) when none is specified (the union of filenames in `results/jobs/` and directory names in `jobs/`, including Jobs with only an empty directory and no result file), validate every raw file for that Job. Each file with `job.end` produces one result, including `logCounts` derived anew from `job.log`. Skip unfinalized files. Sort results in ascending `(startedAt, runId)` order and atomically replace the Job's result file. The old result file's contents do not affect rebuilding, so orphaned results are removed. Even one corrupt raw file leaves that Job's old result set unchanged. The specified jobId must be a known Job; otherwise report `NOT_FOUND` and publish no files. If `jobs/<jobId>/` is empty or only orphaned results remain, publish an empty set.
- **Conversation rebuild** (holding `conversations.lock`): Scan each raw file completely, collect results derived from every `turn.end`, and atomically replace the corresponding result file with those results and the info line. An invalid file causes the rebuild to fail. After a successful rebuild, delete result files whose corresponding raw file no longer exists and flush the directory.
- Derivation and summary errors must not change raw files. After a result append fault, the published result prefix remains and raw recording and execution continue. Rebuild explicitly after execution ownership is released.

## Concurrency and locks

### Lock semantics

Each lock file provides a distinct kind of mutual exclusion.

| Lock | What it protects | When to acquire it | On contention |
| --- | --- | --- | --- |
| `jobs.lock` | At most one Job run or one Job result rebuild at a time in the same record directory. Covers business execution, client disposal, terminal recording, and result publication. | For a Job run, validate the run arguments (the Job object shape, `jobId`, and `execute`) without I/O, then acquire the lock before admitting the Job against saved history. For a Job result rebuild, acquire the lock at the start. Release it when the run or rebuild ends. | Immediate `RUN_BUSY` |
| `conversations.lock` | At most one Conversation execution owner in the same record directory (creation, input submission, decision submission, stop, recovery, scheduling, and result append), mutually exclusive with Conversation result rebuilding. | The owner acquires it on first creation, input submission, decision submission, or stop, and holds it until the owner closes or the process exits. A rebuild acquires it for its duration. | Immediate `RUN_BUSY` |

- Job and Conversation execution are independent and do not exclude each other; their identity spaces are separate. Checking occupancy, allocating a new identity, and publishing its first record must occur under the owner lock for that space. Each space allows only one creator at a time, so allocation needs no separate lock and the spaces share no locks.
- Queries and subscriptions do not acquire locks and can run concurrently with execution. They rely on [read consistency](#read-consistency) and atomic publication to obtain a consistent prefix.
- Even within one process, a record directory may have only one Conversation owner. A second acquisition also fails with `RUN_BUSY`.

### Locking mechanism

The lock file is `locks/<name>`, with permissions `0600` and owned by the current user. All implementations must use a nonblocking exclusive POSIX **`flock(2)`** advisory lock on it. They must use `flock` rather than `fcntl` record locks or `lockf`: these interfaces do not share a mutual exclusion mechanism, and interoperability is not guaranteed. The kernel releases the `flock` lock when all descriptors holding it close or the process terminates. The lock file remains in place, so a process crash leaves no lock state to clean up.

If the record directory, `locks/`, or the lock file is replaced while the lock is held, the owner must stop with `IO_FAILED` before continuing to write, publish, or finalize.

## Machine-readable contract

### JSON Schema

[schemas/](schemas/) contains draft-07 JSON Schemas exported from the implementation's schemas. Each kind of JSONL file has a schema, and every complete line in that file must validate against the same schema. The Runner package provides raw JSON files at `@lychee-tools/runner/schemas/<name>.schema.json` for implementations in any language:

| JSONL file | JSON Schema |
| --- | --- |
| `jobs/<jobId>/<runId>.jsonl` | [job-record.schema.json](schemas/job-record.schema.json) |
| `conversations/<conversationId>.jsonl` | [conversation-record.schema.json](schemas/conversation-record.schema.json) |
| `results/jobs/<jobId>.jsonl` | [job-result.schema.json](schemas/job-result.schema.json) |
| `results/conversations/<conversationId>.jsonl` | [conversation-result.schema.json](schemas/conversation-result.schema.json) (distinguishes `conversation.info` and `run.result` by `type`) |

JSON Schema expresses single-line structure only. The written rules and shared conformance cases specify relationships and lifecycle (such as the first info line in a [Conversation result file](#conversation-results-resultsconversationsconversationidjsonl)), calendar validity, callId rules, budgets, and line length. Tests ensure the checked-in files match what the code generates. After changing a schema in code, regenerate the files with:

```sh
npm run generate:schemas --workspace @lychee-tools/runner
```

### Shared conformance cases

[conformance/cases/](conformance/cases/) contains language-independent test cases. Each directory is a case, named by its path:

```text
conformance/cases/<group>/<name>/
  case.json   Description, operation, and expected result
  tree/       Record directory contents arranged according to this specification
```

To run a case, copy `tree/` to a temporary record directory (directory permissions `0700`, file permissions `0600`), run the `operation` in `case.json`, and check `expect`.

`case.json`:

```json
{
  "description": "Text description",
  "operation": { "name": "read-job-records", "runId": "r00000000" },
  "expect": { "outcome": "accept", "records": 2, "terminal": true }
}
```

Operations and expectations:

| `operation.name` | Arguments | Action | Expected fields for `accept` |
| --- | --- | --- | --- |
| `read-job-records` | `runId` | Read and validate the Job's raw records (once by scanning and once by subscription replay) | `records`: complete line count; `terminal`: whether `job.end` is present |
| `read-conversation-records` | `conversationId` | Read and validate the Conversation's raw records (scan and subscription replay) | `records`: complete line count; `partialTail`: whether a partial tail is present |
| `read-job-results` | `jobId` | Read the Job's result file | `results`: result line count |
| `read-conversation-results` | `conversationId` | Read the Conversation's result file | `results`: result count excluding the info line |
| `get-run-result` | `runId` | Fetch a single Job result by runId under the [read consistency](#read-consistency) selection rule (no result when `runId` does not exist) | `jobId`: the selected line's jobId, or `null` if no result |
| `admit-job` | `jobId` | Admit the Job under rule 5 of [Persist terminal state before deriving results](#persist-terminal-state-before-deriving-results), publishing an empty result set if needed | None |
| `job-run-id-taken` | `runId` | Determine whether the runId is occupied in the Job space (by names under `jobs/*/` only; see [runId format and allocation](#runid-format-and-allocation)) | `taken`: boolean |
| `rebuild-all-job-results` | None | [Job rebuild](#rebuild-rules) without specifying a jobId (empty source registry) | `resultFiles`: jobIds of result files in `results/jobs/` after rebuilding, in ascending order |
| `rebuild-job-results` | `jobId` | [Rebuild](#rebuild-rules) that jobId (empty source registry; raw records contain no `service.audit`). On `reject`, verify that directory contents outside `locks/` are unchanged. | `results`: result line count in the rebuilt result file; optional `logCounts`: array of per-line counts in file order |

A case can have an optional `append` field for very large inputs unsuitable for the repository. It maps relative paths to arrays of fragments. After copying `tree/`, the implementation must append the fragments to the corresponding file in order. A fragment is `{"text": "…"}` (literal text) or `{"repeat": "x", "count": N}` (repeat N times). The cases at the line size limit use this to generate input.

`expect.outcome` of `accept` means all read paths must succeed and produce the listed fields. `reject` means each path must fail with `expect.errorClass` (`INVALID_DATA` or `NOT_FOUND`). The `jsonl` files in case directories must be read byte for byte; partial-tail and invalid UTF-8 cases depend on this. Subscription reads may stop after the expected record count and need not wait for new records.

Implementations must recursively discover and run directories with a `case.json` under `conformance/cases/`. To add a case, add its directory. The TypeScript implementation runs all cases in [conformance.test.ts](https://github.com/lychee-tools/lychee/blob/main/packages/runner/tests/conformance.test.ts) and checks that accepted lines satisfy the JSON Schemas above.
