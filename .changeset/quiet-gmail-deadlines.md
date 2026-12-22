---
"@lychee-tools/service-gmail": minor
---

Bound each Gmail and OAuth HTTP request to 15 seconds and each complete search to 120 seconds. Timeouts fail the entire operation with `READ_FAILED` and a failed response audit instead of returning partial results. Narrow searches that exceed the budget. Audit acknowledgement is not timed out, and no client API changes are required.
