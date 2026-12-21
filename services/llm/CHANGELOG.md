# @lychee-tools/service-llm

## 0.1.1

### Patch Changes

- ffc4f02: Breaking for Runner: move the `chatService` option from `createConversationRunner` into `services.chat`, and drop workarounds for the previously reserved name. The primary model entry must omit `operations` and is not bound in tool scopes. Existing records and the `chat` summary key are unchanged.
  
  Use the full registry type as the single type parameter on Conversation Runner options, handles, records, and result types that describe the registry. Audit and summary types for the primary model are inferred from the `chat` definition.
  
  The Service contract documents disposal independently of Runner; Runner-specific finalization stays in the Runner docs.
- Updated dependencies [d77e58e]
- Updated dependencies [ffc4f02]
  - @lychee-tools/contract@0.2.2
