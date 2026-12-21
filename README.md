<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://lychee.tools/brand/wordmark-dark.svg">
  <img src="https://lychee.tools/brand/wordmark-light.svg" alt="Lychee" width="360">
</picture>

Build AI apps fast from plug-and-play services.

> **Early development.**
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
| [`services/gmail`](services/gmail/README.md) | `@lychee-tools/service-gmail` | First publish pending | Searches a host-bound Gmail mailbox and reads complete inline message text. |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup and verification.

## Security

Report vulnerabilities privately, as the [security policy](https://github.com/lychee-tools/.github/blob/main/SECURITY.md) describes.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
