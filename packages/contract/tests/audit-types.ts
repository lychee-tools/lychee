import { createService, type Audit, type AuditCallback, type AuditEntryOf, type AuditEvents, type Service, type ServiceDefinition } from "@lychee-tools/contract";

const audits = {
  "meter.read": {
    description: "A byte count was observed.",
    payloadSchema: { type: "object", properties: { bytes: { type: "integer" }, cached: { type: "boolean" } }, required: ["bytes"] },
  },
  "meter.closed": { description: "The meter was closed." },
} as const satisfies AuditEvents;
type MeterEntry = AuditEntryOf<typeof audits>;
interface MeterClient extends AsyncDisposable { read(request: object): Promise<number> }

const service = createService({
  description: "A scoped meter.",
  audits,
  async clientFactory(audit: Audit<MeterEntry>): Promise<MeterClient> {
    const emit: AuditCallback<MeterEntry> = audit;
    // @ts-expect-error a plain callback lacks the signal
    const missingSignal: Audit<MeterEntry> = () => Promise.resolve();
    // @ts-expect-error the issued function does not take a receiver
    void audit.call({}, { event: "meter.closed" });
    void missingSignal;
    return {
      async read() {
        await emit({ event: "meter.read", payload: { bytes: 5 } });
        await audit({ event: "meter.read", payload: { bytes: 5, cached: true } });
        // @ts-expect-error unknown audit event
        await audit({ event: "meter.wrote" });
        // @ts-expect-error a declared payload is required
        await audit({ event: "meter.read" });
        // @ts-expect-error bytes is required even when cached is supplied
        await audit({ event: "meter.read", payload: { cached: true } });
        // @ts-expect-error bytes is a number
        await audit({ event: "meter.read", payload: { bytes: "5" } });
        return 5;
      },
      async [Symbol.asyncDispose]() {
        await audit({ event: "meter.closed" });
        // @ts-expect-error omitting payloadSchema means no payload, not an empty object
        await audit({ event: "meter.closed", payload: {} });
      },
    };
  },
  async summarizeAudit(entries) {
    let bytes = 0;
    for await (const entry of entries) {
      entry satisfies MeterEntry;
      if (entry.event === "meter.read") {
        bytes += entry.payload.bytes;
        entry.payload.cached satisfies boolean | undefined;
        // @ts-expect-error no such projected field
        void entry.payload.count;
      } else {
        entry.event satisfies "meter.closed";
        entry.payload satisfies undefined;
      }
    }
    return { bytes };
  },
  operations: {
    read: { description: "Read the meter.", kind: "read", inputSchema: { type: "object" }, outputSchema: { type: "integer" } } as const,
  },
});
service.audits["meter.read"].payloadSchema.required satisfies readonly ["bytes"];
service.operations.read.outputSchema.type satisfies "integer";
const typed: Service<{ read(request: object): Promise<number> }, typeof audits> = service;
typed.audits["meter.read"].payloadSchema.required satisfies readonly ["bytes"];
createService<object, typeof audits>({
  description: "An explicitly typed Service.",
  audits,
  async clientFactory(audit) {
    await audit({ event: "meter.closed" });
    // @ts-expect-error explicit type arguments do not erase the declared payload
    await audit({ event: "meter.read" });
    return {};
  },
});
const exactDefinition: ServiceDefinition<object, typeof audits> = {
  description: "A definition with the same audit declaration.",
  audits,
  async clientFactory(audit) {
    await audit({ event: "meter.read", payload: { bytes: 1 } });
    // @ts-expect-error a Service factory cannot emit an undeclared event
    await audit({ event: "meter.wrote" });
    return {};
  },
  async summarizeAudit(entries) {
    for await (const entry of entries) if (entry.event === "meter.read") entry.payload.bytes satisfies number;
    return null;
  },
};
createService(exactDefinition);

const silent = createService({
  description: "A service with no audit events.",
  audits: {},
  async clientFactory(audit) {
    audit satisfies Audit<never>;
    audit.signal satisfies AbortSignal;
    // @ts-expect-error an empty declaration permits no emissions
    await audit({ event: "unexpected" });
    return {};
  },
  async summarizeAudit(entries) { entries satisfies AsyncIterable<never>; return null; },
});

const inline = createService({
  description: "A service with a union of object payloads and no summary.",
  audits: {
    response: { description: "A call ended.", payloadSchema: { anyOf: [
      { type: "object", properties: { status: { const: "completed" } }, required: ["status"] },
      { type: "object", properties: { status: { const: "failed" }, code: { type: "string" } }, required: ["status", "code"] },
    ] } },
  },
  async clientFactory(audit) {
    await audit({ event: "response", payload: { status: "completed" } });
    // @ts-expect-error a failed response needs a code
    await audit({ event: "response", payload: { status: "failed" } });
    return {};
  },
});
inline.audits.response.payloadSchema.anyOf[0].properties.status.const satisfies "completed";

const inferred = createService({
  description: "Both callbacks are inferred from the same declaration.",
  audits,
  async clientFactory(audit) {
    return { async read() {
      await audit({ event: "meter.read", payload: { bytes: 1 } });
      // @ts-expect-error not a declared event
      await audit({ event: "meter.wrote" });
      return 1;
    } };
  },
  async summarizeAudit(entries) {
    let reads = 0;
    for await (const entry of entries) {
      if (entry.event === "meter.read") reads += entry.payload.bytes;
      // @ts-expect-error the other variant has no payload
      else void entry.payload.bytes;
    }
    return { reads };
  },
});
type InferredEntry = Parameters<NonNullable<typeof inferred.summarizeAudit>>[0] extends AsyncIterable<infer E> ? E : never;
function sameEntries(produced: InferredEntry, declared: MeterEntry) {
  produced satisfies MeterEntry;
  declared satisfies InferredEntry;
}
void inferred; void sameEntries;

createService({
  description: "A service whose one payload may be an empty object.",
  audits: { ready: { description: "Ready.", payloadSchema: { type: "object", additionalProperties: false } } },
  async clientFactory(audit) {
    await audit({ event: "ready", payload: {} });
    // @ts-expect-error an empty object payload is distinct from no payload
    await audit({ event: "ready" });
    return {};
  },
});

const programmatic = { description: "A test service", async clientFactory() { return {}; } };
const managed = createService({ ...programmatic, audits: {} });
const { audits: _discarded, ...managedWithoutAudits } = managed;
void _discarded;
// @ts-expect-error a definition must supply an audit declaration
createService(programmatic);
// @ts-expect-error the public Service type also requires an audit declaration
const missing: Service<object> = managedWithoutAudits;
// @ts-expect-error undefined is not an audit declaration
createService({ ...programmatic, audits: undefined });
// @ts-expect-error the public Service type also rejects undefined
const absent: Service<object> = { ...managed, audits: undefined };
// @ts-expect-error a nonempty declaration cannot be erased by the default Service type
const erased: ServiceDefinition<object> = { ...programmatic, audits };
const fromTypedDefinition: ServiceDefinition<object> = {
  ...programmatic, audits: {},
  async clientFactory(audit) {
    // @ts-expect-error a typed silent Service cannot emit an event
    await audit({ event: "unexpected" });
    return {};
  },
};
createService(fromTypedDefinition);
void [missing, absent, erased];
createService({ ...programmatic,
  // @ts-expect-error event entries need a description
  audits: { ready: { payloadSchema: { type: "object" } } },
});
createService({ ...programmatic,
  // @ts-expect-error schema must be an object document
  audits: { ready: { description: "Ready", payloadSchema: true } },
});
createService({ ...programmatic, audits: {
  // @ts-expect-error a payload cannot be an array
  ready: { description: "Ready", payloadSchema: { type: "array", items: { type: "string" } } },
} });
createService({ ...programmatic, audits: {
  // @ts-expect-error all branches must project to objects, not just one
  ready: { description: "Ready", payloadSchema: { anyOf: [{ type: "object" }, { type: "null" }] } },
} });
const symbol = Symbol();
createService({ ...programmatic, audits: {
  // @ts-expect-error event keys are strings
  [symbol]: { description: "Ready" },
} });
const widened: AuditEvents = audits;
// @ts-expect-error a widened index signature cannot act as a checked Service declaration
const open: ServiceDefinition<object, AuditEvents> = { ...programmatic, audits: widened };
const optional: { ready?: { description: string } } = {};
// @ts-expect-error the map cannot promise a callback event whose declaration may be missing
createService({ ...programmatic, audits: optional });
void open;
createService({ ...programmatic,
  // @ts-expect-error preserve literal names and schemas rather than widening to AuditEvents
  audits: widened,
});
createService({ ...programmatic, audits, operations: {
  // @ts-expect-error declaring audit events does not allow an unknown operation
  read: service.operations.read,
} });
createService<object>({ ...programmatic,
  // @ts-expect-error explicit partial type arguments cannot skip declaration inference
  audits,
});
createService({ ...programmatic, audits,
  // @ts-expect-error a factory cannot emit an undeclared event
  async clientFactory(audit: Audit<{ event: "meter.wrote" }>) { void audit; return {}; },
});
createService({ ...programmatic, audits,
  // @ts-expect-error a reducer must accept the full declared stream
  async summarizeAudit(entries: AsyncIterable<Extract<MeterEntry, { event: "meter.read" }>>) { void entries; return 0; },
});

void silent;
