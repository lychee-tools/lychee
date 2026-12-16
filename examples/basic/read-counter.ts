import type { ClientsOf, Job } from "@lychee-tools/runner";
import type { createCounterService } from "./counter.ts";

type CounterClients = ClientsOf<{ counter: ReturnType<typeof createCounterService> }>;
export const readCounter: Job<CounterClients> = {
  jobId: "read-counter",
  async execute({ counter }, logger) {
    const count = await counter.read({});
    await logger.info("Read complete", { count });
  },
};
