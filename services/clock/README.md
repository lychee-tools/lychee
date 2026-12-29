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
// Register with createJobRunner or createConversationRunner: services: { clock }
```

`createClockService({ timeZone })` requires the host to supply an IANA time zone as a string. Pass `"UTC"` for UTC-only hosts. A missing or invalid zone (including a bare numeric offset) throws a configuration `RangeError` at construction; the service never infers the server's zone. The configured zone is a reference zone, not the user's location.

To use Clock without a Runner, acquire it through Contract’s package-root `createClient({ service: clock, scope, source: "clock" })`. See the [offline direct-consumption example](https://github.com/lychee-tools/lychee/blob/main/examples/basic/direct.ts) for creating the scope, awaiting operations, and releasing the client before the scope.

## Operation

The single read operation `now({})` accepts a closed, empty object, samples the clock once per call, and returns a `Promise<ClockSnapshot>`. Invalid operation input rejects that Promise. Jobs can call `await clients.clock.now({})`; with the same registration name, conversation scripts can call `await clock.now({})` in [`run_code`](https://github.com/lychee-tools/lychee/blob/main/packages/runner/CONVERSATION.md#javascript-json-query-tool).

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
