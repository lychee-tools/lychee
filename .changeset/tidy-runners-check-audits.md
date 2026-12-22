---
"@lychee-tools/runner": minor
"@lychee-tools/contract": patch
---

Runner validates Service audit declarations at registration and checks each event and payload against its source before recording or acknowledging it. Conversation still enforces the primary Chat protocol separately. Result derivation uses the current declarations; raw record readers and subscriptions remain independent of registrations.

For standalone Job or Conversation rebuilds, add `audits` to each registered source, including retired sources and sources without a reducer. Keep declarations aligned with the facts being rebuilt; incompatible pre-stable history is rejected without replacing the affected result collection. The Service contract now links to these Runner validation rules.
