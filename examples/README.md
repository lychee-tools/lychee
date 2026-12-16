# Job examples

The [counter](basic/run.ts) shows how a Job uses one Service. The [stock sync](realistic/run.ts) shows a read and a write Service, audit summaries, log levels, a recorded business failure, and result queries. Both examples use only in-process data.

From the repository root, run `npm run test:examples` to run both against fresh tarball installs. See [Contributing](../CONTRIBUTING.md#verify) for what the check verifies.

To run either example in your own Node.js project, copy its directory into an ESM project and follow the [Runner installation instructions](../packages/runner/README.md#installation-and-runtime-requirements). Run `node basic/run.ts /absolute/path/to/new-record-directory` or `node realistic/run.ts /absolute/path/to/new-record-directory` from that project. Use a fresh record directory for each invocation.
