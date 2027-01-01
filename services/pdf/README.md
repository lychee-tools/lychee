<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://lychee.tools/brand/wordmark-dark.svg">
  <img src="https://lychee.tools/brand/wordmark-banner.svg" alt="Lychee" width="360">
</picture>

Build AI apps fast from plug-and-play services.

# PDF Service (`@lychee-tools/service-pdf`)

Validate and derive PDFs under a host-selected directory on **macOS and Linux, using Node.js 24 or later**.

## Installation

Install the package with its only peer, `@lychee-tools/contract`:

```sh
npm install @lychee-tools/service-pdf "@lychee-tools/contract@^0.3.0"
```

## Usage

In a TypeScript ESM application using [Runner Jobs](https://github.com/lychee-tools/lychee/blob/main/packages/runner/JOB.md#wiring-jobrunner), pass an absolute `recordDirectory` from your application configuration and place `source.pdf` under the configured document root. Register the Service as `pdf`; Runner injects its client under that name in `execute`. Runner is a dependency of this example, not a peer of the Service.

```ts
import { createJobRunner } from "@lychee-tools/runner";
import { createPdfService } from "@lychee-tools/service-pdf";

const pdf = createPdfService("/home/operator/documents");
const runner = createJobRunner({ recordDirectory, services: { pdf } });
await runner.run({
  jobId: "count-pdf-pages",
  async execute({ pdf }, logger) {
    const { totalPages } = await pdf.countPages({ path: "source.pdf" });
    await logger.info("PDF pages counted", { totalPages });
  },
});
```

For direct use without Runner, see the [Contract guide](https://github.com/lychee-tools/lychee/blob/main/packages/contract/README.md#how-a-service-is-used) and [direct example](https://github.com/lychee-tools/lychee/blob/main/examples/basic/direct.ts).

The factory resolves the absolute POSIX root once and pins its resolved directory path and identity, including when the configured root is reached through a symlink. Afterwards, file paths are relative to that directory. Each segment is well-formed Unicode, nonempty, no more than 255 UTF-8 bytes, and excludes `.`, `..`, control and format characters. Paths use `/` and may include existing subdirectories. Sources are regular files; the service checks path components with `lstat` and rejects symlink traversal on a best-effort basis. Use file names and directories controlled by trusted writers: the path checks do not make the service a sandbox against concurrent replacements.

## Operations

| Operation | Kind | Request | Result |
| --- | --- | --- | --- |
| `countPages` | read | `{ path }` | `{ totalPages, ctime }`, with the physical page count |
| `read` | read | `{ path, pages? }` | `{ data, ctime }`, with base64-encoded original bytes or, if `pages` is supplied, a standalone PDF of those pages |
| `split` | write | `{ source: { path, ctime }, parts: [{ destination, pages }, ...] }` | Array of `{ path, ctime }` in part order |
| `extract` | write | `{ source: { path, ctime }, destination, pages }` | `{ path, ctime }` |
| `merge` | write | `{ sources: [{ path, ctime }, ...], destination }` | `{ path, ctime }`; concatenates the sources in request order |

Every request is a closed object. `pages` is a comma-separated list of 1-based physical page numbers and inclusive increasing ranges, for example `"1-3,5,9"`. Only digits, hyphens and commas are accepted. The selection must be strictly ascending and non-overlapping, with every page present in the source. Use `"2"`, not `"2-2"`. Split requires at least two parts that together cover every page exactly once; each part has its own ascending selection. Merge needs at least two distinct underlying files (aliases and hard links to the same file do not count as separate sources).

`ctime` is the POSIX **status-change time**, in RFC 3339 UTC with exactly nine fractional digits (for example `2026-12-18T12:10:22.601066869Z`). Use the value from the most recent `countPages` or `read` of the source. Both return the time of a stable read. Some file systems update status-change time during a read; the service retries a read operation's file snapshot once if that time alone changes. Writes do not refresh a caller's precondition: a mismatch means **re-read and retry**. Writes check sources across the read and again before each publish. Results report the output's status-change time after publication, not the source's.

### Accepted PDFs and limits

The service accepts structurally intact, unencrypted PDFs without scripts, automatic actions, or external file dependencies. The sole automatic-action exception is an unambiguous initial view of a physical page in the same file using `/OpenAction [page /Fit]`; it is accepted by `countPages` and original-byte `read` only. Supported streams are unfiltered, FlateDecode, and DCTDecode. Derived PDFs copy physical pages; the service rejects documents whose page content or interactive structure it cannot faithfully preserve, including annotations, forms, or tags. Successful validation is not rendering, OCR, signature verification, or proof that a PDF is safe to open.

- Each original or derived PDF is smaller than **50,000,000 bytes**. Selected inputs total at most **100,000,000 bytes and 512 physical pages** per call; derived outputs total at most **100,000,000 bytes**.
- Merge accepts at most **16 sources**; split accepts at most **16 parts**.
- PDF processing runs in a worker with a **10-second** budget, bounded parser and allocation work, and at most two concurrent workers per process. File I/O and audit are separate from that deadline.
- The service does not truncate base64. Runner's [CodeMode result limits](https://github.com/lychee-tools/lychee/blob/main/packages/runner/CONVERSATION.md#javascript-json-query-tool) apply separately.

### Publishing and approval

All destination parents must already exist. The service preflights all destinations (including case and Unicode-equivalent basenames conservatively within a parent), stages and syncs hidden temporary files, and publishes with exclusive hard links. Existing entries are not replaced. It confirms each item after removing its temporary name and syncing its parent. The volume must support hard links and directory sync. An interruption or unsafe path change can leave staging files behind. Multi-output publication is not a transaction: on failure the service stops, does not roll back, and reports what it confirmed. Local metadata checks do not lock files or establish that changes elsewhere have reached the local view.

Sources are **never removed**. Use the [File System Service](https://github.com/lychee-tools/lychee/blob/main/services/file-system/README.md) separately to remove originals. Registering the services as `pdf` and `files` lets a model emit adjacent `pdf_split` and `files_delete` calls in one response for one [group approval](https://github.com/lychee-tools/lychee/blob/main/packages/runner/CONVERSATION.md#native-multi-call-responses-and-group-approval). A failed split skips the delete; the delete still checks its own requested `ctime`. Runner exposes the read operations through CodeMode and requires approval for model-driven writes.

## Errors and audit

`PdfError.code` is stable: `INVALID_REQUEST` (invalid path, arguments, or selection), `INVALID_PDF` (invalid or unsupported PDF or exhausted processing limits), `NOT_FOUND`, `REVALIDATE`, `ALREADY_EXISTS`, `IO_FAILED` (including an unconfirmed write), `AUDIT_REQUEST_FAILED`, `AUDIT_RESPONSE_FAILED`, or `UNSUPPORTED_PLATFORM`.

Write responses include `effects: { created, uncertain }`. `effects.created` contains confirmed output references (`{ path, ctime }`); `effects.uncertain` names outputs with an unconfirmed publication attempt. Programmatic clients can check `error instanceof PdfError` and read `error.effects`, a deeply frozen snapshot when evidence is available. The response audit's `effects` is the persisted record. To identify other destinations, compare the request with both lists; this does not establish that a name is unused. Missing evidence does not prove no effects.

For its [audit evidence](https://github.com/lychee-tools/lychee/blob/main/packages/contract/README.md#service-audit), the Service emits `pdf.request` before I/O and `pdf.response` afterwards for each validated call, paired by `callId`. Both acknowledgements are awaited. Audit keeps relative requests, status, error codes, and compact metadata or write evidence, never absolute paths, raw platform errors, PDF contents, or base64. An unacknowledged response does not undo an already published output.

A failed acknowledgement faults the host's audit scope, even if the caller catches the operation error. The scope rejects new managed work and rejects on disposal. See [Contract acknowledgement rules](https://github.com/lychee-tools/lychee/blob/main/packages/contract/README.md#audit-acknowledgement).

The Service's `audits` exposes the request and response payload schemas for these records. The schemas describe what is recorded, separate from operation validation and acknowledgement; the exported summary also accepts raw audit streams.

When effects are nonempty, the write Error's message includes a count for each nonempty category and, where space permits, the first relative output paths in evidence order. When outputs are uncertain, it directs callers to check them before retrying. The summary follows the audit privacy rules above and fits [Runner's tool exception message limit](https://github.com/lychee-tools/lychee/blob/main/packages/runner/CONVERSATION.md#tool-exception-serialization). With empty effects, the Error uses the usual message. Branch on the error code rather than the message text.

### Summary

Runner reports `{ created, uncertain }` under the Service's registration name. The package also exports `summarizePdfAudit` and its result type, `PdfAuditSummary`. Both counts are nonnegative safe integers; an empty audit stream yields two zeros. The summary contains only counts.

- `created` counts confirmed PDFs in `effects.created` on both successful and failed write responses.
- `uncertain` counts paths in write response `effects.uncertain` plus all requested destinations for write requests without a response for their `callId`.

Within one run or turn for one Service registration, repeated copies of a response with the same `callId` count once. A write response counts even if its request is missing. `countPages` and `read` contribute nothing.

## Verify

Follow the [repository checks](https://github.com/lychee-tools/lychee/blob/main/CONTRIBUTING.md#verify) and run `npm test --workspace @lychee-tools/service-pdf` after building. The suite uses synthetic PDFs and temporary directories.
