# Lychee

An open-source toolkit for running LLM jobs and conversations with persistent history and dependency-injected services.

> **Early development.** `@lychee-tools/contract`, `@lychee-tools/runner`, `@lychee-tools/service-file-system`, `@lychee-tools/service-pdf`, `@lychee-tools/service-llm`, and `@lychee-tools/service-clock` are available; more services are planned.
> Website: <https://lychee.tools>

## Layout

| Path | npm package | Status | Purpose |
| --- | --- | --- | --- |
| [`packages/contract`](packages/contract/README.md) | `@lychee-tools/contract` | Available | The service contract. Service authors depend on this package. |
| [`packages/runner`](packages/runner/README.md) | `@lychee-tools/runner` | Available | Runs jobs and keeps durable conversations. |
| [`services/file-system`](services/file-system/README.md) | `@lychee-tools/service-file-system` | Available | Lists metadata, creates directories, moves items, and sends items to the user Trash on macOS and Linux. |
| [`services/pdf`](services/pdf/README.md) | `@lychee-tools/service-pdf` | Available | Counts pages, reads, splits, extracts, and merges PDFs on macOS and Linux. |
| [`services/llm`](services/llm/README.md) | `@lychee-tools/service-llm` | Available | Generates structured output, searches the public web, and executes tool-enabled chat requests. |
| [`services/clock`](services/clock/README.md) | `@lychee-tools/service-clock` | Available | Reads current time and local calendar fields for a host-configured time zone. |
| `services/<name>` | `@lychee-tools/service-<name>` | Planned | Services such as Gmail, injected into jobs and conversations. |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup and verification.

## Security

Report vulnerabilities privately, as the [security policy](https://github.com/lychee-tools/.github/blob/main/SECURITY.md) describes.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
