/** Closed Job envelopes. Native audits and stream relations are checked separately. */
import { Type, type Static, type TProperties } from "typebox";
import { Compile } from "typebox/compile";
import type { ServiceDefinitions } from "../types.ts";
import { timestamp } from "../value.ts";
import { jobIdSchema, jobCompletedFields, jobFailedFields } from "./result-schema.ts";
import { freezeSchema, lifecycle, logFields, recordEntry, serviceAuditEntry,
  schemaOptions, type WithServiceAudits } from "../schema.ts";

function jobEntry<const Kind extends string, Fields extends TProperties>(kind: Kind, fields: Fields) {
  return recordEntry("runId", kind, fields);
}

const jobAuditEnvelope = serviceAuditEntry("runId");
const jobCoreSchemas = [
  jobEntry("job.start", { ...lifecycle, jobId: jobIdSchema }),
  jobEntry("job.end", { ...lifecycle, ...jobCompletedFields }),
  jobEntry("job.end", { ...lifecycle, ...jobFailedFields }),
  jobEntry("job.log", logFields),
  jobEntry("runner.log", logFields),
] as const;

export const jobRecordEnvelopeSchema = freezeSchema(Type.Union([...jobCoreSchemas, jobAuditEnvelope], schemaOptions));
export type JobRecord<TServices extends ServiceDefinitions = ServiceDefinitions> =
  WithServiceAudits<Static<typeof jobRecordEnvelopeSchema>, TServices>;

const validator = Compile(jobRecordEnvelopeSchema);
export function checkCapturedJobRecordEnvelope(value: unknown): value is JobRecord {
  return validator.Check(value) && timestamp(value.at);
}
