---
"@lychee-tools/runner": minor
---

Breaking: remove the host write failure projector. Drop `agent.sources.<name>.captureWriteFailure` and any imports of `CaptureWriteFailure`. Runner reports a thrown operation Error as `{ name, message }` in a failed tool result. Services that need to report a partial or uncertain write should put a readable summary in the Error message. Keep structured evidence such as `writeOutcome` in the Service audit. On `RECORDING_FAILED`, Runner no longer retains a custom failure result. See [#40](https://github.com/lychee-tools/lychee/issues/40) for future model access to audit.
