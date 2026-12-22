---
"@lychee-tools/service-file-system": minor
"@lychee-tools/service-pdf": minor
---

Declare request and response audit payload schemas on File System and PDF Service definitions. The schemas describe the existing records, including confirmed and uncertain write effects. Recording, acknowledgement, and audit summaries are unchanged.

The exported audit entry types now distinguish operation- and status-specific fields. Narrow by `event`, `payload.operation`, and `payload.status` (for responses) before accessing fields present only on those branches.
