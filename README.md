# Lychee

An open-source toolkit for running LLM jobs and conversations with persistent history and dependency-injected services.

> **Early development.** `@lychee-tools/contract` and `@lychee-tools/runner` are available; services are in development.
> Website: <https://lychee.tools>

## Layout

| Path | npm package | Status | Purpose |
| --- | --- | --- | --- |
| [`packages/contract`](packages/contract/README.md) | `@lychee-tools/contract` | Available | The service contract. Service authors depend on this package. |
| [`packages/runner`](packages/runner/README.md) | `@lychee-tools/runner` | Available | Runs jobs and keeps durable conversations. |
| [`services/file-system`](services/file-system/README.md) | `@lychee-tools/service-file-system` | In development | Lists metadata, moves items, and sends items to the user Trash on macOS and Linux. |
| [`services/pdf`](services/pdf/README.md) | `@lychee-tools/service-pdf` | In development | Counts pages, reads, splits, extracts, and merges PDFs on macOS and Linux. |
| `services/<name>` | `@lychee-tools/service-<name>` | Planned | Services such as Gmail or LLM, injected into jobs and conversations. |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup and verification.

## Security

Report vulnerabilities privately, as the [security policy](https://github.com/lychee-tools/.github/blob/main/SECURITY.md) describes.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
