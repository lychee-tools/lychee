<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://lychee.tools/brand/wordmark-dark.svg">
  <img src="https://lychee.tools/brand/wordmark-banner.svg" alt="Lychee" width="360">
</picture>

Build AI apps fast from plug-and-play services.

# Clock Service (`@lychee-tools/service-clock`)

Read current UTC time and calendar fields in an IANA time zone using Node.js 24 or later. Import the factory and the `ClockServiceOptions`, `ClockClient`, and `ClockSnapshot` types from the package's public entry.

## Installation

Install the package with its only peer, `@lychee-tools/contract`:

```sh
npm install @lychee-tools/service-clock "@lychee-tools/contract@^0.3.0"
```

## Usage

```ts
import { createClockService } from "@lychee-tools/service-clock";

const clock = createClockService({ timeZone: "America/Los_Angeles" });
```

`createClockService({ timeZone })` requires the host to supply an IANA time zone as a string. Pass `"UTC"` for UTC-only hosts. A missing or invalid zone (including a bare numeric offset) throws a configuration `RangeError` at construction; the service never infers the server's zone. The configured zone is a reference zone, not the user's location.

Pass `services: { clock }` in the options to `createJobRunner` or `createConversationRunner`. See Runner's [Service registration guide](https://github.com/lychee-tools/lychee/blob/main/packages/runner/README.md#service-registration-and-audit-sources) for setup.

Inside a Job's `execute`, use the client Runner supplies under the registration name. Given a JobRunner configured as above:

```ts
await runner.run({
  jobId: "read-clock",
  async execute({ clock }, logger) {
    const { localDate } = await clock.now({});
    await logger.info("Read local date", { localDate });
  },
});
```

With the same registration name, Conversation scripts can call `await clock.now({})` in [`run_code`](https://github.com/lychee-tools/lychee/blob/main/packages/runner/CONVERSATION.md#javascript-json-query-tool).

For advanced use without Runner, see the [Contract guide](https://github.com/lychee-tools/lychee/blob/main/packages/contract/README.md#how-a-service-is-used) and the [standalone Counter example](https://github.com/lychee-tools/lychee/blob/main/examples/basic/direct.ts).

## Operation

The single read operation `now({})` accepts a closed, empty object, samples the clock once per call, and returns a `Promise<ClockSnapshot>`. Invalid operation input rejects that Promise.

| Field | Meaning |
| --- | --- |
| `utc` | ISO 8601 UTC instant with millisecond precision. |
| `timeZone` | Configured IANA zone identifier, as supplied. |
| `utcOffset` | Signed offset at that instant (e.g. `-08:00` or `+00:00`), with seconds when present in historical zone data. |
| `localDate` | Gregorian date as `YYYY-MM-DD`, using a signed six-digit year outside the four-digit range. |
| `localTime` | 24-hour time as `HH:MM:SS`. |
| `weekday` | English weekday name. |

All six fields are strings. The JSON Schemas are available on `operations.now`.

The operation has no network, file, or write effects. Under the [Service audit contract](https://github.com/lychee-tools/lychee/blob/main/packages/contract/README.md#service-audit), Clock declares `audits: {}` and provides no summary. When a decision needs time evidence, retain the Clock value actually used and the decision it informed, such as the local date chosen for an archive. A record's write timestamp is not that value, and new Conversation turns do not automatically record a `turn.start.time` snapshot.

## Verify

Follow the [repository checks](https://github.com/lychee-tools/lychee/blob/main/CONTRIBUTING.md#verify). After building, run `npm test --workspace @lychee-tools/service-clock` for clock, schema, and Runner integration tests using a synthetic model.
