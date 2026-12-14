/** Atomic publication for rebuildable private JSONL files, shared by both execution models. */
import { constants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { checkRecordFile, hasCode, io, openPrivate, syncDirectory, writeBytes } from "./files.ts";
import { RunnerError, withCleanup } from "../errors.ts";
import { resultLine } from "./result-lines.ts";
import { copyJson } from "../value.ts";

export async function publishJsonLines(folder: string, name: string, rows: Iterable<unknown>, beforePublish?: () => Promise<void>, serialize = resultLine): Promise<void> {
  const path = join(folder, `${name}.jsonl`);
  try { await checkRecordFile(path); }
  catch (cause) { if (!(RunnerError.is(cause) && hasCode(cause.cause, "ENOENT"))) throw cause; }
  const temporary = join(folder, `.${name}.${randomUUID()}.tmp`);
  let handle: FileHandle | undefined, created = false;
  await withCleanup(async () => {
    handle = await openPrivate(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL); created = true;
    const body = Array.from(rows, row => serialize(copyJson(row))).join("");
    await writeBytes(handle, Buffer.from(body));
    const closing = handle; handle = undefined; await io.close(closing);
    await beforePublish?.();
    await io.rename(temporary, path); created = false; await syncDirectory(folder);
  }, () => withCleanup(async () => { if (handle) await io.close(handle); }, async () => {
    if (created) await io.unlink(temporary).catch(cause => { if (!hasCode(cause, "ENOENT")) throw cause; });
  }));
}
