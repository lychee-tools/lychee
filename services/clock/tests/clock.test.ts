import assert from "node:assert/strict";
import test from "node:test";
import { createAuditScope, createClient } from "@lychee-tools/contract";
import { Compile } from "typebox/compile";
import { createClockService } from "@lychee-tools/service-clock";

const noAudit = async () => assert.fail("Clock Service must not emit audit records");

test("now is fresh and the local date changes at local midnight, not at the UTC date boundary", async t => {
  const beforeUtcMidnight = "2026-07-01T23:59:59.999Z";
  const utcMidnight = "2026-07-02T00:00:00.000Z";
  const before = "2026-07-02T06:59:59.999Z";
  const midnight = "2026-07-02T07:00:00.000Z";
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(beforeUtcMidnight) });
  const service = createClockService({ timeZone: "America/Los_Angeles" });
  assert.deepEqual(service.audits, {});
  assert.equal(service.summarizeAudit, undefined);
  await using scope = createAuditScope({ record: noAudit });
  await using client = await createClient({ service, scope, source: "clock" });
  const output = Compile(service.operations.now.outputSchema);

  const atUtcBoundary = [await client.now({})];
  t.mock.timers.setTime(Date.parse(utcMidnight));
  atUtcBoundary.push(await client.now({}));
  assert.deepEqual(atUtcBoundary.map(({ utc, localDate, localTime }) => [utc, localDate, localTime]), [
    [beforeUtcMidnight, "2026-07-01", "16:59:59"],
    [utcMidnight, "2026-07-01", "17:00:00"],
  ]);
  t.mock.timers.setTime(Date.parse(before));
  const first = await client.now({});
  t.mock.timers.setTime(Date.parse(midnight));
  const second = await client.now({});
  assert.deepEqual(first, {
    utc: before, timeZone: "America/Los_Angeles", utcOffset: "-07:00",
    localDate: "2026-07-01", localTime: "23:59:59", weekday: "Wednesday",
  });
  assert.deepEqual(second, {
    utc: midnight, timeZone: "America/Los_Angeles", utcOffset: "-07:00",
    localDate: "2026-07-02", localTime: "00:00:00", weekday: "Thursday",
  });
  assert.ok([...atUtcBoundary, first, second].every(value => output.Check(value)));
});

test("the offset follows winter time in Los Angeles", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-01-02T07:59:59.000Z") });
  const service = createClockService({ timeZone: "America/Los_Angeles" });
  await using scope = createAuditScope({ record: noAudit });
  await using client = await createClient({ service, scope, source: "clock" });
  const result = await client.now({});
  assert.deepEqual(result, {
    utc: "2026-01-02T07:59:59.000Z", timeZone: "America/Los_Angeles", utcOffset: "-08:00",
    localDate: "2026-01-01", localTime: "23:59:59", weekday: "Thursday",
  });
  assert.ok(Compile(service.operations.now.outputSchema).Check(result));
});

test("an explicit UTC zone returns a complete snapshot with a zero offset", async t => {
  const utc = "2026-07-02T07:00:00.000Z";
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(utc) });
  const service = createClockService({ timeZone: "UTC" });
  await using scope = createAuditScope({ record: noAudit });
  await using client = await createClient({ service, scope, source: "clock" });
  const result = await client.now({});
  assert.deepEqual(result, {
    utc, timeZone: "UTC", utcOffset: "+00:00", localDate: "2026-07-02", localTime: "07:00:00", weekday: "Thursday",
  });
  const output = Compile(service.operations.now.outputSchema);
  assert.ok(output.Check(result));
  for (const field of Object.keys(result)) assert.equal(output.Check({ ...result, [field]: null }), false);
});

test("missing or invalid zones fail at construction", () => {
  const configurationError = { name: "RangeError", message: /configuration.*IANA/ };
  for (const args of [[], [{}], [{ timeZone: null }], [{ timeZone: 0 }]]) {
    assert.throws(() => Reflect.apply(createClockService, undefined, args), configurationError);
  }
  for (const timeZone of ["Invalid/Zone", "", "+08:00", "-0800"]) {
    assert.throws(() => createClockService({ timeZone }), configurationError);
  }
});

test("now requires an empty object, not request-supplied configuration", async () => {
  const service = createClockService({ timeZone: "UTC" });
  await using scope = createAuditScope({ record: noAudit });
  await using client = await createClient({ service, scope, source: "clock" });
  const input = Compile(service.operations.now.inputSchema);
  const invalidRequest = { name: "TypeError", message: "Clock now expects an empty request object." };
  assert.ok(input.Check({}));
  for (const bad of [{ timeZone: "UTC" }, [], null, undefined]) {
    assert.equal(input.Check(bad), false);
    await assert.rejects(Reflect.apply(client.now, client, [bad]), invalidRequest);
  }
  for (const bad of [new Date(), { [Symbol()]: 1 }]) {
    await assert.rejects(client.now(bad), invalidRequest);
  }
  assert.ok(scope.active);
  assert.ok(Compile(service.operations.now.outputSchema).Check(await client.now({})));
});

test("the local date retains the full year", async t => {
  const service = createClockService({ timeZone: "UTC" });
  await using scope = createAuditScope({ record: noAudit });
  await using client = await createClient({ service, scope, source: "clock" });
  const output = Compile(service.operations.now.outputSchema);
  for (const localDate of ["0000-01-01", "0007-01-02", "+010000-01-03", "-000001-01-04"]) {
    const utc = `${localDate}T00:00:00.000Z`;
    // Date-valued now accepts pre-epoch instants; setTime requires a nonnegative timestamp.
    t.mock.timers.enable({ apis: ["Date"], now: new Date(utc) });
    const result = await client.now({});
    t.mock.timers.reset();
    assert.equal(result.utc, utc);
    assert.equal(result.timeZone, "UTC");
    assert.equal(result.utcOffset, "+00:00");
    assert.equal(result.localDate, localDate);
    assert.equal(result.localTime, "00:00:00");
    assert.ok(output.Check(result));
  }
});

test("offsets preserve non-hour differences, including historical seconds", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("1900-01-01T00:00:00.000Z") });
  const service = createClockService({ timeZone: "Asia/Kathmandu" });
  await using scope = createAuditScope({ record: noAudit });
  await using client = await createClient({ service, scope, source: "clock" });
  const output = Compile(service.operations.now.outputSchema);
  const historical = await client.now({});
  assert.equal(historical.utcOffset, "+05:41:16");
  assert.equal(historical.localTime, "05:41:16");
  assert.ok(output.Check(historical));

  t.mock.timers.setTime(Date.parse("2026-07-01T19:00:00.000Z"));
  const modern = await client.now({});
  assert.equal(modern.utcOffset, "+05:45");
  assert.equal(modern.localDate, "2026-07-02");
  assert.equal(modern.localTime, "00:45:00");
  assert.ok(output.Check(modern));
});
