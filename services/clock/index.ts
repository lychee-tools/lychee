import { createService, type AuditCallback } from "@lychee-tools/contract";
import { Check } from "typebox/value";

export interface ClockServiceOptions {
  timeZone: string;
}

export interface ClockSnapshot {
  utc: string;
  timeZone: string;
  utcOffset: string;
  localDate: string;
  localTime: string;
  weekday: string;
}

export interface ClockClient {
  now(request: object): Promise<ClockSnapshot>;
}

const date = "(?:[0-9]{4}|[+-][0-9]{6})-[0-9]{2}-[0-9]{2}";
const time = "[0-9]{2}:[0-9]{2}:[0-9]{2}";
const inputSchema = { type: "object", properties: {}, additionalProperties: false } as const;
const outputSchema = { type: "object", required: ["utc", "timeZone", "utcOffset", "localDate", "localTime", "weekday"], properties: {
  utc: { type: "string", pattern: `^${date}T${time}\\.[0-9]{3}Z$` },
  timeZone: { type: "string", minLength: 1 },
  utcOffset: { type: "string", pattern: "^[+-][0-9]{2}:[0-9]{2}(?::[0-9]{2})?$" },
  localDate: { type: "string", pattern: `^${date}$` },
  localTime: { type: "string", pattern: `^${time}$` },
  weekday: { type: "string", pattern: "^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)$" },
}, additionalProperties: false } as const;

function localFormatter(timeZone: unknown) {
  // Intl also accepts bare numeric offsets. Only named zones are configuration here.
  const error = "Clock service configuration: timeZone must be a valid IANA time zone.";
  if (typeof timeZone !== "string" || /^[+-]/.test(timeZone)) throw new RangeError(error);
  const options = { timeZone, numberingSystem: "latn" };
  let calendar: Intl.DateTimeFormat;
  try {
    calendar = new Intl.DateTimeFormat("en-US", {
      ...options, calendar: "gregory", era: "short", year: "numeric", month: "2-digit", day: "2-digit", weekday: "long",
    });
  } catch (cause) {
    if (cause instanceof RangeError) throw new RangeError(error, { cause });
    throw cause;
  }
  const clock = new Intl.DateTimeFormat("en-US", {
    ...options, hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit", timeZoneName: "longOffset",
  });
  return (instant: Date) => {
    const { year, era, month, day, weekday } = parts(calendar, instant);
    const { hour, minute, second, timeZoneName } = parts(clock, instant);
    const isoYear = era === "BC" ? 1 - Number(year) : Number(year);
    const fullYear = isoYear >= 0 && isoYear <= 9999
      ? String(isoYear).padStart(4, "0")
      : (isoYear < 0 ? "-" : "+") + String(Math.abs(isoYear)).padStart(6, "0");
    return {
      timeZone,
      utcOffset: timeZoneName.slice("GMT".length) || "+00:00",
      localDate: `${fullYear}-${month}-${day}`,
      localTime: `${hour}:${minute}:${second}`,
      weekday,
    };
  };
}

function parts(formatter: Intl.DateTimeFormat, instant: Date) {
  return Object.fromEntries(formatter.formatToParts(instant).map(({ type, value }) => [type, value]));
}

const guidance = "The time zone is the host-configured reference zone, not the user's location. " +
  "Call now before resolving relative dates such as today, yesterday, or next week, and refresh after long waits or approvals. " +
  "There are no network, file, or write effects.";

export function createClockService(options: ClockServiceOptions) {
  const local = localFormatter(options?.timeZone);
  return createService({
    description: "Read the current time. " + guidance,
    audits: {},
    operations: {
      now: { description: "Return a fresh clock snapshot. " + guidance, kind: "read" as const, inputSchema, outputSchema },
    },
    async clientFactory(audit: AuditCallback<never>): Promise<ClockClient> {
      void audit;
      return {
        async now(request) {
          if (!Check(inputSchema, request) || ![null, Object.prototype].includes(Object.getPrototypeOf(request))
            || Object.getOwnPropertySymbols(request).length !== 0) {
            throw new TypeError("Clock now expects an empty request object.");
          }
          const instant = new Date();
          return { utc: instant.toISOString(), ...local(instant) };
        },
      };
    },
  });
}
