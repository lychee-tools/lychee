# @lychee-tools/service-file-system

## 0.1.0

- Introduce the File System Service for macOS and Linux with metadata listing, guarded move, and guarded Trash-only delete. The host's root is resolved once at construction and pinned to the resolved directory.
- Create directories with optional parent creation and trusted partial-failure evidence.
