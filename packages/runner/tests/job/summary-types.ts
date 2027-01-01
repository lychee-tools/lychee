/** Compile-only contracts: exact definition keys, results, narrow reads and function-property variance. */
import { createJobRunner, rebuildJobResults, type Job, type JobRunResult, type JobSummary, type ServiceDefinitions, type JobRunSummary } from "../../index.ts";
import type { AuditEntry, SummarizeAudit, Service, JsonValue } from "@lychee-tools/contract";
import { createLlmService } from "../fixtures/llm.ts";
import { summarizeLlmAudit, summarizeStorageAudit } from "../fixtures/usage.ts";
import { createStorageService } from "../fixtures/storage.ts";
import { createLedgerService, ledgerAudits, type LedgerClient } from "../fixtures/ledger.ts";
import { createGmailService } from "../fixtures/gmail.ts";
import { createReceiptsReadService } from "../fixtures/receipts.ts";
import { createMessageBus, createMessageBufferService } from "../fixtures/messages.ts";
// @ts-expect-error a Job summary root cannot be null
 type NullRoot = JobRunResult<null>;
// @ts-expect-error a Job summary root cannot be a number
 type NumberRoot = JobRunResult<number>;
// @ts-expect-error a Job summary root cannot be an array
 type ArrayRoot = JobRunResult<JsonValue[]>;
// @ts-expect-error latestResult cannot acquire an array summary root
 type ArrayJobSummary = JobSummary<[]>;
declare const genericResult: JobRunResult;
// @ts-expect-error the default root is not arbitrary JSON
 genericResult.summary = 3;
const values: JobRunSummary = { nullable: null, number: 3, array: [null, -0, false], "line\n\u0000😀": { constructor: "business" } };
declare const precise: JobRunResult<{ nullable: null; number: number; array: JsonValue[]; optional?: { type: "exact" } }>;
precise.summary.nullable satisfies null;
precise.summary.number satisfies number;
precise.summary.array satisfies JsonValue[];
precise.summary.optional?.type satisfies "exact" | undefined;
// @ts-expect-error optional summary keys are not silently required
void precise.summary.optional.type;
const scalarStatistic: SummarizeAudit<null | number | JsonValue[]> = async () => [null, 3];
void [values, scalarStatistic];
void (null as unknown as NullRoot | NumberRoot | ArrayRoot | ArrayJobSummary);
type Project = { totals: { count: number }; sources: string[] };
const summarize: SummarizeAudit<Project> = async records => {
  let count = 0;
  for await (const fact of records) {
    const event: string = fact.event; void event;
    // @ts-expect-error facts have no run identity
    void fact.runId;
    // @ts-expect-error narrow fact is readonly
    fact.event = "mutated";
    // @ts-expect-error unknown payload cannot be interpreted without validation
    void fact.payload.count;
    count++;
  }
  return { totals: { count }, sources: [] };
};
const services = {
  custom: { description: "Synthetic scoped test service.", audits: {}, clientFactory: async () => ({ async read(input: { key: string }) { return input.key.length; }, async [Symbol.asyncDispose]() {} }), summarizeAudit: summarize },
  llm: createLlmService(), storage: createStorageService("/private/synthetic.yaml"), ledger: createLedgerService(),
  gmail: createGmailService("fixture@example.test"), receipts: createReceiptsReadService("/private/synthetic"),
  messages: createMessageBufferService(createMessageBus({ messageTypes: ["changed", "requested"], handler() {} })),
  nullable: { description: "Synthetic scoped test service.", audits: {}, clientFactory: async () => ({ async [Symbol.asyncDispose]() {} }), summarizeAudit: async () => null },
} satisfies ServiceDefinitions;
const typedLedger: Service<LedgerClient, typeof ledgerAudits> = services.ledger;
typedLedger.audits["ledger.request"].payloadSchema.properties.callId.type satisfies "string";
// @ts-expect-error an audited Service cannot be treated as silent
const silentLedger: Service<LedgerClient> = typedLedger;
void silentLedger;
const runner = createJobRunner({ recordDirectory: "/private/synthetic", services });
type Summary = { custom: Project; llm: Awaited<ReturnType<typeof summarizeLlmAudit>>; storage: Awaited<ReturnType<typeof summarizeStorageAudit>>; nullable: null };
async function verify() {
  const result: JobRunResult<Summary> = await runner.run({ jobId: "generic", async execute(clients) {
    const value: number = await clients.custom.read({ key: "valid" }); void value;
    await clients.messages.add("changed");
    // @ts-expect-error message union remains exact
    await clients.messages.add("unknown");
    // @ts-expect-error exact client request type
    await clients.custom.read({ key: 1 });
    // @ts-expect-error concrete client methods retained
    await clients.custom.search({});
  } });
  const latest: JobRunResult<Summary> | null = await runner.getRunResult(result.runId);
  const rows: JobRunResult<Summary>[] = await runner.listRunResults();
  const jobs: JobSummary<Summary>[] = await runner.listJobs(); void [latest, rows, jobs];
  void result.summary.custom.totals.count;
  // @ts-expect-error no statistics on Ledger
  void result.summary.ledger;
  // @ts-expect-error no statistics on Messages
  void result.summary.messages;
  // @ts-expect-error no flat legacy usage
  void result.summary.tokenUsage;
}
void verify;
const optionalDefinitions: { custom?: typeof services.custom; ledger?: ReturnType<typeof createLedgerService> } = {};
const optionalRunner = createJobRunner({ recordDirectory: "/private/synthetic", services: optionalDefinitions });
async function optional() {
  const result = await optionalRunner.run({ jobId: "optional", async execute(clients) {
    // @ts-expect-error optional Client stays optional
    await clients.custom.read({ key: "unchecked" });
    if (clients.custom) (await clients.custom.read({ key: "checked" })) satisfies number;
  } });
  result.summary.custom?.totals.count satisfies number | undefined;
  // @ts-expect-error optional registration does not produce a required statistic
  void result.summary.custom.totals.count;
  // @ts-expect-error no statistics on optional Ledger
  void result.summary.ledger;
}
void optional;
declare const enabled: boolean;
const spreadRunner = createJobRunner({ recordDirectory: "/private/synthetic", services: {
  ledger: services.ledger, ...(enabled && { custom: services.custom }),
} });
async function spread() {
  const result = await spreadRunner.run({ jobId: "conditional", async execute(clients) {
    // @ts-expect-error a conditional registration can be absent
    await clients.custom.read({ key: "unchecked" });
    if (clients.custom) (await clients.custom.read({ key: "checked" })) satisfies number;
    // @ts-expect-error the conditional Client method retains its argument type
    await clients.custom?.read({ key: 1 });
  } });
  result.summary.custom?.totals.count satisfies number | undefined;
  // @ts-expect-error the conditional statistic can be absent
  void result.summary.custom.totals.count;
  // @ts-expect-error a registered service without a statistic does not add a key
  void result.summary.ledger;
}
void spread;
const extra: Job<{ extra: { asyncMethod(): Promise<void>; [Symbol.asyncDispose](): Promise<void> } }> = { jobId: "needs-extra", async execute() {} };
// @ts-expect-error Job function property is contravariant
runner.run(extra);
const receiver = async function(this: { count: number }, records: AsyncIterable<AuditEntry>) { void records; return this.count; };
// @ts-expect-error statistics receive undefined, never a service receiver
createJobRunner({ recordDirectory: "/private/synthetic", services: { bad: { description: "Synthetic scoped test service.", audits: {}, clientFactory: services.custom.clientFactory, summarizeAudit: receiver } } });
// @ts-expect-error statistics must return real Promise of JSON
createJobRunner({ recordDirectory: "/private/synthetic", services: { bad: { description: "Synthetic scoped test service.", audits: {}, clientFactory: services.custom.clientFactory, summarizeAudit: async () => ({ callback() {} }) } } });
// @ts-expect-error bigint is not JSON
createJobRunner({ recordDirectory: "/private/synthetic", services: { bad: { description: "Synthetic scoped test service.", audits: {}, clientFactory: services.custom.clientFactory, summarizeAudit: async () => 1n } } });
rebuildJobResults({ recordDirectory: "/private/synthetic", services });
// @ts-expect-error a standalone source must declare its events even without a reducer
rebuildJobResults({ recordDirectory: "/private/synthetic", services: { retired: {} } });
rebuildJobResults({ recordDirectory: "/private/synthetic", services: { llm: { audits: services.llm.audits, summarizeAudit: summarizeLlmAudit }, storage: { audits: services.storage.audits, summarizeAudit: summarizeStorageAudit }, retired: { audits: {} } } });
rebuildJobResults({ recordDirectory: "/private/synthetic", services: {
  retired: { audits: {}, description: "Synthetic scoped test service.", metadata: new Proxy({}, {}), get clientFactory(): unknown { throw new Error("unread"); } },
  opaque: { audits: {}, metadata: 3 },
  counted: { audits: {}, description: "Synthetic scoped test service.", clientFactory: 42, async summarizeAudit(records: AsyncIterable<AuditEntry>) { for await (const fact of records) fact.event satisfies string; return 0; } },
} });
// @ts-expect-error maintenance ignores clientFactory but still type-checks present statistics
rebuildJobResults({ recordDirectory: "/private/synthetic", services: { malformed: { description: "Synthetic scoped test service.", audits: {}, clientFactory: 42, summarizeAudit: 3 } } });
// @ts-expect-error maintenance statistics cannot require a receiver even beside arbitrary metadata
rebuildJobResults({ recordDirectory: "/private/synthetic", services: { malformed: { description: "Synthetic scoped test service.", audits: {}, clientFactory: 42, summarizeAudit: receiver } } });
