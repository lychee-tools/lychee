import { randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { mkdir, open, rename, rmdir, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { posix } from "node:path";
import { directory, metadata, osCode, sameIdentity } from "./files.js";
import { FileSystemError } from "./protocol.js";

function trashInfo(source: string): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  const path = source.split("/").map(encodeURIComponent).join("/");
  return `[Trash Info]\nPath=${path}\nDeletionDate=${date}\n`;
}

async function privateDirectory(path: string, create = false): Promise<BigIntStats> {
  const stat = await directory(path, create);
  if (stat.uid !== BigInt(process.getuid!()) || (stat.mode & 0o022n) !== 0n) throw new FileSystemError("IO_FAILED");
  return stat;
}

async function removeReservation(path: string, owned: BigIntStats): Promise<void> {
  if (!sameIdentity(owned, await metadata(path))) throw new FileSystemError("IO_FAILED");
  if (owned.isDirectory()) await rmdir(path);
  else await unlink(path);
}

/** Reserve names exclusively before renaming over our own empty placeholder, not an existing Trash item. */
export async function trashItem(source: string, initial: BigIntStats, checkSource: () => Promise<void>): Promise<void> {
  const linux = process.platform === "linux";
  const xdg = process.env.XDG_DATA_HOME;
  const dataHome = xdg && posix.isAbsolute(xdg) ? posix.normalize(xdg) : posix.join(homedir(), ".local", "share");
  const trash = linux ? posix.join(dataHome, "Trash") : posix.join(homedir(), ".Trash");
  await privateDirectory(trash, true);
  const files = linux ? posix.join(trash, "files") : trash;
  const info = linux ? posix.join(trash, "info") : undefined;
  const filesIdentity = await privateDirectory(files, true);
  if (filesIdentity.dev !== initial.dev) throw new FileSystemError("IO_FAILED");
  const infoIdentity = info ? await privateDirectory(info, true) : undefined;
  if (infoIdentity && infoIdentity.dev !== filesIdentity.dev) throw new FileSystemError("IO_FAILED");

  const basename = posix.basename(source);
  const maxNameBytes = 255 - (linux ? Buffer.byteLength(".trashinfo") : 0);
  for (let attempt = 0; attempt < 8; attempt++) {
    const name = attempt === 0 && Buffer.byteLength(basename) <= maxNameBytes ? basename : randomUUID();
    const target = posix.join(files, name);
    const record = info ? posix.join(info, `${name}.trashinfo`) : undefined;
    let ownedRecord: BigIntStats | undefined;
    let ownedTarget: BigIntStats | undefined;
    let published = false;
    let attemptedRename = false;
    try {
      if (record) {
        const handle = await open(record, "wx", 0o600);
        try {
          ownedRecord = await handle.stat({ bigint: true });
          await handle.writeFile(trashInfo(source), "utf8");
        } finally { await handle.close(); }
      }
      if (initial.isDirectory()) {
        await mkdir(target, { mode: 0o700 });
        ownedTarget = await metadata(target);
      } else {
        const handle = await open(target, "wx", 0o600);
        try { ownedTarget = await handle.stat({ bigint: true }); }
        finally { await handle.close(); }
      }
      async function checkTrash() {
        if (!sameIdentity(filesIdentity, await privateDirectory(files))
          || (info && infoIdentity && !sameIdentity(infoIdentity, await privateDirectory(info)))
          || (record && ownedRecord && !sameIdentity(ownedRecord, await metadata(record)))) throw new FileSystemError("IO_FAILED");
      }
      await checkTrash();
      if (!ownedTarget || !sameIdentity(ownedTarget, await metadata(target))) throw new FileSystemError("IO_FAILED");
      await checkSource();
      attemptedRename = true;
      await rename(source, target);
      published = true;
      await checkTrash();
      await directory(posix.dirname(source));
      if (!sameIdentity(initial, await metadata(target)) || await metadata(source)) throw new FileSystemError("IO_FAILED");
      return;
    } catch (error) {
      if (!published) {
        // If the name is no longer ours, do not remove it or discard its possible restore record.
        if (ownedTarget) {
          if (!sameIdentity(filesIdentity, await privateDirectory(files))) throw new FileSystemError("IO_FAILED");
          await removeReservation(target, ownedTarget);
        }
        if (record && ownedRecord && info && infoIdentity) {
          if (!sameIdentity(infoIdentity, await privateDirectory(info))) throw new FileSystemError("IO_FAILED");
          await removeReservation(record, ownedRecord);
        }
        if (!attemptedRename && !ownedTarget && osCode(error) === "EEXIST") continue;
      }
      throw error;
    }
  }
  throw new FileSystemError("ALREADY_EXISTS");
}
