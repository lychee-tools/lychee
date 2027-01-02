/** Captures JobRunner configuration and composes execution, queries and result rebuilding. */
import { argument, directoryArgument, properties } from "../value.ts";
import { execute } from "./execute.ts";
import { captureServices } from "../service-definitions.ts";
import { queries } from "./queries.ts";
import { rebuildJobResults } from "./rebuild.ts";
import type { CheckedServiceDefinitions, ServiceDefinitions } from "../types.ts";
import type { JobRunner, ClientsOf, HistorySummary, SummaryOf } from "./types.ts";

export function createJobRunner<const TServices extends ServiceDefinitions>(
  options: { recordDirectory: string; services: TServices & NoInfer<CheckedServiceDefinitions<TServices>> },
): JobRunner<TServices> {
  argument(arguments.length === 1);
  const values = properties(options, ["recordDirectory", "services"]);
  directoryArgument(values.recordDirectory);
  const services = captureServices(values.services, true);
  const configuration = Object.freeze({ recordDirectory: values.recordDirectory, services });
  const history = queries<HistorySummary<TServices>>(configuration.recordDirectory);
  return Object.freeze({
    ...history,
    // The registry belongs to the caller's history; the observer validates only the common wire format.
    subscribeRecords: history.subscribeRecords as JobRunner<TServices>["subscribeRecords"],
    run(job) { return execute<ClientsOf<TServices>, SummaryOf<TServices>>(configuration, job, arguments.length); },
    rebuildJobResults(options = {}) { return rebuildJobResults(configuration.recordDirectory, services, options, arguments.length); },
  } satisfies JobRunner<TServices>);
}
