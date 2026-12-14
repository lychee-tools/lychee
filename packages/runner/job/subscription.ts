/** Locate by safe raw metadata, then delegate demand-driven reading to the shared file observer. */
import { subscribeFileRecords } from "../store/subscription.ts";
import { historyRoot } from "../store/root.ts";
import { runFiles } from "../store/catalog.ts";
import { error } from "../errors.ts";
import { maxRecordLineBytes } from "../store/files.ts";
import { properties, assertRunId } from "../value.ts";
import { JobRecordValidator } from "./records.ts";
import type { JobRecord } from "./record-schema.ts";

export function subscribeRecords(directory: string, input: { runId: string; signal: AbortSignal }): AsyncIterableIterator<JobRecord> {
  const values = properties(input, ["runId", "signal"]);
  assertRunId(values.runId);
  const runId = values.runId;
  return subscribeFileRecords<JobRecord>({
    signal: values.signal as AbortSignal,
    maxLineBytes: maxRecordLineBytes,
    async locate() {
      const root = await historyRoot(directory, false);
      const file = root ? (await runFiles(root)).find(file => file.runId === runId) : undefined;
      if (!file) throw error("NOT_FOUND", "records");
      return { path: file.path, identity: file.identity, parentIdentity: file.parentIdentity, validator: new JobRecordValidator(file, "subscription.record") };
    },
  });
}
