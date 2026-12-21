---
"@lychee-tools/service-file-system": minor
"@lychee-tools/service-pdf": minor
---

Breaking: the File System and PDF write-failure capture helpers and their recording-failure flag are removed. Replace calls to the helpers with `error.effects` after checking `error instanceof FileSystemError` or `error instanceof PdfError`, respectively.
