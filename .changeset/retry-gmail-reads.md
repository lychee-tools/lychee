---
"@lychee-tools/service-gmail": patch
---

Retry transient Gmail REST read failures with bounded backoff and respect Retry-After within the existing request and search limits. Keep complete results, stable errors, and paired audit records.
