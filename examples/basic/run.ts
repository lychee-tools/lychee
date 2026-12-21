import assert from "node:assert/strict";
import { isAbsolute } from "node:path";
import { createJobRunner } from "@lychee-tools/runner";
import { createCounterService } from "./counter.ts";
import { readCounter } from "./read-counter.ts";
import { checkOperations } from "./conversation.ts";

const recordDirectory = process.argv[2];
assert.ok(recordDirectory && isAbsolute(recordDirectory), "Pass an absolute record directory");

const runner = createJobRunner({
  recordDirectory,
  services: { counter: createCounterService(3) },
});
const result = await runner.run(readCounter);
assert.equal(result.status, "completed");
assert.equal(result.summary.counter.reads, 1);
assert.deepEqual({ ...result.logCounts }, { info: 1, warning: 0, error: 0 });
console.log(result.jobId, result.status, result.summary.counter);
await checkOperations(recordDirectory);
