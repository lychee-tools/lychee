import { jobResult } from "./assertions.ts";
import { dirname, join } from "node:path";
import { createJobRunner } from "../../index.ts";
import { configuration } from "../fixtures.ts";

const [directory, behavior] = process.argv.slice(2);
const runner = createJobRunner(configuration(directory, join(dirname(directory), "ledger.yaml")));
try {
  const result = jobResult(await runner.run({ jobId: "process-job", async execute(_services, log) {
    await log.warning("worker entered", undefined);
    process.send?.({ event: "entered" });
    if (behavior === "hold") await new Promise<void>(resolve => process.once("message", () => resolve()));
  } }));
  process.send?.({ event: "result", result });
} catch (cause) {
  process.send?.({ event: "error", code: (cause as { code?: string }).code, jobStarted: (cause as { jobStarted?: boolean }).jobStarted });
}
process.disconnect?.();
