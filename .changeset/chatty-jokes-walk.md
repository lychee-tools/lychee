---
"@lychee-tools/service-file-system": minor
"@lychee-tools/service-pdf": minor
---

Breaking: rename `writeOutcome` to `effects` on response audit payloads and on the `result` returned by each service's write-failure capture helper. Replace imports of `CreateDirectoryOutcome` with `FileSystemEffects` and `PdfWriteOutcome` with `PdfEffects`. In PDF audit, read confirmed outputs from `effects.created` instead of `writeOutcome.published`. To find destinations previously listed in `notPublished`, subtract the created and uncertain paths from the request's destinations.
