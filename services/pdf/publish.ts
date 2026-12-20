import { randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { link, open, unlink } from "node:fs/promises";
import { posix } from "node:path";
import { metadata, osCode, sameIdentity, sameMaterial, sameSnapshot, type FileAccess, type Material } from "./files.js";
import { formatTime, PdfError, type PdfPath } from "./protocol.js";

export type PdfWriteOutcome = { published: PdfPath[]; uncertain: string[]; notPublished: string[] };
export type PdfPublication = { outcome: PdfWriteOutcome; stagingAttempted: boolean };
type Target = { path: string; parent: BigIntStats };
type Stage = { path: string; identity: BigIntStats };
// Internal seams for deterministic tests of partial publication.
export const publishIo = { link, open, unlink };

export async function preflight(files: FileAccess, paths: string[]): Promise<Target[]> {
  const targets: Target[] = [];
  const names = new Set<string>();
  for (const path of paths) {
    const parent = await files.parent(path);
    const name = posix.basename(path).normalize("NFC").toLowerCase();
    const key = `${parent.dev}:${parent.ino}:${name}`;
    if (names.has(key) || await metadata(files.absolute(path))) throw new PdfError("ALREADY_EXISTS");
    names.add(key);
    targets.push({ path, parent });
  }
  return targets;
}

export async function publish(files: FileAccess, targets: Target[], contents: Buffer[], sources: Material[], publication: PdfPublication): Promise<PdfPath[]> {
  const { outcome } = publication;
  const staged = new Map<Target, Stage>();
  async function checkParent(target: Target) {
    if (!sameIdentity(target.parent, await files.parent(target.path))) throw new PdfError("REVALIDATE");
  }
  async function removeTemp(target: Target, stage: Stage) {
    await checkParent(target);
    const current = await metadata(files.absolute(stage.path));
    if (!sameIdentity(stage.identity, current)) throw new PdfError("IO_FAILED");
    await publishIo.unlink(files.absolute(stage.path));
    staged.delete(target);
  }
  async function syncParent(target: Target) {
    await checkParent(target);
    const parent = posix.dirname(files.absolute(target.path));
    const handle = await publishIo.open(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      if (!sameIdentity(target.parent, await handle.stat({ bigint: true }))) throw new PdfError("REVALIDATE");
      await handle.sync();
    } finally { await handle.close(); }
  }
  try {
    for (const [index, target] of targets.entries()) {
      await checkParent(target);
      const path = posix.join(posix.dirname(target.path), `.lychee-pdf-${randomUUID()}.tmp`);
      publication.stagingAttempted = true;
      const handle = await publishIo.open(files.absolute(path), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try {
        const stage = { path, identity: await handle.stat({ bigint: true }) };
        staged.set(target, stage);
        await handle.writeFile(contents[index]);
        await handle.sync();
        stage.identity = await handle.stat({ bigint: true });
      } finally { await handle.close(); }
    }
    // Check every destination after staging, before attempting the first output.
    for (const target of targets) {
      await checkParent(target);
      if (await metadata(files.absolute(target.path))) throw new PdfError("ALREADY_EXISTS");
    }
    for (const [index, target] of targets.entries()) {
      const stage = staged.get(target)!;
      await checkParent(target);
      let pending = await metadata(files.absolute(stage.path));
      if (!sameMaterial(stage.identity, pending) || pending.nlink !== 1n) throw new PdfError("IO_FAILED");
      // A status-only change after staging is safe only if the held bytes can be confirmed again.
      if (!sameSnapshot(stage.identity, pending)) {
        const checked = await files.read({ path: stage.path, stat: pending }, true);
        if (!checked.bytes.equals(contents[index]) || checked.stat.nlink !== 1n) throw new PdfError("IO_FAILED");
        pending = checked.stat;
      }
      for (const source of sources) await files.check(source);
      await checkParent(target);
      if (!sameSnapshot(pending, await metadata(files.absolute(stage.path)))) throw new PdfError("IO_FAILED");
      outcome.notPublished.shift();
      outcome.uncertain.push(target.path);
      try { await publishIo.link(files.absolute(stage.path), files.absolute(target.path)); }
      catch (error) {
        if (osCode(error) === "EEXIST") {
          outcome.uncertain.pop();
          outcome.notPublished.unshift(target.path);
        }
        throw error;
      }
      await removeTemp(target, stage);
      await syncParent(target);
      await checkParent(target);
      const confirmed = await metadata(files.absolute(target.path));
      if (!sameIdentity(stage.identity, confirmed) || confirmed.size !== stage.identity.size || confirmed.mtimeNs !== stage.identity.mtimeNs) {
        throw new PdfError("IO_FAILED");
      }
      const entry = { path: target.path, ctime: formatTime(confirmed.ctimeNs) };
      outcome.uncertain.pop();
      outcome.published.push(entry);
    }
    return outcome.published;
  } catch (error) {
    for (const [target, stage] of staged) {
      // Only remove our uncommitted staging names, never a published output.
      try { await removeTemp(target, stage); } catch { /* A replaced staging path is left alone. */ }
    }
    throw error;
  }
}
