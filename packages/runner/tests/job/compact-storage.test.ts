import { readSavedPrefix } from "./assertions.ts";

import { jobResult } from "./assertions.ts";
import { auditEntry } from "../fixtures.ts";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fixture, rawRecords, saveRun } from "../fixtures.ts";

const sha256 = "a".repeat(64);
test("Storage summary rejects contradictory commit results and keeps incomplete evidence", async t => {
  const f = await fixture(t);
  for (const outcome of ["unchanged", "committed", "missing"] as const) {
    const raw = rawRecords("compact-" + outcome), identity = { callId: "same", filePath: f.ledgerFile };
    raw.push({ ...auditEntry("storage.beforeTransaction", identity) });
    raw.push({ ...auditEntry("storage.beforeCommit", { ...identity, changed: false, sha256 }) });
    if (outcome !== "missing") raw.push({ ...auditEntry("storage.afterTransaction", { ...identity, elapsedMs: 1, outcome }) });
    raw.push({ type: "job.end", status: "completed" });
    await saveRun(f.directory, "compact-" + outcome, raw.result);
    if (outcome === "committed") {
      await assert.rejects(f.runner.rebuildJobResults(), { code: "IO_FAILED", phase: "summarize_run" });
      assert.deepEqual(await readSavedPrefix(f.runner, f.directory, "compact-" + outcome), raw.result);
      await rm(join(f.directory, "jobs", "example", "compact-committed.jsonl"));
    } else {
      await f.runner.rebuildJobResults();
      assert.deepEqual((jobResult(await f.runner.getRunResult("compact-" + outcome)))?.summary.storage.writeStats, { commits: 0 });
      assert.deepEqual(await readSavedPrefix(f.runner, f.directory, "compact-" + outcome), raw.result);
    }
  }
});
