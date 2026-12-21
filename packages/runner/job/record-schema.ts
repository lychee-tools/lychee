/** Closed Job envelopes. Native audits and stream relations are checked separately. */
import type { SchemaValue } from "@lychee-tools/contract";
import { compileSchema } from "../compile-schema.ts";
import type { ServiceDefinitions } from "../types.ts";
import { timestamp } from "../value.ts";
import { jobIdSchema, jobCompletedFields, jobFailedFields } from "./result-schema.ts";
import { freezeSchema, lifecycle, logFields, recordEntry, recordSequence, serviceAuditEntry,
  schemaOptions, type SchemaProperties, type WithServiceAudits } from "../schema.ts";

function jobEntry<const Kind extends string, const Fields extends SchemaProperties, const R extends readonly (keyof Fields & string)[]>(
  kind: Kind, fields: Fields, required: R,
) { return recordEntry("runId", kind, recordSequence, fields, required); }

const jobAuditEnvelope = serviceAuditEntry("runId");
const jobCoreSchemas = [
  jobEntry("job.start", { ...lifecycle, jobId: jobIdSchema }, ["jobId"]),
  jobEntry("job.end", { ...lifecycle, ...jobCompletedFields }, ["status"]),
  jobEntry("job.end", { ...lifecycle, ...jobFailedFields }, ["status", "errorCode", "errorMessage"]),
  jobEntry("job.log", logFields, ["level", "event"]),
  jobEntry("runner.log", logFields, ["level", "event"]),
] as const;

export const jobRecordEnvelopeSchema = freezeSchema({ anyOf: [...jobCoreSchemas, jobAuditEnvelope], ...schemaOptions } as const);
export type JobRecord<TServices extends ServiceDefinitions = ServiceDefinitions> =
  WithServiceAudits<SchemaValue<typeof jobRecordEnvelopeSchema>, TServices>;

const validator = compileSchema(jobRecordEnvelopeSchema);
export function checkCapturedJobRecordEnvelope(value: unknown): value is JobRecord {
  return validator.Check(value) && timestamp(value.at);
}
