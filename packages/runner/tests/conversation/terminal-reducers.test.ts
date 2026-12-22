/** Derived statistics run only after the raw terminal's durable write, never as append validation. */
import assert from "node:assert/strict";
import { mkdir, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { ConversationFile } from "../../conversation/files.ts";

import { io } from "../../store/files.ts";
import { captureServices } from "../../service-definitions.ts";
import { stage2Services, conversationFixture } from "./fixtures.ts";

for (const flushFails of [false, true]) test(`terminal reducers ${flushFails ? "skip a failed flush" : "wait for source fsync"}`, async t => {
  const { recordDirectory } = await conversationFixture(t), conversationId = "r00000001";
  const resultPath = join(recordDirectory, "results", "conversations", `${conversationId}.jsonl`);
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let flushStarted = false, flushed = false, summarized = 0;
  const services = { ...stage2Services, asyncCheck: {
    audits: {},
    async summarizeAudit() {
      summarized++;
      assert(flushed, "derived reducer must not enter until the source terminal was synced");
      return null;
    },
  } };
  await mkdir(recordDirectory, { mode: 0o700 });
  const file = await ConversationFile.create(await realpath(recordDirectory), conversationId, async () => {}, captureServices(services, false));
  await file.update(() => file.append([{ type: "turn.user", message: "synthetic" },
    { type: "turn.start", turnSequence: 2, instructions: "synthetic" }]));
  const before = await readFile(resultPath), sync = io.sync;
  t.mock.method(io, "sync", async (handle: Parameters<typeof sync>[0]) => {
    if (flushStarted) return sync(handle);
    flushStarted = true;
    entered.resolve(); await release.promise;
    if (flushFails) throw new Error("synthetic terminal flush failure");
    await sync(handle); flushed = true;
  });
  const appending = file.update(() => file.append([{ type: "turn.end", turnSequence: 2, status: "stopped" }]));
  // Register rejection observation before unblocking the fault path.
  const failed = flushFails ? assert.rejects(appending, { code: "IO_FAILED" }) : undefined;
  try {
    await Promise.race([entered.promise, appending]);
    assert(flushStarted);
    assert.equal(summarized, 0);
    assert.deepEqual(await readFile(resultPath), before);
  } finally { release.resolve(); }
  if (failed) {
    await failed;
    assert.equal(summarized, 0);
    assert.deepEqual(await readFile(resultPath), before);
  } else {
    await appending;
    assert.equal(summarized, 1);
    const result = await readFile(resultPath, "utf8");
    assert.equal(JSON.parse(result.trimEnd().split("\n").at(-1)!).status, "stopped");
  }
});
