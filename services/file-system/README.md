<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://lychee.tools/brand/wordmark-dark.svg">
  <img src="https://lychee.tools/brand/wordmark-banner.svg" alt="Lychee" width="360">
</picture>

Build AI apps fast from plug-and-play services.

# File System Service (`@lychee-tools/service-file-system`)

Give a Lychee job or conversation access to one local directory on **macOS and Linux, using Node.js 24 or later**. See the [Service contract](https://github.com/lychee-tools/lychee/blob/main/packages/contract/README.md) for client scope and [Service audit](https://github.com/lychee-tools/lychee/blob/main/packages/contract/README.md#service-audit) for evidence and acknowledgements. Runner exposes `list` to read-only CodeMode; model calls to `createDirectory`, `delete`, and `move` require [approval](https://github.com/lychee-tools/lychee/blob/main/packages/runner/CONVERSATION.md#write-tools-and-user-approval). Programmatic clients are trusted callers.

## Installation

Install the package with its only peer, `@lychee-tools/contract`:

```sh
npm install @lychee-tools/service-file-system "@lychee-tools/contract@^0.3.0"
```

## Usage

In a TypeScript ESM application using [Runner Jobs](https://github.com/lychee-tools/lychee/blob/main/packages/runner/JOB.md#wiring-jobrunner), pass an absolute `recordDirectory` from your application configuration. Register the Service as `files`; Runner injects its client under that name in `execute`. Runner is a dependency of this example, not a peer of the Service.

```ts
import { createJobRunner } from "@lychee-tools/runner";
import { createFileSystemService } from "@lychee-tools/service-file-system";

const files = createFileSystemService("/Users/example/Documents/Receipts");
const runner = createJobRunner({ recordDirectory, services: { files } });
await runner.run({
  jobId: "list-receipts",
  async execute({ files }, logger) {
    const entries = await files.list({ path: "" });
    await logger.info("Receipts listed", { count: entries.length });
  },
});
```

For direct use without Runner, see the [Contract guide](https://github.com/lychee-tools/lychee/blob/main/packages/contract/README.md#how-a-service-is-used) and [direct example](https://github.com/lychee-tools/lychee/blob/main/examples/basic/direct.ts).

The factory takes an absolute POSIX path to an existing directory. It resolves the path once at construction, including any symlinks in the root or its ancestors, and pins the resolved path and directory identity. Retargeting the original link does not redirect the service. If the directory at the pinned path is replaced, operations fail rather than use the replacement. The root cannot be a write target. The package exports the Service factory, its client/request/result and audit types, and `FileSystemError` and `FileSystemErrorCode`. The JSON Schemas are available on the returned Service's `operations`.

## Operations

All methods accept one closed request object. Paths are relative POSIX paths with `/` separators. A segment must be nonempty, well-formed Unicode, and at most 255 UTF-8 bytes. The names `.` and `..` and Unicode control (Cc) and format (Cf) characters are invalid. Input spelling is passed to the file system without case folding or Unicode normalization. The service checks each path component with `lstat` and rejects symlink traversal on a best-effort basis (see [Boundaries](#boundaries)). A listed symlink describes the link itself; it cannot be a write source or a directory to traverse.

| Operation | Request | Successful result |
| --- | --- | --- |
| `list` (read) | `{ path }`, using `""` for the root | Array of entries for the immediate children of that directory, sorted lexicographically by UTF-16 code units. Only metadata is read; files are not opened. Names that cannot be represented as valid paths and children that vanish while listing are omitted. |
| `delete` (write) | `{ path, ctime }` | `{ trashed: true }` once the original name is gone and the same item is confirmed in the [user Trash](#trash). Supports files and directories, including nonempty directories. |
| `move` (write) | `{ path, ctime, destination }` | The entry at `destination` with fresh metadata, including its post-rename `ctime`. Supports files and directories. The destination is the exact target, not a directory to move into. Its parent must already exist; use `createDirectory` if needed. |
| `createDirectory` (write) | `{ path, parents? }` | `{ created: string[] }`, with only the relative paths created by this call, outermost first. |

An entry is `{ path, type, size, mtime, ctime }`. `type` is `"file"`, `"directory"`, `"symlink"`, or `"other"`. `size` is the file's logical length in bytes as a safe JSON integer, or `null` for non-files. `mtime` is POSIX modification time; `ctime` is POSIX **status-change time**. Both are RFC 3339 UTC strings with exactly nine fractional digits (for example `2026-12-18T12:10:22.601066869Z`). The values come from Node's bigint `lstat` metadata. The underlying file system determines actual time precision.

`move` and `delete` compare the exact `ctime` from `list` before renaming. A mismatch means **re-list and revalidate**; status-change time can change without a content edit, and matching timestamps do not prove content equality. Move rejects an existing destination even if it is the same item, including case-only and normalization-only renames when the volume resolves those names to the same entry. To change only the spelling on such a volume, move to a free intermediate name, then use its returned `ctime` for a second move. These are two independent writes.

## Directory creation

`createDirectory` takes no `ctime`. With `parents` omitted or false, the parent must exist and any existing target returns `ALREADY_EXISTS`. With `parents: true`, missing components are created in order and existing directories can be reused only by their exact stored spelling. A case- or normalization-equivalent directory found by the volume under a different spelling gives `ALREADY_EXISTS`, even as an intermediate component. A non-directory component, including a symlink, is `INVALID_REQUEST` in this mode. Reusing an existing directory requires permission to read its parent's names. If the entire path already exists exactly as requested, the call succeeds with `{ created: [] }`.

A model can put the creation call immediately before a dependent write (such as a move or another Service's output) in one response for [group approval](https://github.com/lychee-tools/lychee/blob/main/packages/runner/CONVERSATION.md#native-multi-call-responses-and-group-approval). Failed creation skips the later call; this does not roll back directories already created.

## Trash

On macOS, `delete` uses `~/.Trash` and does not write Finder **Put Back** metadata. On Linux it uses the [freedesktop.org home Trash](https://specifications.freedesktop.org/trash/latest/) at `$XDG_DATA_HOME/Trash` (default `~/.local/share/Trash`), with an item in `files/` and a matching `info/*.trashinfo` restore record. The source must be on the same volume as Trash. Trash must be owned by the calling user, must not be writable by other users through group or world mode bits, and must have no symlink components. There is no cross-volume copy or permanent-delete fallback.

The service reserves each name exclusively and renames over its own empty reservation, not an existing Trash item. It uses the original basename if available and within the length limit, or generates a unique name. Linux restore records contain the original absolute path; these are filesystem metadata, not audit records.

## Errors and audit

| `FileSystemError.code` | Meaning |
| --- | --- |
| `INVALID_REQUEST` | Invalid arguments, a symlink or non-directory where a directory is required, or an unsupported write source type. |
| `NOT_FOUND` | The source or a required directory could not be found. |
| `REVALIDATE` | The provided `ctime` or a previously checked identity does not match. Re-list and revalidate. |
| `ALREADY_EXISTS` | The destination is occupied. |
| `IO_FAILED` | The operation failed or its outcome could not be confirmed. Verify local state before retrying a write. |
| `AUDIT_REQUEST_FAILED` | Request acknowledgement failed; the operation did not start. |
| `AUDIT_RESPONSE_FAILED` | Response acknowledgement failed; verify local state before retrying a write. |
| `UNSUPPORTED_PLATFORM` | The host is neither macOS nor Linux. |

Each validated request emits `file-system.request` before operation I/O. After I/O it emits one `file-system.response` for success or failure. Both are awaited, and the same `callId` and operation name pair the records. Requests include validated relative paths and any supplied `ctime` or `parents`; responses record status and a failure code or compact success evidence (such as the list count or new move `ctime`). Directory creation responses include `effects: { created, uncertain }`. Audit contains no absolute paths, file contents, raw platform errors, or listing results.

A failed acknowledgement faults the host's audit scope, even if the caller catches the operation error. The scope rejects new managed work and rejects on disposal; existing writes are not replayed or rolled back. See [Contract acknowledgement rules](https://github.com/lychee-tools/lychee/blob/main/packages/contract/README.md#audit-acknowledgement).

The Service's `audits` exposes the request and response payload schemas for these records. The schemas describe what is recorded, separate from operation validation and acknowledgement; the exported summary also accepts raw audit streams.

In directory creation audit, `effects.created` lists confirmed creations, outermost first; `uncertain` lists an attempted path that could not be confirmed or ruled out. Already existing directories are not attributed to the call. Programmatic clients can check `error instanceof FileSystemError` and read `error.effects`, a deeply frozen snapshot when evidence is available. The response audit's `effects` is the persisted record. Absence of evidence alone does not prove no effects.

When a directory creation Error has nonempty write evidence, its human-readable message summarizes the nonempty evidence categories with counts and, where space permits, the first relative paths in evidence order. It directs callers to check uncertain paths before retrying. The summary follows the audit privacy rules above and fits [Runner's tool exception message limit](https://github.com/lychee-tools/lychee/blob/main/packages/runner/CONVERSATION.md#tool-exception-serialization). With empty evidence, the Error uses the usual message. Branch on the error code rather than the message text.

### Summary

Runner reports `{ created, moved, trashed, uncertain }` under the Service's registration name. The package also exports `summarizeFileSystemAudit` and its result type, `FileSystemAuditSummary`. Every count is a nonnegative safe integer; an empty audit stream yields four zeros. The summary contains only counts.

- `created` counts confirmed directory creations in `effects.created` on both successful and failed `createDirectory` responses.
- `moved` and `trashed` count completed `move` and `delete` responses, respectively.
- `uncertain` counts paths in `createDirectory` response `effects.uncertain`, failed `move` and `delete` responses with `IO_FAILED`, and one for each write request without a response for its `callId`.

Within one run or turn for one Service registration, repeated copies of a response with the same `callId` count once. A response counts even if its request is missing. `list` contributes nothing.

## Boundaries

- Listing is not a snapshot. Node's path-based calls cannot pin path components: a concurrent writer can replace an ancestor with a symlink or substitute an entry between validation and use. Use a tree and Trash controlled by trusted writers; this is not a security sandbox.
- `move` checks that the destination is absent immediately before calling `rename`, but the check and rename are not atomic; **a concurrent creator in that window could be overwritten**. `delete` reserves and checks its unique Trash destination; a process that can change the reservation or replace a parent can still race the rename. Interruptions can leave an empty reservation or a Linux restore record behind.
- `move` and `delete` recheck the source before renaming and verify destination identity and absence at the original name afterwards. A failed confirmation does not roll back a rename. A directory's `ctime` describes the directory itself, not its descendants' contents.
- Directory creation is not atomic across a chain. It stops on the first failure and leaves any created directories in place. Write results confirm local state only.

## Verify

Follow the [repository checks](https://github.com/lychee-tools/lychee/blob/main/CONTRIBUTING.md#verify). To run the package's acceptance tests after building, use `npm test --workspace @lychee-tools/service-file-system` on macOS or Linux. Both CI platforms run the service suite; tests use temporary directories and isolated Trash fixtures.
