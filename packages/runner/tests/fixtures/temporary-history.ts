/** Private, canonical scratch paths without creating the Runner-owned history directory. */
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

export async function temporaryHistory(t: TestContext) {
  const parent = await realpath(await mkdtemp(join(tmpdir(), "runner-test-")));
  t.after(() => rm(parent, { recursive: true, force: true }));
  return { parent, directory: join(parent, "history") };
}
