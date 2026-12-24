---
"@lychee-tools/contract": patch
"@lychee-tools/service-clock": patch
"@lychee-tools/service-file-system": patch
"@lychee-tools/service-gmail": patch
"@lychee-tools/service-llm": patch
"@lychee-tools/service-pdf": patch
---

Clarify when Service authors retain business audit evidence rather than trace calls, and link the built-in Service guides to the shared rule. Clock still emits no audit events; callers retain the time values they actually use when needed to explain a decision. No runtime behavior or record format changes.
