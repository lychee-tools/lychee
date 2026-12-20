---
"@lychee-tools/service-clock": patch
---

Introduce the Clock Service. Register it with a Job or Conversation to read a fresh UTC snapshot and the corresponding date, time, offset, and weekday in a required host-configured IANA time zone. Pass `"UTC"` for UTC-only hosts.
