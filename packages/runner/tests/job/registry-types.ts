/** Compile-only public contracts, with no business Service or fixture imports. */
import { createJobRunner, type ClientsOf, type Job, type JobRecord, type JobRunSummary, type ServiceDefinitions, type SummaryOf } from "../../index.ts";
import { event, number, payload as auditPayload, text } from "../fixtures/audit-events.ts";
import type { AuditCallback, AuditEntryOf, JsonValue } from "@lychee-tools/contract";

const counterAudits = {
  "counter.read": event("Read a count.", auditPayload({ count: number }, ["count"])),
  "counter.reset": event("Reset a count.", auditPayload({ previous: number }, ["previous"])),
};
type CounterEntry = AuditEntryOf<typeof counterAudits>;
const counter = { description: "Synthetic scoped test service.", audits: counterAudits,
  async clientFactory(audit: AuditCallback<CounterEntry>) {
    return { async read() { await audit({ event: "counter.read", payload: { count: 1 } }); return 1; }, async [Symbol.asyncDispose]() {} };
  },
  async summarizeAudit(entries: AsyncIterable<CounterEntry>) {
    let reads = 0;
    for await (const entry of entries) if (entry.event === "counter.read") reads++;
    return { reads };
  },
};
const services = {
  counter,
  other: { description: "Synthetic scoped test service.", audits: { "counter.read": event("Recorded a text value.", auditPayload({ text }, ["text"])) }, async clientFactory(audit: AuditCallback<{ event: "counter.read"; payload: { text: string } }>) {
    void audit;
    return { async [Symbol.asyncDispose]() {} };
  } },
} satisfies ServiceDefinitions;
const job = { jobId: "counter", async execute({ counter }, logger) {
  await logger.info("counter-read", { count: await counter.read() });
} } satisfies Job<Pick<ClientsOf<typeof services>, "counter">>;

async function check(recordDirectory: string, runId: string, signal: AbortSignal, open: ServiceDefinitions,
  optional: { counter?: typeof counter }) {
  const runner = createJobRunner({ recordDirectory, services });
  (await runner.run(job)).summary.counter.reads satisfies number;
  (await runner.listJobs())[0].latestResult?.summary.counter.reads satisfies number | undefined;
  (await runner.listRunResults())[0].summary.counter.reads satisfies number;
  (await runner.getRunResult(runId))?.summary.counter.reads satisfies number | undefined;
  for await (const row of runner.subscribeRecords({ runId, signal })) {
    if (row.type !== "service.audit" || row.service !== "counter") continue;
    if (row.event === "counter.read") {
      row.payload.count satisfies number;
      // @ts-expect-error narrowing the Service filters other sources even when names overlap
      void row.payload.text;
    } else row.payload.previous satisfies number;
  }
  const invalid: JobRecord<typeof services> = {
    runId, sequence: 2, at: "2026-01-01T00:00:00Z", type: "service.audit", service: "counter", event: "counter.read",
    // @ts-expect-error a counter.read fact must carry a numeric count
    payload: { count: "wrong" },
  };
  void invalid;
  const programmatic = { description: "Synthetic silent Service.", async clientFactory() { return {}; } };
  // @ts-expect-error registration requires an audit declaration even for silent Services
  createJobRunner({ recordDirectory, services: { programmatic } });
  // @ts-expect-error undefined is not an audit declaration
  createJobRunner({ recordDirectory, services: { programmatic: { ...programmatic, audits: undefined } } });
  const absent = createJobRunner({ recordDirectory, services: {} });
  // @ts-expect-error an empty runner cannot run a counter Job
  void absent.run(job);
  const conditional = createJobRunner({ recordDirectory, services: optional });
  // @ts-expect-error an optional counter is not enough for this Job
  void conditional.run(job);
  (await conditional.getRunResult(runId))?.summary.counter?.reads satisfies number | undefined;
  for await (const row of conditional.subscribeRecords({ runId, signal })) {
    if (row.type === "service.audit" && row.service === "counter" && row.event === "counter.read") row.payload.count satisfies number;
  }
  for (const reader of [absent, createJobRunner({ recordDirectory, services: open })]) {
    (await reader.getRunResult(runId))?.summary satisfies JobRunSummary | undefined;
    (await reader.listRunResults())[0].summary["unknown-service"] satisfies JsonValue;
    (await reader.listJobs())[0].latestResult?.summary["unknown-service"] satisfies JsonValue | undefined;
    for await (const row of reader.subscribeRecords({ runId, signal })) {
      row satisfies JobRecord;
      if (row.type === "service.audit") row.payload satisfies JsonValue | undefined;
    }
  }
}
async function checkDynamic(recordDirectory: string, runId: string, signal: AbortSignal,
  servicesByName: Record<string, typeof counter>) {
  const runner = createJobRunner({ recordDirectory, services: servicesByName });
  const records = runner.subscribeRecords({ runId, signal });
  type Subscribed = typeof records extends AsyncIterable<infer Row> ? Row : never;
  const envelope = { runId, sequence: 2, at: "2026-01-01T00:00:00Z", type: "service.audit", service: "dynamic-name" } as const;
  const valid: Subscribed = { ...envelope, event: "counter.read", payload: { count: 1 } };
  // @ts-expect-error a dynamic name does not erase the known Service's event names
  const badEvent: Subscribed = { ...envelope, event: "wrong.event", payload: { count: 1 } };
  // @ts-expect-error a dynamic name does not permit the wrong payload
  const badPayload: Subscribed = { ...valid, payload: { count: "wrong" } };
  for await (const row of records) {
    if (row.type === "service.audit" && row.service === "dynamic-name" && row.event === "counter.read") row.payload.count satisfies number;
  }
  const summary: SummaryOf<typeof servicesByName> = { "dynamic-name": { reads: 4 } };
  summary["dynamic-name"].reads satisfies number;
  const result = await runner.getRunResult(runId);
  result?.summary["dynamic-name"].reads satisfies number | undefined;
  // @ts-expect-error the known reducer does not publish this field
  void result?.summary["dynamic-name"].writes;
  (await runner.listRunResults())[0].summary["dynamic-name"].reads satisfies number;
  (await runner.listJobs())[0].latestResult?.summary["dynamic-name"].reads satisfies number | undefined;
  void [badEvent, badPayload];
}
void [check, checkDynamic];
