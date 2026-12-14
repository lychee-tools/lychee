/** Synthetic business logger; callbacks observe method choice without lifecycle/audit capability. */
import type { Logger } from "../index.ts";
import type { ObservedJobs } from "./record-check.ts";
type LogLevel = keyof Logger;
export async function observedLevels(runner: ObservedJobs<{ type: string; level?: LogLevel }>, runId: string) {
  const counts = { info: 0, warning: 0, error: 0 }, controller = new AbortController();
  try { for await (const row of runner.subscribeRecords({ runId, signal: controller.signal })) {
    if (row.type === "job.log" && row.level) counts[row.level]++;
  } } finally { controller.abort(); }
  return counts;
}
