/** Independent maintenance of derived results using only a record directory and pure statistics definitions. */
import { argument, directoryArgument, properties } from "../value.ts";
import { rebuildConversationResults as rebuild } from "./rebuild.ts";
import { captureServices } from "../service-definitions.ts";
import type { AuditSummaryServices, RebuildJobResultsInput } from "../job/types.ts";

export function rebuildConversationResults<const S extends AuditSummaryServices>(input: RebuildJobResultsInput<S>): Promise<void> {
  argument(arguments.length === 1);
  const values = properties(input, ["recordDirectory", "services"]);
  directoryArgument(values.recordDirectory);
  return rebuild(values.recordDirectory, 0, captureServices(values.services, false));
}
