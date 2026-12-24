---
"@lychee-tools/service-gmail": patch
---

Reject the literal thread IDs `.` and `..` before emitting a `gmail.request` audit. Each invalid call emits only a safe `INVALID_REQUEST` response and makes no OAuth or Gmail request.
