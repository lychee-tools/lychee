---
"@lychee-tools/service-clock": minor
---

Breaking: Clock is a managed Service declaration and `ClockClient.now({})` now returns a `Promise<ClockSnapshot>`. Await every call and handle invalid requests as Promise rejections. Continue to pass the declaration to a compatible Runner; for standalone use, replace `service.createClient(audit)` with `await using scope = createAuditScope({ record })` before `await using clock = await createClient({ service, scope, source: "clock" })`, importing both helpers from `@lychee-tools/contract`. Clock still emits no Service audits and requires an explicit IANA time zone.
