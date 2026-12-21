# @lychee-tools/service-file-system

## 0.1.1

### Patch Changes

- abaa576: Document Service audit as the source of structured write evidence when using Runner. The Services' programmatic error inspection helpers are unchanged.
- a42224a: Summarize recorded write outcomes in directory creation and PDF write error messages, within Runner's tool message limit. Errors identify confirmed, uncertain, and (for PDF) unpublished outputs when recorded, and advise checking uncertain paths before retrying. Error codes, audit records, and programmatic inspection helpers are unchanged.
- Updated dependencies [d77e58e]
- Updated dependencies [ffc4f02]
  - @lychee-tools/contract@0.2.2

## 0.1.0

- Introduce the File System Service for macOS and Linux with metadata listing, guarded move, and guarded Trash-only delete. The host's root is resolved once at construction and pinned to the resolved directory.
- Create directories with optional parent creation and trusted partial-failure evidence.
