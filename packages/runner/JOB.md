# Job: Tasks and run results

A Job defines a task that can be called repeatedly. The definition specifies what to do and which capabilities it needs; the caller decides when to run it. JobRunner executes the task, finalizes the run, and publishes each result for individual queries.

## Job definition

`jobId` is a stable slug of at most 128 characters matching `^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$`. Runs with the same ID share a history group. `execute(clients, logger)` returns `Promise<void>` and waits for any work it starts before returning. Runner injects `clients` by registration name. The Job calls a client with `await clients.<source>.<operation>({ ... })` and leaves Service client construction and disposal to Runner. Use the asynchronous `logger` to persist logs. See the [Service contract](https://github.com/lychee-tools/lychee/blob/main/packages/contract/README.md#service-and-operation) for the Service shape and [Runner](README.md#service-registration-and-audit-sources) for registration.

### Define a Job

Define the example Service in `counter.ts`. See the [Service contract](https://github.com/lychee-tools/lychee/blob/main/packages/contract/README.md#service-and-operation) for the Service shape and author obligations.

```ts
import { Type } from "typebox";
import { defineService, type AuditCallback } from "@lychee-tools/contract";

type EmptyRequest = Readonly<Record<string, never>>;
type CounterAuditEntry = { event: "counter.read"; payload: Record<string, never> };
interface CounterClient extends AsyncDisposable { read(request: EmptyRequest): Promise<number>; }

export function createCounterService(value: number) {
  return defineService({
    description: "Read a scoped counter.",
    async createClient(audit: AuditCallback<CounterAuditEntry>): Promise<CounterClient> {
      return {
        async read(_request) {
          await audit({ event: "counter.read", payload: {} });
          return value;
        },
        async [Symbol.asyncDispose]() {},
      };
    },
    async summarizeAudit(entries: AsyncIterable<CounterAuditEntry>) {
      let reads = 0;
      for await (const entry of entries) if (entry.event === "counter.read") reads++;
      return { reads };
    },
    operations: { read: {
      description: "Return the current counter.", kind: "read",
      inputSchema: Type.Unsafe<EmptyRequest>(Type.Object({}, { additionalProperties: false })),
      outputSchema: Type.Number(),
    } },
  });
}
```

`read-counter.ts` derives the client type from the Service definition and declares only the registration name it needs:

```ts
import type { ClientsOf, Job } from "@lychee-tools/runner";
import type { createCounterService } from "./counter.ts";

type CounterClients = ClientsOf<{ counter: ReturnType<typeof createCounterService> }>;
export const readCounter: Job<CounterClients> = {
  jobId: "read-counter",
  async execute({ counter }, logger) {
    const count = await counter.read({});
    await logger.info("Read complete", { count });
  },
};
```

### Job logging SDK

`Logger.info/warning/error(event, payload?)` each write a `job.log` with `level` set to `info`, `warning`, or `error`, respectively, and return a Promise that acknowledges durable storage. Event names are nonblank, valid Unicode. See [General JSONL rules](RECORDS.md#general-jsonl-rules) for `payload` and line-size rules. Runner's infrastructure diagnostics use separate [`runner.log` records](RECORDS.md#runner-diagnostic-events).

#### Log levels and terminal state

Log levels indicate severity and do not change the outcome. Throw an exception to fail business execution. When publishing or rebuilding results, Runner derives the top-level [`logCounts`](RECORDS.md#job-results-resultsjobsjobidjsonl) from the raw `job.log` records, counting each level for both completed and failed runs.

## Wiring JobRunner

### Invocation example

Register the [Service](README.md#service-registration-and-audit-sources) under the name the Job requires. The result below records a reading of 3 and a read count of 1.

```ts
import { createJobRunner } from "@lychee-tools/runner";
import { createCounterService } from "./counter.ts";
import { readCounter } from "./read-counter.ts";

async function runCounter(recordDirectory: string) {
  const runner = createJobRunner({
    recordDirectory,
    services: { counter: createCounterService(3) },
  });
  const result = await runner.run(readCounter);
  console.log(result.runId, result.status, result.summary.counter.reads);
  return result;
}
```

### Public API

Import from the [Runner public entry](README.md#public-api).

```ts
export declare function createJobRunner<const TServices extends ServiceDefinitions>(
  options: { recordDirectory: string; services: TServices },
): JobRunner<TServices>;
```

`recordDirectory` is an absolute local path. Pass `services: {}` when no Service is needed. Construction captures configuration synchronously without I/O and reports invalid configuration as `INVALID_ARGUMENT`. `run` checks that `ClientsOf<TServices>` supplies the clients required by the `Job` and returns `JobRunResult<SummaryOf<TServices>>`. Queries and subscriptions derive the summary and `JobRecord<TServices>` from the concrete registry. Registration names can be dynamic strings if the Service types are known. An empty registry or an unspecialized `ServiceDefinitions` uses generic read types. See [Job queries, subscriptions, and rebuilding](#job-queries-subscriptions-and-rebuilding) for results, queries, and observation, and the [RunRecord storage specification](RECORDS.md) for the on-disk format.

## Execution interface and lifecycle

### Per-run dependency binding

Only after `run(job)` durably accepts the run and writes `job.start` does Runner create clients for the run in [registration order](README.md#service-registration-and-audit-sources). It calls `execute(clients, logger)` at most once per run. If any client fails to be created, business execution does not start. Factories clean up resources they did not hand over to Runner.

After business execution finishes or fails, Runner closes admission for new audit work, disposes each acquired client, and drains its accepted audit work before storing `job.end`. Runner disposes each instance once per run and disposes previously acquired clients even when a later creation fails. The client's own data property `[Symbol.asyncDispose]`, if present, must drain work that the client started; otherwise Runner skips disposal. Disposal or recording faults affect the final run status, and external side effects that already occurred are not rolled back. `run(job)` waits for run finalization and [result publication](RECORDS.md#persist-terminal-state-before-deriving-results).

### Run status and business facts

A `job.start` record does not mean business execution has started or is still running. `jobStarted` indicates that `execute` was called. Verify business side effects, the raw terminal state, and the published result separately.

### Execution mutual exclusion

On the same machine and in the same canonical directory, only one Job run or one Job result rebuild can run at a time. While it holds the lock, `run` and `rebuildJobResults` reject immediately with `RUN_BUSY`. See [Concurrency and locks](RECORDS.md#concurrency-and-locks) for lock scope and mechanism.

## Errors and storage failures

### Recorded failures

When both raw records and results can be persisted, Runner returns `status: "failed"` with a top-level `errorCode` and an English fallback `errorMessage`. Hosts localize by `errorCode`; see [RunnerError and diagnostics](README.md#runnererror-and-diagnostics). Business execution or disposal failures use `JOB_FAILED`. A logging or audit fault yields `RECORDING_FAILED` even if the task catches the exception, and takes precedence over a business failure.

### Recording faults and audit finalization

A recording fault closes admission for new Job business and logging calls, but allows final audit entries for a callId already recorded for that source. A later audit failure does not establish that there were no side effects.

### Handling storage failures

When Runner cannot guarantee completion of file operations, record append or flush, result publication, or cleanup, it rejects with [RunnerError](README.md#runnererror-and-diagnostics). Confirmed business side effects and records are not rolled back. First verify the actual state against the raw records. [Explicit rebuilding](#rebuilding-results) repairs results only and does not rerun the task.

## Job queries, subscriptions, and rebuilding

Published results are the input to queries; raw records are evidence of execution. A result can be missing because a run is in progress, publication failed, or the view is stale. Read the raw records to verify the execution process, approvals, or actual side effects. See the [RunRecord storage specification](RECORDS.md) for the on-disk shapes, consistency, and rebuilding rules of results and raw records.

### Return types

The [Runner public entry](README.md#public-api) exports `JobRunResult`, `JobLogCounts`, `JobSummary`, `RunFailure`, and `RunResultFields`. Their fields correspond to the [result files](RECORDS.md#result-files) and [summary fields](#summary-fields) below. The [Service registry](README.md#service-registration-and-audit-sources) determines the `summary` keys, and each corresponding Service's pure summary function defines the value. Queries infer the `summary` of `JobRunResult` from a concrete registry. An empty registry or an unspecialized `ServiceDefinitions` yields a generic `JobRunSummary` when observing historical runs. Reads validate only the generic format; for a specific type, the caller must ensure that the registry matches the history.

### Queries

| JobRunner method | Returns |
| --- | --- |
| `listJobs(options?)` | `JobSummary` in ascending jobId order, including Jobs with zero results |
| `listRunResults(options?)` | Matching `JobRunResult` in descending `(startedAt, runId)` order |
| `getRunResult(runId)` | Published result or null |
| `subscribeRecords({ runId, signal })` | `AsyncIterable<JobRecord<TServices>>`: validated [raw record replay and new records](RECORDS.md#subscriptions-and-replay), independent of result files |

Subscriptions report errors through iteration. The host projects records according to permissions; seeing a request does not grant authorization.

`options: { jobId?: string; from?: string; to?: string }`. jobId is an exact match; `from` and `to` are canonical UTC ISO timestamps and select `[from, to)` by `startedAt`. If both are supplied, `from < to` is required. Lists are empty when there are no matching results, but `listJobs` retains [known Jobs](RECORDS.md#names-and-enumeration) and does not inspect raw run records. `listRunResults` reads only the published set. `getRunResult` returns the result from the published line for the Job containing the raw records under the [read consistency](RECORDS.md#read-consistency) selection rules.

Queries return independent copies. A standalone read-only host uses `createJobRunner({ recordDirectory, services: {} })` without execution clients or summary definitions. See [Reader rules](RECORDS.md#reader-rules) for reads and [Error categories](RECORDS.md#error-categories) for storage operation failures.

### Summary fields

`JobSummary` (derived by the reader from published results, not stored separately): `jobId`, `runCount` (number of selected results), `latestResult` (result with the greatest `(startedAt, runId)`, or `null` for zero results), and `updatedAt` (`latestResult.endedAt`, or `null` for zero results).

### JobRecord type

The [Runner public entry](README.md#public-api) provides the `JobRecord` type. Runner validates the format before writing and after reading from disk, and subscriptions deliver validated records. By default, `JobRecord` retains a generic `service.audit` envelope. With a concrete [Service registry type](README.md#service-registration-and-audit-sources), only `service.audit` is narrowed by registration name and native entry. JobRunner subscriptions infer `JobRecord<TServices>` from the registered Services. Optional registrations retain their possible audit variants, and dynamic names retain the native entries of known Services. An empty registry or unspecialized `ServiceDefinitions` yields a broad `JobRecord`. Precise types require raw records from a matching registry and library contract; reads from disk still validate only the generic envelope and relationships.

### Rebuilding results

`runner.rebuildJobResults({ jobId? })` acquires the Job lock and rebuilds results for the specified Job or all known Jobs from the raw records. See [Rebuild rules](RECORDS.md#rebuild-rules). If the specified `jobId` is not a known Job, the operation reports `NOT_FOUND` and publishes no files. The standalone maintenance function `rebuildJobResults({ recordDirectory, services }, options?)` needs no execution clients. Register all sources (including retired sources) in `services` under the source names in the raw records: supply a `{ summarizeAudit }` equivalent to the original run's function, or register `{}` for a source whose raw records are retained without a summary. An unregistered source causes the rebuild to fail. Rebuilding is limited to the relevant result set and does not execute tasks.
