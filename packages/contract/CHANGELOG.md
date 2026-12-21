# @lychee-tools/contract

## 0.2.2

### Patch Changes

- d77e58e: Link the Service and Job documentation to runnable examples of JobRunner, including audit summaries and result queries.
- ffc4f02: Breaking for Runner: move the `chatService` option from `createConversationRunner` into `services.chat`, and drop workarounds for the previously reserved name. The primary model entry must omit `operations` and is not bound in tool scopes. Existing records and the `chat` summary key are unchanged.
  
  Use the full registry type as the single type parameter on Conversation Runner options, handles, records, and result types that describe the registry. Audit and summary types for the primary model are inferred from the `chat` definition.
  
  The Service contract documents disposal independently of Runner; Runner-specific finalization stays in the Runner docs.

## 0.2.1

### Patch Changes

- 1d5a9f3: Document the order of Runner Service scope finalization and clarify how Service disposers finish audit work.

## 0.2.0

### Minor Changes

- b953c5b: Require `typebox` 1.4.9 or later: the peer dependency range is now `^1.4.9` (was `^1.3.37`). Install `typebox@^1.4.9` in the consuming project; the package is tested against that version.

## 0.1.1

### Patch Changes

- 3679671: Ship `CHANGELOG.md` in the published package.
