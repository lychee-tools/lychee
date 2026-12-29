# Runnable consumer examples

These examples show how to use Lychee packages from a consumer project. The package docs link here as the single source for their example code. Running the examples against fresh installs of the packed tarballs verifies that the packages work as consumers receive them.

- [Basic](basic/run.ts): read a [counter Service](basic/counter.ts), replay its audit, and publish a count of recorded reads. An offline [Conversation](basic/conversation.ts) pairs scripted chat audits and checks operation inputs and results against plain JSON Schema. The [direct Counter](basic/direct.ts) uses the same Service and an in-memory audit recorder without Runner.
- [Stock sync](realistic/run.ts): combine [inventory read and write Services](realistic/services.ts), log across severity levels, and compare the evidence and summaries for completed and failed runs.
- [PDF inbox](file-system-pdf/run.ts): use File System and PDF Services to split local PDFs, use the Clock Service to date the archive, and inspect write summaries and raw audit evidence for a successful run and an occupied destination.

## Run the examples

From the repository root, run `npm run test:examples`. See [Contributing](../CONTRIBUTING.md#verify) for what the check verifies. After building, run `node --test examples/tests/*.test.ts` to check the direct Stock audit behavior and that the current reducers can rebuild the archived example results without touching the raw records.

To run just the direct Counter in a Node.js 24+ ESM project, install `@lychee-tools/contract`, copy `basic/direct.ts` and `basic/counter.ts`, and run `node basic/direct.ts`. The in-memory recorder acknowledges entries for this offline demo; it does not persist them. Declare the scope before the managed client so `await using` disposes the client first.

To run a Runner example in your own Node.js project, copy its directory into an ESM project and follow the [Runner installation instructions](../packages/runner/README.md#installation-and-runtime-requirements). Run `node basic/run.ts /absolute/path/to/new-record-directory` or `node realistic/run.ts /absolute/path/to/new-record-directory` from that project. Use a fresh record directory for each invocation.

For the PDF inbox, also install `@lychee-tools/service-clock`, `@lychee-tools/service-file-system`, `@lychee-tools/service-pdf`, and `pdf-lib@1.17.1` for [demo data generation](file-system-pdf/prepare-demo.ts). Run `node file-system-pdf/run.ts /absolute/path/to/new-record-directory`. It creates and cleans up its own temporary inbox and keeps the Job records in the directory you pass.
