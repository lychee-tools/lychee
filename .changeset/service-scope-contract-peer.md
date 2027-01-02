---
"@lychee-tools/runner": minor
"@lychee-tools/service-clock": minor
"@lychee-tools/service-file-system": minor
"@lychee-tools/service-gmail": minor
"@lychee-tools/service-llm": minor
"@lychee-tools/service-pdf": minor
---

Breaking peer upgrade: install `@lychee-tools/contract@^0.4.0` together with this release. Upgrade Runner and the Services used by the application together; their previous releases require Contract 0.3.x. Migrate custom Service declarations and direct client acquisition using the Contract 0.4 migration notes.
