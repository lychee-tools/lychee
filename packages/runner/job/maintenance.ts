/** Independent derived-only maintenance: no client configuration, creation or business execution. */
import { argument, directoryArgument, properties } from "../value.ts";
import { captureServices } from "../service-definitions.ts";
import { rebuildJobResults as rebuild } from "./rebuild.ts";
import type { AuditSummaryServices, RebuildJobResultsInput, RebuildJobResultsOptions } from "./types.ts";
export function rebuildJobResults<T extends AuditSummaryServices>(input: RebuildJobResultsInput<T>, options: RebuildJobResultsOptions = {}): Promise<void> {
  argument(arguments.length >= 1 && arguments.length <= 2);
  const values = properties(input, ["recordDirectory", "services"]);
  directoryArgument(values.recordDirectory);
  const services = captureServices(values.services, false);
  return rebuild(values.recordDirectory, services, options, 1);
}
