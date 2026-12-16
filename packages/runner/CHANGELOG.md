# @lychee-tools/runner

## 0.2.2

### Patch Changes

- d77e58e: Link the Service and Job documentation to runnable examples of JobRunner, including audit summaries and result queries.
- Updated dependencies [d77e58e]
  - @lychee-tools/contract@0.2.2

## 0.2.1

### Patch Changes

- 1d5a9f3: Document the order of Runner Service scope finalization and clarify how Service disposers finish audit work.
- Updated dependencies [1d5a9f3]
  - @lychee-tools/contract@0.2.1

## 0.2.0

### Minor Changes

- b953c5b: `@lychee-tools/contract` and `typebox` are now peer dependencies instead of regular dependencies, so the Services and schemas you write share one copy with Runner. Install them yourself: `npm install @lychee-tools/runner @lychee-tools/contract typebox`. The accepted ranges are `@lychee-tools/contract` `^0.2.0` and `typebox` `^1.4.9` (was `^1.3.37`). Runner now requires `@earendil-works/pi-codemode` `^1.10.0` (was `^1.3.0`), which npm installs for you.

### Patch Changes

- Updated dependencies [b953c5b]
  - @lychee-tools/contract@0.2.0
