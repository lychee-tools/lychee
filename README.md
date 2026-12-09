# Lychee

An open-source toolkit for running LLM jobs and conversations with persistent history and dependency-injected services.

> **Coming soon.** This repository currently holds only base files; no code is released yet.
> Website: <https://lychee.tools>

## Planned layout

| Path | npm package | Purpose |
| --- | --- | --- |
| `packages/contract` | `@lychee-tools/contract` | The service contract. Service authors depend on this package. |
| `packages/runner` | `@lychee-tools/runner` | Runs jobs and keeps durable conversations. |
| `services/<name>` | `@lychee-tools/service-<name>` | Services such as Gmail or LLM, injected into jobs and conversations. |

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
