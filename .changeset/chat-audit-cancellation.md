---
"@lychee-tools/service-llm": patch
---

Record Chat work interrupted by a shared audit acknowledgement fault as `failed` with `TRANSPORT`, even when the fault aborts the caller's request signal. Preserve earlier caller cancellation, timeouts, and observed usage.
